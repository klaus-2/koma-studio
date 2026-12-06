from __future__ import annotations

import logging
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import zipfile
from pathlib import Path
from typing import Any

import httpx

from core.cancellation import raise_if_cancelled
from core.device import get_device_info
from models.translation.errors import LocalModelError

logger = logging.getLogger(__name__)

_GITHUB_RELEASES_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases"
_GITHUB_RELEASES_DOWNLOAD_BASE = "https://github.com/ggml-org/llama.cpp/releases/download"
_FALLBACK_RELEASE_TAG = "b12651"
_PROVISION_LOCK = threading.Lock()
_DOWNLOAD_TIMEOUT_SECONDS = 300.0
_VERIFY_TIMEOUT_SECONDS = 15.0


def _platform_asset_suffixes(*, prefer_gpu: bool) -> list[str]:
    machine = platform.machine().lower()
    is_arm64 = machine in {"arm64", "aarch64"}

    if sys.platform == "win32":
        if is_arm64:
            return ["bin-win-cpu-arm64.zip", "bin-win-arm64.zip"]
        if prefer_gpu:
            return ["bin-win-vulkan-x64.zip", "bin-win-cpu-x64.zip", "bin-win-avx2-x64.zip"]
        return ["bin-win-cpu-x64.zip", "bin-win-vulkan-x64.zip", "bin-win-avx2-x64.zip"]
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


def _github_api_headers() -> dict[str, str]:
    headers = {"Accept": "application/vnd.github+json"}
    token = (os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _binary_filename() -> str:
    return "llama-server.exe" if sys.platform == "win32" else "llama-server"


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


def _select_asset_candidates(assets: list[dict[str, Any]], *, prefer_gpu: bool) -> list[dict[str, Any]]:
    machine = platform.machine().lower()
    is_arm64 = machine in {"arm64", "aarch64"}
    patterns: list[str] = []

    if sys.platform == "win32":
        if is_arm64:
            patterns = ["bin-win-arm64.zip", "bin-win-cpu-arm64.zip"]
        elif prefer_gpu:
            patterns = ["bin-win-vulkan-x64.zip", "bin-win-cpu-x64.zip", "bin-win-avx2-x64.zip"]
        else:
            patterns = ["bin-win-cpu-x64.zip", "bin-win-vulkan-x64.zip", "bin-win-avx2-x64.zip"]
    elif sys.platform == "darwin":
        patterns = ["bin-macos-arm64.tar.gz"] if is_arm64 else ["bin-macos-x64.tar.gz"]
    else:
        if is_arm64:
            patterns = ["bin-ubuntu-arm64.tar.gz"]
        elif prefer_gpu:
            patterns = ["bin-ubuntu-vulkan-x64.tar.gz", "bin-ubuntu-x64.tar.gz"]
        else:
            patterns = ["bin-ubuntu-x64.tar.gz"]

    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for suffix in patterns:
        for asset in assets:
            name = str(asset.get("name") or "")
            url = str(asset.get("browser_download_url") or "")
            if not name or not url or name in seen:
                continue
            if name.lower().endswith(suffix):
                selected.append(asset)
                seen.add(name)
    return selected


def _safe_extract_zip(archive_path: Path, dest_dir: Path) -> None:
    dest_resolved = dest_dir.resolve()
    with zipfile.ZipFile(archive_path, "r") as zf:
        for member in zf.infolist():
            target = (dest_resolved / member.filename).resolve()
            if not str(target).startswith(str(dest_resolved)):
                raise LocalModelError(f"Unsafe archive member path: {member.filename}")
        zf.extractall(dest_resolved)


def _safe_extract_tar(archive_path: Path, dest_dir: Path) -> None:
    dest_resolved = dest_dir.resolve()
    with tarfile.open(archive_path, "r:*") as tf:
        for member in tf.getmembers():
            target = (dest_resolved / member.name).resolve()
            if not str(target).startswith(str(dest_resolved)):
                raise LocalModelError(f"Unsafe archive member path: {member.name}")
        tf.extractall(dest_resolved)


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
        with httpx.Client(timeout=_DOWNLOAD_TIMEOUT_SECONDS, follow_redirects=True) as client:
            with client.stream("GET", url) as resp:
                resp.raise_for_status()
                with archive_path.open("wb") as handle:
                    for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                        raise_if_cancelled()
                        handle.write(chunk)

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
        staging = target_dir.with_name(f"{target_dir.name}.staging-{os.getpid()}")
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        shutil.copytree(install_src, staging)
        if target_dir.exists():
            shutil.rmtree(target_dir, ignore_errors=True)
        staging.rename(target_dir)

    installed = resolve_managed_llama_server_binary()
    if installed is None:
        raise LocalModelError("llama-server installation completed but binary was not found.")
    logger.info("llama_server.provision.ready", extra={"binary": str(installed)})
    return installed


def ensure_llama_server_binary(*, allow_download: bool = True) -> Path:
    from models.translation.llama_server import resolve_llama_server_binary

    existing = resolve_llama_server_binary()
    if existing is not None:
        return existing

    if not allow_download or os.getenv("KOMA_DISABLE_AUTO_PROVISION", "").strip() == "1":
        raise LocalModelError(
            "llama-server binary is not installed and auto-provisioning is disabled. "
            "Set KOMA_LLAMA_SERVER_BIN or install llama-server on PATH."
        )

    with _PROVISION_LOCK:
        existing = resolve_llama_server_binary()
        if existing is not None:
            return existing

        raise_if_cancelled()
        prefer_gpu = get_device_info().has_gpu
        target_dir = managed_llama_server_dir()
        last_error: Exception | None = None

        # 1. Try deterministic direct GitHub Releases CDN URLs first (zero api.github.com quota).
        for asset in _direct_release_candidates(_FALLBACK_RELEASE_TAG, prefer_gpu=prefer_gpu):
            try:
                return _download_and_extract(asset, target_dir)
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                logger.warning(
                    "llama_server.provision.direct_candidate_failed",
                    extra={"asset": asset.get("name"), "error": str(exc)},
                )

        # 2. Fallback: query GitHub API only if all direct CDN downloads failed.
        candidates: list[dict[str, Any]] = []
        headers = _github_api_headers()
        try:
            with httpx.Client(timeout=20.0, follow_redirects=True) as client:
                resp = client.get(f"{_GITHUB_RELEASES_API}?per_page=25", headers=headers)
                resp.raise_for_status()
                releases = resp.json()
                if isinstance(releases, list):
                    for rel in releases:
                        if not isinstance(rel, dict):
                            continue
                        rel_assets = rel.get("assets")
                        if not isinstance(rel_assets, list) or not rel_assets:
                            continue
                        matched = _select_asset_candidates(
                            [a for a in rel_assets if isinstance(a, dict)],
                            prefer_gpu=prefer_gpu,
                        )
                        if matched:
                            candidates = matched
                            break
                if not candidates:
                    tag_resp = client.get(
                        f"{_GITHUB_RELEASES_API}/tags/{_FALLBACK_RELEASE_TAG}",
                        headers=headers,
                    )
                    if tag_resp.status_code == 200:
                        rel = tag_resp.json()
                        rel_assets = rel.get("assets") if isinstance(rel, dict) else None
                        if isinstance(rel_assets, list):
                            candidates = _select_asset_candidates(
                                [a for a in rel_assets if isinstance(a, dict)],
                                prefer_gpu=prefer_gpu,
                            )
        except Exception as exc:  # noqa: BLE001
            if last_error is not None:
                raise LocalModelError(
                    f"Could not provision llama-server (direct CDN failed: {last_error}; GitHub API fallback failed: {exc})"
                ) from exc
            raise LocalModelError(
                f"Failed to query llama.cpp releases to install llama-server: {exc}"
            ) from exc

        if not candidates:
            raise LocalModelError(
                f"No compatible llama-server release asset found for {sys.platform}/{platform.machine()}."
            )

        for asset in candidates:
            try:
                return _download_and_extract(asset, target_dir)
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                logger.warning(
                    "llama_server.provision.candidate_failed",
                    extra={"asset": asset.get("name"), "error": str(exc)},
                )
        raise LocalModelError(f"Could not provision llama-server: {last_error}") from last_error
