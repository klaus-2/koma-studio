"""NVIDIA / cuDNN DLL preload, verification, and repair (Windows).

Split out of ``core.device`` (facade) — import symbols from ``core.device``.
``ort`` and ``os`` are resolved through the facade at call time so pytest
monkeypatches of ``core.device.ort`` / ``core.device.os`` keep affecting this
module's behaviour.
"""

from __future__ import annotations

import ctypes
import importlib
import logging
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
from types import ModuleType

from core.device_providers import _NON_NVIDIA_PROFILES, _resolve_forced_profile

LOGGER = logging.getLogger("mini-backend")

_CUDNN9_PRELOAD_ORDER: tuple[str, ...] = (
    "cudnn/bin/cudnn_ops64_9.dll",
    "cudnn/bin/cudnn_graph64_9.dll",
    "cudnn/bin/cudnn_heuristic64_9.dll",
    "cudnn/bin/cudnn_engines_precompiled64_9.dll",
    "cudnn/bin/cudnn_engines_runtime_compiled64_9.dll",
    "cudnn/bin/cudnn_cnn64_9.dll",
    "cudnn/bin/cudnn_adv64_9.dll",
    "cudnn/bin/cudnn64_9.dll",
)
_CUDNN9_REQUIRED_ATOMIC: tuple[str, ...] = (
    "cudnn/bin/cudnn_ops64_9.dll",
    "cudnn/bin/cudnn_graph64_9.dll",
    "cudnn/bin/cudnn64_9.dll",
)

_CUDA12_PRELOAD_ORDER: tuple[str, ...] = (
    "cuda_runtime/bin/cudart64_12.dll",
    "cuda_nvrtc/bin/nvrtc64_120_0.dll",
    "nvjitlink/bin/nvJitLink_120_0.dll",
    "cublas/bin/cublasLt64_12.dll",
    "cublas/bin/cublas64_12.dll",
    "cufft/bin/cufft64_11.dll",
    "curand/bin/curand64_10.dll",
    "cusolver/bin/cusolver64_11.dll",
    "cusparse/bin/cusparse64_12.dll",
)
_CUDA11_PRELOAD_ORDER: tuple[str, ...] = (
    "cuda_runtime/bin/cudart64_110.dll",
    "cublas/bin/cublasLt64_11.dll",
    "cublas/bin/cublas64_11.dll",
    "cufft/bin/cufft64_10.dll",
    "curand/bin/curand64_10.dll",
    "cusolver/bin/cusolver64_11.dll",
    "cusparse/bin/cusparse64_11.dll",
)
_TORCH_LIB_CRITICAL_FILES: tuple[str, ...] = (
    "onnxruntime/capi/onnxruntime_providers_cuda.dll",
    "torch/lib/cudart64_*.dll",
    "torch/lib/cublas64_*.dll",
    "torch/lib/cublasLt64_*.dll",
    "torch/lib/cudnn64_*.dll",
    "torch/lib/cudnn_ops64_*.dll",
    "torch/lib/cudnn_cnn64_*.dll",
    "torch/lib/cudnn_engines_precompiled64_*.dll",
    "torch/lib/cudnn_engines_runtime_compiled64_*.dll",
    "torch/lib/cudnn_graph64_*.dll",
    "torch/lib/cudnn_heuristic64_*.dll",
)


def _facade() -> ModuleType:
    """The ``core.device`` facade module (falls back to this module when imported standalone)."""
    return sys.modules.get("core.device") or sys.modules[__name__]


def _cudnn_preload_dlls_for_profile(profile: str) -> tuple[str, ...]:
    """cuDNN DLLs to preload for *profile* — never both generations at once.

    cuDNN 8 and 9 facades resolve their sub-DLLs by module name, so having
    both generations in the process (co-installed cu11/cu12 wheels, plus the
    cuDNN 9 that torch/lib bundles) lets the loader pair mismatched versions
    and fail-fast with "Could not load symbol ... Error code 127" — a native
    abort no Python handler can catch.
    """
    if profile == "nvidia-cuda-legacy":
        return (
            "cudnn/bin/cudnn_ops_infer64_8.dll",
            "cudnn/bin/cudnn_cnn_infer64_8.dll",
            "cudnn/bin/cudnn64_8.dll",
        )
    if profile in {"nvidia-cuda", "nvidia-tensorrt"}:
        return _CUDNN9_PRELOAD_ORDER
    if profile in _NON_NVIDIA_PROFILES:
        return ()
    # No explicit profile: keep the tolerant both-generations attempt.
    return (
        "cudnn/bin/cudnn64_8.dll",
        "cudnn/bin/cudnn_cnn_infer64_8.dll",
        *_CUDNN9_PRELOAD_ORDER,
    )


def _cuda_preload_dlls_for_profile(profile: str) -> tuple[str, ...]:
    """CUDA DLL generation to preload for *profile* (never mix cu11/cu12)."""
    if profile == "nvidia-cuda-legacy":
        return _CUDA11_PRELOAD_ORDER
    if profile in {"nvidia-cuda", "nvidia-tensorrt"}:
        return _CUDA12_PRELOAD_ORDER
    return ()


def _cudnn9_preload_is_atomic(nvidia_root: Path) -> bool:
    """Only allow the cuDNN 9 facade when its core sub-DLLs are all present."""
    return all((nvidia_root / rel).exists() for rel in _CUDNN9_REQUIRED_ATOMIC)


def _torch_lib_dir() -> Path | None:
    candidate = Path(sys.prefix) / "Lib" / "site-packages" / "torch" / "lib"
    return candidate if candidate.is_dir() else None


def _torch_cudnn9_is_atomic(torch_lib: Path) -> bool:
    return all(
        (torch_lib / name).exists()
        for name in ("cudnn_ops64_9.dll", "cudnn_graph64_9.dll", "cudnn64_9.dll")
    )


def _preload_single_source_torch_lib(torch_lib: Path) -> None:
    facade = _facade()
    dir_str = str(torch_lib)
    try:
        facade.os.add_dll_directory(dir_str)
    except OSError:
        LOGGER.warning("[dll-preload] Could not register torch/lib DLL directory")
    if dir_str not in facade.os.environ.get("PATH", ""):
        facade.os.environ["PATH"] = dir_str + facade.os.pathsep + facade.os.environ.get("PATH", "")
    ort_module = getattr(facade, "ort", None)
    preload = getattr(ort_module, "preload_dlls", None)
    if callable(preload):
        try:
            preload(cuda=True, cudnn=True, msvc=True)
            return
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning("[dll-preload] ort.preload_dlls failed: %s", type(exc).__name__)
    if not _torch_cudnn9_is_atomic(torch_lib):
        LOGGER.warning("[dll-preload] Incomplete cuDNN 9 in torch/lib; skipping facade preload")
        return
    for rel in _CUDNN9_PRELOAD_ORDER:
        candidate = torch_lib / Path(rel).name
        if not candidate.exists():
            continue
        try:
            facade.ctypes.WinDLL(str(candidate))
        except OSError:
            LOGGER.warning("[dll-preload] Failed to preload %s from torch/lib", candidate.name)


def _preload_nvidia_dlls() -> None:
    """Load NVIDIA DLLs in dependency order BEFORE importing onnxruntime.

    With multiple co-installed versions (cu11 from the legacy profile + cu12
    from reinstalls), the load order decides what the Windows loader resolves;
    without the preload the CUDA provider fails on session creation.
    """
    facade = _facade()
    if facade.os.name != "nt":
        return

    profile = _resolve_forced_profile()
    if profile in _NON_NVIDIA_PROFILES:
        return

    site_packages = Path(sys.prefix) / "Lib" / "site-packages"
    nvidia_root = site_packages / "nvidia"
    if (
        profile != "nvidia-cuda-legacy"
        and not (nvidia_root / "cudnn" / "bin" / "cudnn64_9.dll").exists()
    ):
        torch_lib = _torch_lib_dir()
        if torch_lib is not None and (torch_lib / "cudnn64_9.dll").exists():
            _preload_single_source_torch_lib(torch_lib)
            return
    if not nvidia_root.is_dir():
        return

    ordered = [
        "cuda_runtime/bin",
        "cuda_nvrtc/bin",
        "nvjitlink/bin",
        "cublas/bin",
        "cufft/bin",
        "curand/bin",
        "cusolver/bin",
        "cusparse/bin",
        "cudnn/bin",
    ]
    dirs: list[str] = []
    for rel in ordered:
        d = nvidia_root / rel
        if d.is_dir():
            dirs.append(str(d))
    # cu11 wheels install DLLs at the subpackage root (no bin/ subdir)
    for pkg_dir in nvidia_root.iterdir():
        if pkg_dir.is_dir() and any(pkg_dir.glob("*.dll")):
            dirs.append(str(pkg_dir))

    for dir_str in dict.fromkeys(dirs):
        try:
            facade.os.add_dll_directory(dir_str)
        except OSError:
            LOGGER.debug("NVIDIA preload directory registration failed", exc_info=True)
        if dir_str not in facade.os.environ.get("PATH", ""):
            facade.os.environ["PATH"] = dir_str + facade.os.pathsep + facade.os.environ.get("PATH", "")

    # Only preload the cuDNN generation matching the active profile; see
    # `_cudnn_preload_dlls_for_profile` for why mixing generations crashes.
    cudnn_preloads = _cudnn_preload_dlls_for_profile(profile)
    if any(rel in _CUDNN9_PRELOAD_ORDER for rel in cudnn_preloads) and not _cudnn9_preload_is_atomic(
        nvidia_root
    ):
        LOGGER.warning(
            "[dll-preload] Incomplete cuDNN 9 install; skipping facade preload "
            "to avoid a native DLL split-brain abort."
        )
        cudnn_preloads = tuple(
            rel for rel in cudnn_preloads if rel not in _CUDNN9_PRELOAD_ORDER
        )

    for rel in (
        *_cuda_preload_dlls_for_profile(profile),
        *cudnn_preloads,
    ):
        dll = nvidia_root / rel
        if dll.exists():
            try:
                facade.ctypes.WinDLL(str(dll))
            except OSError:
                LOGGER.debug("NVIDIA preload failed for %s", dll.name, exc_info=True)


# ---------------------------------------------------------------------------
# Critical DLL paths per profile (Windows)
# These are verified at startup to catch missing / overwritten DLLs early.
# ---------------------------------------------------------------------------

_NVIDIA_DLL_CRITICAL_FILES: tuple[str, ...] = (
    # ONNX Runtime CUDA provider (inside onnxruntime package)
    "onnxruntime/capi/onnxruntime_providers_cuda.dll",
    # CUDA runtime (bundled by nvidia.cuda_runtime)
    "nvidia/cuda_runtime/bin/cudart64_*.dll",
    # cuBLAS
    "nvidia/cublas/bin/cublas64_*.dll",
    "nvidia/cublas/bin/cublasLt64_*.dll",
    # cuDNN 9 (cu12 wheels expose the new engine/graph DLLs)
    "nvidia/cudnn/bin/cudnn64_*.dll",
    "nvidia/cudnn/bin/cudnn_ops64_*.dll",
    "nvidia/cudnn/bin/cudnn_cnn64_*.dll",
    "nvidia/cudnn/bin/cudnn_engines_precompiled64_*.dll",
    "nvidia/cudnn/bin/cudnn_engines_runtime_compiled64_*.dll",
    "nvidia/cudnn/bin/cudnn_graph64_*.dll",
    "nvidia/cudnn/bin/cudnn_heuristic64_*.dll",
)

# Legacy profile pins ORT 1.18.1 + cuDNN 8 (cu11). cuDNN 8 does not ship the
# cudnn_engines_*/cudnn_graph*/cudnn_heuristic* DLLs — those were added in
# cuDNN 9 — so the legacy profile's critical set is a strict subset of the
# modern one. Treating them as critical would always fail verification and
# trigger the CPU fallback.
_NVIDIA_DLL_CRITICAL_FILES_CUDA_LEGACY: tuple[str, ...] = (
    "onnxruntime/capi/onnxruntime_providers_cuda.dll",
    "nvidia/cuda_runtime/bin/cudart64_*.dll",
    "nvidia/cublas/bin/cublas64_*.dll",
    "nvidia/cublas/bin/cublasLt64_*.dll",
    "nvidia/cudnn/bin/cudnn64_*.dll",
)

_AMD_DLL_CRITICAL_FILES: tuple[str, ...] = (
    "onnxruntime/capi/onnxruntime_providers_rocm.dll",
)

_INTEL_DLL_CRITICAL_FILES: tuple[str, ...] = (
    "onnxruntime/capi/onnxruntime_providers_openvino.dll",
)

_PROFILE_CRITICAL_FILES: dict[str, tuple[str, ...]] = {
    "nvidia-cuda": _NVIDIA_DLL_CRITICAL_FILES,
    "nvidia-cuda-legacy": _NVIDIA_DLL_CRITICAL_FILES_CUDA_LEGACY,
    "nvidia-tensorrt": _NVIDIA_DLL_CRITICAL_FILES,
    "amd-rocm": _AMD_DLL_CRITICAL_FILES,
    "intel-openvino": _INTEL_DLL_CRITICAL_FILES,
}

_ONNXRUNTIME_STALE_PATTERNS: tuple[str, ...] = (
    "onnxruntime",
    "onnxruntime.libs",
    "onnxruntime_gpu.libs",
    "onnxruntime*.dist-info",
)


def _get_site_packages_root() -> Path:
    purelib = sysconfig.get_paths().get("purelib")
    if purelib:
        return Path(purelib)

    if os.name == "nt":
        return Path(sys.prefix) / "Lib" / "site-packages"
    return (
        Path(sys.prefix)
        / "lib"
        / f"python{sys.version_info.major}.{sys.version_info.minor}"
        / "site-packages"
    )


def _resolve_onnxruntime_site_packages_root() -> tuple[Path | None, str | None]:
    ort = _facade().ort
    module_file = getattr(ort, "__file__", None)
    if isinstance(module_file, str) and module_file.strip():
        return Path(module_file).resolve().parent.parent, None

    module_spec = getattr(ort, "__spec__", None)
    search_locations = list(
        getattr(module_spec, "submodule_search_locations", []) or []
    )
    if getattr(module_spec, "origin", None) is None and search_locations:
        return (
            None,
            "onnxruntime namespace package detected; install is incomplete or inconsistent",
        )

    return None, "cannot resolve onnxruntime package location"


def _purge_broken_onnxruntime_install(site_packages_root: Path | None = None) -> bool:
    root = site_packages_root or _get_site_packages_root()
    removed_any = False

    for pattern in _ONNXRUNTIME_STALE_PATTERNS:
        for candidate in root.glob(pattern):
            if not candidate.exists():
                continue
            if candidate.is_dir():
                shutil.rmtree(candidate, ignore_errors=True)
            else:
                candidate.unlink(missing_ok=True)
            removed_any = True

    return removed_any


def _reload_onnxruntime_module() -> None:
    facade = _facade()
    for module_name in list(sys.modules):
        if module_name == "onnxruntime" or module_name.startswith("onnxruntime."):
            sys.modules.pop(module_name, None)

    facade.ort = importlib.import_module("onnxruntime")


def _glob_exists(root: Path, pattern: str) -> bool:
    """Check if at least one file matches *pattern* (supports ``*`` wildcard)."""
    if "*" in pattern:
        return any(root.glob(pattern))
    return (root / pattern).exists()


def verify_profile_dlls(profile: str | None = None) -> tuple[bool, list[str]]:
    """Return (all_ok, missing_patterns) for the given acceleration profile.

    On non-Windows platforms this always returns ``(True, [])`` because DLL
    verification is only relevant for Windows.
    """
    facade = _facade()
    if facade.os.name != "nt":
        return True, []

    if profile is None:
        profile = (facade.os.getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()

    critical = _PROFILE_CRITICAL_FILES.get(profile)
    if not critical:
        # CPU / apple-mps / unknown -- no GPU DLLs needed
        return True, []

    site_packages, resolution_error = facade._resolve_onnxruntime_site_packages_root()
    if site_packages is None:
        return False, [
            f"cannot resolve site-packages for profile '{profile}'",
            resolution_error or "unknown onnxruntime import error",
        ]

    if (
        profile in {"nvidia-cuda", "nvidia-tensorrt"}
        and not _glob_exists(site_packages, "nvidia/cudnn/bin/cudnn64_9.dll")
        and _glob_exists(site_packages, "torch/lib/cudnn64_9.dll")
    ):
        critical = _TORCH_LIB_CRITICAL_FILES

    missing: list[str] = []
    for pattern in critical:
        if not _glob_exists(site_packages, pattern):
            missing.append(pattern)

    return len(missing) == 0, missing


def repair_profile_dlls(profile: str | None = None) -> bool:
    """Re-install packages that provide the DLLs for *profile*.

    Delegates to ``ensure-mini-deps.py`` which knows how to install the
    correct ``nvidia-*``, ``onnxruntime-*``, and PyTorch CUDA wheels for
    each profile.  Returns ``True`` on success.
    """
    facade = _facade()
    if facade.os.name != "nt":
        return True

    if profile is None:
        profile = (facade.os.getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()

    if not profile or profile in {"cpu", "apple-mps"}:
        return True

    LOGGER.info("[dll-repair] Re-installing DLLs for profile '%s'...", profile)

    site_packages, resolution_error = facade._resolve_onnxruntime_site_packages_root()
    if site_packages is None:
        LOGGER.warning(
            "[dll-repair] Detected malformed onnxruntime install for profile '%s': %s. Purging stale runtime files before reinstall.",
            profile,
            resolution_error or "unknown import error",
        )
        facade._purge_broken_onnxruntime_install()

    # Run ensure-mini-deps.py in a subprocess so it uses the same Python
    # interpreter and venv as the current process.
    # monorepo: maintenance script lives inside the package itself
    script = Path(__file__).resolve().parents[1] / "scripts" / "ensure-mini-deps.py"
    if not script.exists():
        LOGGER.error("[dll-repair] ensure-mini-deps.py not found at %s", script)
        return False

    env = facade.os.environ.copy()
    env["MINI_BACKEND_ACCELERATION_PROFILE"] = profile

    result = facade.subprocess.run(
        [sys.executable, str(script)],
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
    )

    if result.returncode != 0:
        LOGGER.error(
            "[dll-repair] ensure-mini-deps.py failed (exit %d): %s",
            result.returncode,
            (result.stderr or "")[-500:],
        )
        return False

    LOGGER.info("[dll-repair] DLL repair completed for profile '%s'.", profile)

    try:
        facade._reload_onnxruntime_module()
    except Exception as exc:
        LOGGER.error("[dll-repair] Failed to reload onnxruntime after repair: %s", exc)
        return False

    # Re-register DLL directories now that packages are re-installed.
    facade._add_nvidia_dll_directories()
    return True


def _add_nvidia_dll_directories() -> None:
    facade = _facade()
    if facade.os.name != "nt" or _resolve_forced_profile() in _NON_NVIDIA_PROFILES:
        return

    try:
        site_packages = Path(facade.ort.__file__).resolve().parent.parent
    except Exception:
        LOGGER.debug("Cannot resolve ORT DLL directory", exc_info=True)
        return

    nvidia_root = site_packages / "nvidia"
    if not nvidia_root.is_dir():
        return

    registered: list[Path] = []
    for bin_dir in nvidia_root.glob("*/bin"):
        if bin_dir.is_dir():
            registered.append(bin_dir)
    # cu11 wheels (e.g. nvidia-cudnn-cu11 8.9.5.29) install DLLs at the
    # subpackage root, without bin/ — also register any directory that
    # directly contains *.dll files.
    for pkg_dir in nvidia_root.iterdir():
        if pkg_dir.is_dir() and any(pkg_dir.glob("*.dll")):
            registered.append(pkg_dir)

    for dll_dir in registered:
        dir_str = str(dll_dir)
        try:
            facade.os.add_dll_directory(dir_str)
        except OSError:
            LOGGER.debug("NVIDIA DLL directory registration failed", exc_info=True)
        if dir_str not in facade.os.environ.get("PATH", ""):
            facade.os.environ["PATH"] = dir_str + facade.os.pathsep + facade.os.environ.get("PATH", "")


def _preload_onnx_runtime_gpu_dlls() -> None:
    profile = _resolve_forced_profile()
    if profile in _NON_NVIDIA_PROFILES:
        return
    facade = _facade()
    preload = getattr(facade.ort, "preload_dlls", None)
    if not callable(preload):
        return

    try:
        import torch  # noqa: F401
    except Exception:
        LOGGER.debug("Torch preload unavailable", exc_info=True)

    site_packages = Path(sys.prefix) / "Lib" / "site-packages"
    use_default_first = (
        facade.os.name == "nt"
        and profile != "nvidia-cuda-legacy"
        and not (site_packages / "nvidia" / "cudnn" / "bin" / "cudnn64_9.dll").exists()
        and (site_packages / "torch" / "lib" / "cudnn64_9.dll").exists()
    )
    if use_default_first:
        try:
            preload(cuda=True, cudnn=True, msvc=True)
            return
        except Exception:
            LOGGER.debug("Default ORT preload failed", exc_info=True)

    try:
        preload(directory="")
    except Exception:
        LOGGER.debug("ORT site-packages preload failed", exc_info=True)
        try:
            preload()
        except Exception:
            LOGGER.debug("ORT preload failed", exc_info=True)
