"""Shared in-process native runtime loader for llama-cpp-python (libllama + libmtmd).

Ensures all GGUF models (translation and multimodal OCR) run directly in-process
without spawning an external ``llama-server`` HTTP daemon.

When the bundled ``llama_cpp/lib`` fails a child-process health probe (for
example ``0xc000001d`` / ``STATUS_ILLEGAL_INSTRUCTION`` on CPUs without AVX-512)
or lacks GPU offload on a GPU host, this module provisions the ABI-matched
portable shared libraries (``llama.dll``, ``mtmd.dll``, ``ggml*.dll`` — never
CLI/server executables) from ``ggml-org/llama.cpp`` into a managed directory and
configures ``LLAMA_CPP_LIB_PATH`` / ``MTMD_CPP_LIB`` before importing
``llama_cpp``.
"""

from __future__ import annotations

import ctypes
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

logger = logging.getLogger(__name__)

# Exact ggml-org/llama.cpp release tag matching commit f5e6915c28f10330885fcb9243a93ae98d3115ab
# vendored in llama-cpp-python==0.3.38 (zero ABI drift in llama.h / mtmd.h).
DEFAULT_LLAMA_CPP_TAG = "b12651"
LLAMA_LIB_DIR_ENV = "KOMA_LLAMA_LIB_DIR"
_GITHUB_RELEASES_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases"
_PROVISION_LOCK = threading.Lock()
_DOWNLOAD_TIMEOUT_SECONDS = 300.0
_PROBE_TIMEOUT_SECONDS = 20.0

_READY_LOCK = threading.Lock()
_ACTIVE_LIB_DIR: Path | None = None
_ACTIVE_HAS_GPU: bool = False
_BACKENDS_LOADED_DIR: Path | None = None


def _shared_lib_filename(base: str) -> str:
    if sys.platform == "win32":
        return f"{base}.dll"
    if sys.platform == "darwin":
        return f"lib{base}.dylib"
    return f"lib{base}.so"


def _is_shared_lib_member(filename: str) -> bool:
    name = Path(filename).name.lower()
    if not name:
        return False
    if sys.platform == "win32":
        return name.endswith(".dll")
    if sys.platform == "darwin":
        return name.endswith(".dylib") or name.endswith(".metal")
    return ".so" in name and (name.endswith(".so") or ".so." in name)


def managed_llama_lib_root() -> Path:
    explicit = os.getenv(LLAMA_LIB_DIR_ENV, "").strip()
    if explicit:
        return Path(explicit).expanduser()
    app_data = os.getenv("KOMA_APP_DATA_DIR", "").strip()
    if app_data:
        return Path(app_data).expanduser() / "tools" / "llama-lib"
    models_root = os.getenv("KOMA_MODELS_ROOT", "").strip()
    if models_root:
        return Path(models_root).expanduser() / "_tools" / "llama-lib"
    return Path.home() / ".koma-studio" / "tools" / "llama-lib"


def managed_llama_lib_dir(tag: str = DEFAULT_LLAMA_CPP_TAG) -> Path:
    explicit = os.getenv(LLAMA_LIB_DIR_ENV, "").strip()
    if explicit:
        return Path(explicit).expanduser()
    return managed_llama_lib_root() / tag


def _dir_has_core_libs(directory: Path) -> bool:
    if not directory.is_dir():
        return False
    llama_lib = directory / _shared_lib_filename("llama")
    ggml_lib = directory / _shared_lib_filename("ggml")
    return llama_lib.is_file() and ggml_lib.is_file()


def resolve_managed_llama_lib_dir() -> Path | None:
    explicit = os.getenv(LLAMA_LIB_DIR_ENV, "").strip()
    if explicit:
        candidate = Path(explicit).expanduser()
        return candidate.resolve() if _dir_has_core_libs(candidate) else None

    preferred = managed_llama_lib_dir(DEFAULT_LLAMA_CPP_TAG)
    if _dir_has_core_libs(preferred):
        return preferred.resolve()

    root = managed_llama_lib_root()
    if root.is_dir():
        if _dir_has_core_libs(root):
            return root.resolve()
        for child in sorted(root.iterdir(), reverse=True):
            if _dir_has_core_libs(child):
                return child.resolve()
    return None


_GITHUB_RELEASES_DOWNLOAD_BASE = "https://github.com/ggml-org/llama.cpp/releases/download"


def _platform_asset_suffixes(*, prefer_gpu: bool) -> list[str]:
    machine = platform.machine().lower()
    is_arm64 = machine in {"arm64", "aarch64"}

    if sys.platform == "win32":
        if is_arm64:
            return ["bin-win-cpu-arm64.zip", "bin-win-arm64.zip"]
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


def _direct_release_candidates(tag: str, *, prefer_gpu: bool) -> list[tuple[str, dict[str, Any]]]:
    """Build deterministic GitHub Releases CDN URLs (never subject to api.github.com 60 req/hr quota)."""
    candidates: list[tuple[str, dict[str, Any]]] = []
    for suffix in _platform_asset_suffixes(prefer_gpu=prefer_gpu):
        name = f"llama-{tag}-{suffix}"
        url = f"{_GITHUB_RELEASES_DOWNLOAD_BASE}/{tag}/{name}"
        candidates.append((tag, {"name": name, "browser_download_url": url}))
    return candidates


def _github_api_headers() -> dict[str, str]:
    headers = {"Accept": "application/vnd.github+json"}
    token = (os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _select_asset_candidates(
    assets: list[dict[str, Any]], *, prefer_gpu: bool
) -> list[dict[str, Any]]:
    patterns = _platform_asset_suffixes(prefer_gpu=prefer_gpu)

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


def _load_ggml_backends(lib_dir: Path) -> None:
    """Explicitly load dynamic ggml backend plugins (Vulkan/CPU variants) from lib_dir."""
    global _BACKENDS_LOADED_DIR
    resolved = lib_dir.resolve()
    if _BACKENDS_LOADED_DIR == resolved:
        return

    # PyTorch / ONNX Runtime already initialize Intel OpenMP (libiomp5md.dll);
    # ggml-cpu-*.dll links LLVM OpenMP (libomp.dll). Allow both to coexist.
    os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")

    if sys.platform == "win32":
        try:
            os.add_dll_directory(str(resolved))
        except OSError:
            pass

    ggml_path = resolved / _shared_lib_filename("ggml")
    if not ggml_path.is_file():
        return

    try:
        ggml = ctypes.CDLL(str(ggml_path))
        reg_count_fn = getattr(ggml, "ggml_backend_reg_count", None)
        load_from_path_fn = getattr(ggml, "ggml_backend_load_all_from_path", None)
        if load_from_path_fn is not None:
            load_from_path_fn.argtypes = [ctypes.c_char_p]
            load_from_path_fn.restype = None
            already = 0
            if reg_count_fn is not None:
                reg_count_fn.argtypes = []
                reg_count_fn.restype = ctypes.c_size_t
                already = int(reg_count_fn())
            if already == 0:
                load_from_path_fn(str(resolved).encode("utf-8"))
        _BACKENDS_LOADED_DIR = resolved
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "llama_runtime.ggml_backend_load_failed",
            extra={"lib_dir": str(resolved), "error": str(exc)},
        )


def _probe_llama_cpp(lib_dir: Path | None, *, require_mtmd: bool = False) -> tuple[bool, bool]:
    """Probe llama_cpp in a child process so 0xc000001d cannot crash the backend.

    Returns ``(healthy, supports_gpu_offload)``.
    """
    env = os.environ.copy()
    env.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
    if lib_dir is not None:
        resolved = str(lib_dir.resolve())
        env["LLAMA_CPP_LIB_PATH"] = resolved
        env["MTMD_CPP_LIB"] = resolved
    else:
        env.pop("LLAMA_CPP_LIB_PATH", None)
        env.pop("MTMD_CPP_LIB", None)

    probe_code = (
        "import ctypes, os, pathlib, sys\n"
        "lib_dir = os.environ.get('LLAMA_CPP_LIB_PATH')\n"
        "if lib_dir:\n"
        "    p = pathlib.Path(lib_dir)\n"
        "    if sys.platform == 'win32':\n"
        "        os.add_dll_directory(str(p))\n"
        "    ggml_name = 'ggml.dll' if sys.platform == 'win32' else ('libggml.dylib' if sys.platform == 'darwin' else 'libggml.so')\n"
        "    gp = p / ggml_name\n"
        "    if gp.is_file():\n"
        "        g = ctypes.CDLL(str(gp))\n"
        "        fn = getattr(g, 'ggml_backend_load_all_from_path', None)\n"
        "        if fn is not None:\n"
        "            fn.argtypes = [ctypes.c_char_p]\n"
        "            fn.restype = None\n"
        "            fn(str(p).encode('utf-8'))\n"
        "import llama_cpp\n"
        "llama_cpp.llama_backend_init()\n"
        f"{'import llama_cpp.mtmd_cpp' if require_mtmd else ''}\n"
        "gpu = bool(llama_cpp.llama_supports_gpu_offload())\n"
        "print('GPU=1' if gpu else 'GPU=0')\n"
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-c", probe_code],
            env=env,
            capture_output=True,
            text=True,
            timeout=_PROBE_TIMEOUT_SECONDS,
            check=False,
        )
    except Exception:  # noqa: BLE001
        return False, False

    if proc.returncode != 0:
        return False, False
    has_gpu = "GPU=1" in (proc.stdout or "")
    return True, has_gpu


def _extract_shared_libs_zip(archive_path: Path, dest_dir: Path) -> int:
    dest_resolved = dest_dir.resolve()
    extracted = 0
    with zipfile.ZipFile(archive_path, "r") as zf:
        for member in zf.infolist():
            if member.is_dir():
                continue
            if not _is_shared_lib_member(member.filename):
                continue
            flat_name = Path(member.filename).name
            target = (dest_resolved / flat_name).resolve()
            if not str(target).startswith(str(dest_resolved)):
                raise RuntimeError(f"Unsafe archive member path: {member.filename}")
            with zf.open(member, "r") as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            extracted += 1
    return extracted


def _extract_shared_libs_tar(archive_path: Path, dest_dir: Path) -> int:
    dest_resolved = dest_dir.resolve()
    extracted = 0
    with tarfile.open(archive_path, "r:*") as tf:
        for member in tf.getmembers():
            if not member.isfile() and not member.issym():
                continue
            if not _is_shared_lib_member(member.name):
                continue
            flat_name = Path(member.name).name
            target = (dest_resolved / flat_name).resolve()
            if not str(target).startswith(str(dest_resolved)):
                raise RuntimeError(f"Unsafe archive member path: {member.name}")
            if member.issym():
                link_target = Path(member.linkname).name
                if target.exists() or target.is_symlink():
                    target.unlink()
                os.symlink(link_target, target)
            else:
                src = tf.extractfile(member)
                if src is not None:
                    with src, target.open("wb") as dst:
                        shutil.copyfileobj(src, dst)
            extracted += 1
    return extracted


def _fetch_release_candidates(*, prefer_gpu: bool) -> list[tuple[str, dict[str, Any]]]:
    # 1. Deterministic direct GitHub Releases CDN URLs for the pinned ABI-matched tag.
    #    Zero api.github.com calls — completely immune to the 60 req/hr unauthenticated quota.
    direct = _direct_release_candidates(DEFAULT_LLAMA_CPP_TAG, prefer_gpu=prefer_gpu)
    if direct:
        return direct

    # 2. Fallback: query GitHub API only if direct candidate generation produced nothing.
    headers = _github_api_headers()
    results: list[tuple[str, dict[str, Any]]] = []
    with httpx.Client(timeout=20.0, follow_redirects=True) as client:
        try:
            resp = client.get(f"{_GITHUB_RELEASES_API}/tags/{DEFAULT_LLAMA_CPP_TAG}", headers=headers)
            if resp.status_code == 200:
                rel = resp.json()
                assets = rel.get("assets") if isinstance(rel, dict) else None
                if isinstance(assets, list):
                    for asset in _select_asset_candidates(
                        [a for a in assets if isinstance(a, dict)], prefer_gpu=prefer_gpu
                    ):
                        results.append((DEFAULT_LLAMA_CPP_TAG, asset))
        except Exception as exc:  # noqa: BLE001
            logger.warning("llama_runtime.tag_fetch_failed", extra={"tag": DEFAULT_LLAMA_CPP_TAG, "error": str(exc)})

        if results:
            return results

        resp = client.get(f"{_GITHUB_RELEASES_API}?per_page=25", headers=headers)
        resp.raise_for_status()
        releases = resp.json()
        if isinstance(releases, list):
            for rel in releases:
                if not isinstance(rel, dict):
                    continue
                tag = str(rel.get("tag_name") or "")
                assets = rel.get("assets")
                if not isinstance(assets, list) or not assets:
                    continue
                candidates = _select_asset_candidates(
                    [a for a in assets if isinstance(a, dict)], prefer_gpu=prefer_gpu
                )
                if candidates:
                    return [(tag or DEFAULT_LLAMA_CPP_TAG, asset) for asset in candidates]
    return results


def _download_and_install_libs(tag: str, asset: dict[str, Any], *, require_mtmd: bool) -> Path:
    name = str(asset["name"])
    url = str(asset["browser_download_url"])
    target_dir = managed_llama_lib_dir(tag)
    target_dir.parent.mkdir(parents=True, exist_ok=True)
    logger.info("llama_runtime.provision.downloading", extra={"tag": tag, "asset": name})

    with tempfile.TemporaryDirectory(prefix="koma-llama-lib-", dir=str(target_dir.parent)) as tmp:
        tmp_path = Path(tmp)
        archive_path = tmp_path / name
        with httpx.Client(timeout=_DOWNLOAD_TIMEOUT_SECONDS, follow_redirects=True) as client:
            with client.stream("GET", url) as resp:
                resp.raise_for_status()
                with archive_path.open("wb") as handle:
                    for chunk in resp.iter_bytes(chunk_size=1024 * 1024):
                        raise_if_cancelled()
                        handle.write(chunk)

        extract_dir = tmp_path / "libs"
        extract_dir.mkdir(parents=True, exist_ok=True)
        if name.lower().endswith(".zip"):
            count = _extract_shared_libs_zip(archive_path, extract_dir)
        else:
            count = _extract_shared_libs_tar(archive_path, extract_dir)

        if count == 0 or not _dir_has_core_libs(extract_dir):
            raise RuntimeError(f"Archive '{name}' did not contain required llama shared libraries.")

        healthy, has_gpu = _probe_llama_cpp(extract_dir, require_mtmd=require_mtmd)
        if not healthy:
            raise RuntimeError(f"Extracted shared libraries from '{name}' failed in-process probe.")

        staging = target_dir.with_name(f"{target_dir.name}.staging-{os.getpid()}")
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        shutil.copytree(extract_dir, staging, symlinks=True)
        if target_dir.exists():
            shutil.rmtree(target_dir, ignore_errors=True)
        staging.rename(target_dir)

    logger.info(
        "llama_runtime.provision.ready",
        extra={"tag": tag, "lib_dir": str(target_dir), "has_gpu": has_gpu},
    )
    return target_dir.resolve()


def _activate_lib_dir(lib_dir: Path) -> None:
    resolved = str(lib_dir.resolve())
    os.environ["LLAMA_CPP_LIB_PATH"] = resolved
    os.environ["MTMD_CPP_LIB"] = resolved
    if sys.platform == "win32":
        try:
            os.add_dll_directory(resolved)
        except OSError:
            pass
    _load_ggml_backends(lib_dir)


def ensure_llama_cpp_ready(
    *,
    require_mtmd: bool = False,
    prefer_gpu: bool | None = None,
) -> Any:
    """Return an initialized, healthy ``llama_cpp`` module running in-process.

    Automatically provisions ABI-matched portable shared libraries (Vulkan +
    dynamic multi-arch CPU variants) when the bundled Layer-1 ``llama_cpp/lib``
    crashes (e.g. ``0xc000001d`` AVX-512) or lacks GPU offload on a GPU host.
    """
    global _ACTIVE_LIB_DIR, _ACTIVE_HAS_GPU

    # Respect already-loaded module (including unit-test mocks in sys.modules).
    existing_mod = sys.modules.get("llama_cpp")
    if existing_mod is not None:
        if _ACTIVE_LIB_DIR is not None:
            _load_ggml_backends(_ACTIVE_LIB_DIR)
        if require_mtmd:
            import importlib

            importlib.import_module("llama_cpp.mtmd_cpp")
        return existing_mod

    with _READY_LOCK:
        existing_mod = sys.modules.get("llama_cpp")
        if existing_mod is not None:
            if _ACTIVE_LIB_DIR is not None:
                _load_ggml_backends(_ACTIVE_LIB_DIR)
            if require_mtmd:
                import importlib

                importlib.import_module("llama_cpp.mtmd_cpp")
            return existing_mod

        want_gpu = get_device_info().has_gpu if prefer_gpu is None else bool(prefer_gpu)
        auto_provision_allowed = os.getenv("KOMA_DISABLE_AUTO_PROVISION", "").strip() != "1"

        # 1. Check already-provisioned managed shared-library directory.
        managed_dir = resolve_managed_llama_lib_dir()
        if managed_dir is not None:
            healthy, has_gpu = _probe_llama_cpp(managed_dir, require_mtmd=require_mtmd)
            if healthy:
                _activate_lib_dir(managed_dir)
                import llama_cpp  # pyright: ignore[reportMissingImports]

                if require_mtmd:
                    import llama_cpp.mtmd_cpp  # noqa: F401  # pyright: ignore[reportMissingImports]
                _ACTIVE_LIB_DIR = managed_dir
                _ACTIVE_HAS_GPU = has_gpu
                return llama_cpp

        # 2. Probe bundled llama_cpp/lib in an isolated child process.
        bundled_healthy, bundled_gpu = _probe_llama_cpp(None, require_mtmd=require_mtmd)
        if bundled_healthy and (not want_gpu or bundled_gpu or not auto_provision_allowed):
            import llama_cpp  # pyright: ignore[reportMissingImports]

            if require_mtmd:
                import llama_cpp.mtmd_cpp  # noqa: F401  # pyright: ignore[reportMissingImports]
            _ACTIVE_HAS_GPU = bundled_gpu
            return llama_cpp

        # 3. Provision ABI-matched portable shared libraries (no llama-server.exe).
        if auto_provision_allowed:
            with _PROVISION_LOCK:
                managed_dir = resolve_managed_llama_lib_dir()
                if managed_dir is not None:
                    healthy, has_gpu = _probe_llama_cpp(managed_dir, require_mtmd=require_mtmd)
                    if healthy:
                        _activate_lib_dir(managed_dir)
                        import llama_cpp  # pyright: ignore[reportMissingImports]

                        if require_mtmd:
                            import llama_cpp.mtmd_cpp  # noqa: F401  # pyright: ignore[reportMissingImports]
                        _ACTIVE_LIB_DIR = managed_dir
                        _ACTIVE_HAS_GPU = has_gpu
                        return llama_cpp

                last_error: Exception | None = None
                try:
                    candidates = _fetch_release_candidates(prefer_gpu=want_gpu)
                except Exception as exc:  # noqa: BLE001
                    candidates = []
                    last_error = exc

                for tag, asset in candidates:
                    try:
                        installed_dir = _download_and_install_libs(
                            tag, asset, require_mtmd=require_mtmd
                        )
                        _activate_lib_dir(installed_dir)
                        import llama_cpp  # pyright: ignore[reportMissingImports]

                        if require_mtmd:
                            import llama_cpp.mtmd_cpp  # noqa: F401  # pyright: ignore[reportMissingImports]
                        _ACTIVE_LIB_DIR = installed_dir
                        _, has_gpu = _probe_llama_cpp(installed_dir, require_mtmd=require_mtmd)
                        _ACTIVE_HAS_GPU = has_gpu
                        return llama_cpp
                    except Exception as exc:  # noqa: BLE001
                        last_error = exc
                        logger.warning(
                            "llama_runtime.provision.candidate_failed",
                            extra={"tag": tag, "asset": asset.get("name"), "error": str(exc)},
                        )

                if bundled_healthy:
                    logger.warning(
                        "llama_runtime.provision.falling_back_to_bundled_cpu",
                        extra={"error": str(last_error) if last_error else None},
                    )
                    import llama_cpp  # pyright: ignore[reportMissingImports]

                    if require_mtmd:
                        import llama_cpp.mtmd_cpp  # noqa: F401  # pyright: ignore[reportMissingImports]
                    _ACTIVE_HAS_GPU = bundled_gpu
                    return llama_cpp

                raise RuntimeError(
                    f"Failed to initialize in-process llama.cpp runtime: {last_error or 'no compatible native library found'}"
                ) from last_error

        raise RuntimeError(
            "Bundled llama-cpp-python native library is incompatible with this CPU and auto-provisioning is disabled."
        )


def active_llama_has_gpu() -> bool:
    return _ACTIVE_HAS_GPU
