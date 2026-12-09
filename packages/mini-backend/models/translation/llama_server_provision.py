from __future__ import annotations

import logging
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

from core.cancellation import ExecutionCancelledError, raise_if_cancelled
from core.device import get_device_info
from core.llama_archive import (
    LLAMA_CPP_RELEASE_TAG,
    download_pinned_archive,
    extract_tar_members,
    extract_zip_members,
    staging_name,
)
from models.translation.errors import LocalModelError

logger = logging.getLogger(__name__)

LLAMA_SERVER_BIN_ENV = "KOMA_LLAMA_SERVER_BIN"

_GITHUB_RELEASES_DOWNLOAD_BASE = "https://github.com/ggml-org/llama.cpp/releases/download"
_FALLBACK_RELEASE_TAG = LLAMA_CPP_RELEASE_TAG
_PROVISION_LOCK = threading.Lock()
_DOWNLOAD_TIMEOUT_SECONDS = 300.0
_VERIFY_TIMEOUT_SECONDS = 15.0


def _platform_asset_suffixes(*, prefer_gpu: bool) -> list[str]:
    machine = platform.machine().lower()
    is_arm64 = machine in {"arm64", "aarch64"}

    if sys.platform == "win32":
        if is_arm64:
            return ["bin-win-cpu-arm64.zip"]
        if prefer_gpu:
            return ["bin-win-vulkan-x64.zip", "bin-win-cpu-x64.zip"]
        return ["bin-win-cpu-x64.zip", "bin-win-vulkan-x64.zip"]
    if sys.platform == "darwin":
        return ["bin-macos-arm64.tar.gz"] if is_arm64 else ["bin-macos-x64.tar.gz"]
    if is_arm64:
        return ["bin-ubuntu-arm64.tar.gz"]
    if prefer_gpu:
        return ["bin-ubuntu-vulkan-x64.tar.gz", "bin-ubuntu-x64.tar.gz"]
    return ["bin-ubuntu-x64.tar.gz"]


def _direct_release_candidates(tag: str, *, prefer_gpu: bool) -> list[dict[str, Any]]:
    """Build deterministic GitHub Releases CDN URLs without touching api.github.com."""
    return [
        {
            "name": f"llama-{tag}-{suffix}",
            "browser_download_url": f"{_GITHUB_RELEASES_DOWNLOAD_BASE}/{tag}/llama-{tag}-{suffix}",
        }
        for suffix in _platform_asset_suffixes(prefer_gpu=prefer_gpu)
    ]


def _binary_filename() -> str:
    return "llama-server.exe" if sys.platform == "win32" else "llama-server"


def resolve_llama_server_binary() -> Path | None:
    explicit = os.getenv(LLAMA_SERVER_BIN_ENV, "").strip()
    if explicit:
        candidate = Path(explicit).expanduser()
        if candidate.is_file():
            return candidate.resolve()
        return None

    on_path = shutil.which("llama-server")
    if on_path:
        path_obj = Path(on_path)
        if path_obj.is_file():
            return path_obj.resolve()

    backend_root = Path(__file__).resolve().parents[2]
    local_candidate = backend_root / "bin" / _binary_filename()
    if local_candidate.is_file():
        return local_candidate.resolve()

    return resolve_managed_llama_server_binary()


def managed_llama_server_dir() -> Path:
    app_data = os.getenv("KOMA_APP_DATA_DIR", "").strip()
    if app_data:
        return Path(app_data).expanduser() / "tools" / "llama-server"
    models_root = os.getenv("KOMA_MODELS_ROOT", "").strip()
    if models_root:
        return Path(models_root).expanduser() / "_tools" / "llama-server"
    return Path.home() / ".koma-studio" / "tools" / "llama-server"


def resolve_managed_llama_server_binary() -> Path | None:
    root = managed_llama_server_dir()
    if not root.is_dir():
        return None
    direct = root / _binary_filename()
    if direct.is_file():
        return direct.resolve()
    for candidate in root.rglob(_binary_filename()):
        if candidate.is_file():
            return candidate.resolve()
    return None


def _safe_extract_zip(archive_path: Path, dest_dir: Path) -> None:
    extract_zip_members(archive_path, dest_dir)


def _safe_extract_tar(archive_path: Path, dest_dir: Path) -> None:
    extract_tar_members(archive_path, dest_dir)


def _verify_binary(binary_path: Path) -> bool:
    try:
        if sys.platform != "win32":
            os.chmod(binary_path, 0o755)
        proc = subprocess.run(
            [str(binary_path), "--version"],
            capture_output=True,
            text=True,
            timeout=_VERIFY_TIMEOUT_SECONDS,
            check=False,
        )
        return proc.returncode == 0
    except Exception:  # noqa: BLE001
        return False


def _download_and_extract(asset: dict[str, Any], target_dir: Path) -> Path:
    name = str(asset["name"])
    url = str(asset["browser_download_url"])
    logger.info("llama_server.provision.downloading", extra={"asset": name, "url": url})

    target_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="koma-llama-server-", dir=str(target_dir.parent)) as tmp:
        tmp_path = Path(tmp)
        archive_path = tmp_path / name
        download_pinned_archive(
            name,
            url,
            archive_path,
            timeout_seconds=_DOWNLOAD_TIMEOUT_SECONDS,
        )

        extract_dir = tmp_path / "extracted"
        extract_dir.mkdir(parents=True, exist_ok=True)
        if name.lower().endswith(".zip"):
            _safe_extract_zip(archive_path, extract_dir)
        else:
            _safe_extract_tar(archive_path, extract_dir)

        binary = next(
            (p for p in extract_dir.rglob(_binary_filename()) if p.is_file()),
            None,
        )
        if binary is None:
            raise LocalModelError(f"Downloaded archive '{name}' did not contain {_binary_filename()}.")
        if not _verify_binary(binary):
            raise LocalModelError(f"Downloaded '{name}' failed --version verification.")

        install_src = binary.parent
        staging = target_dir.with_name(staging_name(target_dir.name))
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        try:
            shutil.copytree(install_src, staging)
            if target_dir.exists():
                shutil.rmtree(target_dir, ignore_errors=True)
            staging.rename(target_dir)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise

    installed = resolve_managed_llama_server_binary()
    if installed is None:
        raise LocalModelError("llama-server installation completed but binary was not found.")
    logger.info("llama_server.provision.ready", extra={"binary": str(installed)})
    return installed


_DEFAULT_RESOLVE_LLAMA_SERVER_BINARY = resolve_llama_server_binary


def _resolve_current_llama_server_binary() -> Path | None:
    llama_mod = sys.modules.get("models.translation.llama_server")
    if llama_mod is not None:
        patched = getattr(llama_mod, "resolve_llama_server_binary", None)
        if callable(patched) and patched is not _DEFAULT_RESOLVE_LLAMA_SERVER_BINARY:
            return patched()
    return resolve_llama_server_binary()


def ensure_llama_server_binary(*, allow_download: bool = True) -> Path:
    existing = _resolve_current_llama_server_binary()
    if existing is not None:
        return existing

    if not allow_download or os.getenv("KOMA_DISABLE_AUTO_PROVISION", "").strip() == "1":
        raise LocalModelError(
            "llama-server binary is not installed and auto-provisioning is disabled. "
            "Set KOMA_LLAMA_SERVER_BIN or install llama-server on PATH."
        )

    with _PROVISION_LOCK:
        existing = _resolve_current_llama_server_binary()
        if existing is not None:
            return existing

        raise_if_cancelled()
        prefer_gpu = get_device_info().has_gpu
        target_dir = managed_llama_server_dir()
        last_error: Exception | None = None

        for asset in _direct_release_candidates(_FALLBACK_RELEASE_TAG, prefer_gpu=prefer_gpu):
            raise_if_cancelled()
            try:
                return _download_and_extract(asset, target_dir)
            except ExecutionCancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                logger.warning(
                    "llama_server.provision.direct_candidate_failed",
                    extra={"asset": asset.get("name"), "error": str(exc)},
                )

        if last_error is not None:
            raise LocalModelError(
                f"Could not provision llama-server for pinned release {_FALLBACK_RELEASE_TAG} "
                f"({sys.platform}/{platform.machine()}) via direct CDN: {last_error}. "
                "Set KOMA_LLAMA_SERVER_BIN to use a local binary."
            ) from last_error
        raise LocalModelError(
            f"No compatible llama-server release asset found for {_FALLBACK_RELEASE_TAG} "
            f"({sys.platform}/{platform.machine()})."
        )
