from __future__ import annotations

import ctypes
from collections.abc import Callable, Collection, Sequence
from dataclasses import dataclass
from functools import lru_cache
import gc
import importlib
import logging
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import sysconfig
import threading
from typing import Any, Final

LOGGER = logging.getLogger("mini-backend")

# GPU cache releasers registered by the modules that own model caches
# (models/*/factory.py, routers/pipeline.py). This inversion keeps core
# device code from importing models.* or routers.*.
_gpu_cache_releasers: list[Callable[[], None]] = []
_gpu_cache_releasers_lock = threading.Lock()

_oom_transition_releasers: list[Callable[[], None]] = []
_oom_transition_releasers_lock = threading.Lock()


def register_gpu_cache_releaser(release: Callable[[], None]) -> Callable[[], None]:
    """Decorator: modules owning InferenceSession/torch caches register their
    clear function here, so core never imports models/* or routers/*."""
    with _gpu_cache_releasers_lock:
        _gpu_cache_releasers.append(release)
    return release


def unregister_gpu_cache_releaser(release: Callable[[], None]) -> None:
    with _gpu_cache_releasers_lock:
        try:
            _gpu_cache_releasers.remove(release)
        except ValueError:
            pass


def register_oom_transition_releaser(release: Callable[[], None]) -> Callable[[], None]:
    with _oom_transition_releasers_lock:
        _oom_transition_releasers.append(release)
    return release


def unregister_oom_transition_releaser(release: Callable[[], None]) -> None:
    with _oom_transition_releasers_lock:
        try:
            _oom_transition_releasers.remove(release)
        except ValueError:
            pass


def run_oom_transition_releasers() -> None:
    with _oom_transition_releasers_lock:
        releasers = tuple(_oom_transition_releasers)
    for release in releasers:
        try:
            release()
        except Exception:  # noqa: BLE001
            LOGGER.exception("OOM transition releaser failed")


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
            "cudnn/bin/cudnn64_8.dll",
            "cudnn/bin/cudnn_cnn_infer64_8.dll",
        )
    if profile in {"nvidia-cuda", "nvidia-tensorrt"}:
        return ("cudnn/bin/cudnn64_9.dll",)
    # No explicit profile: keep the tolerant both-generations attempt.
    return (
        "cudnn/bin/cudnn64_8.dll",
        "cudnn/bin/cudnn_cnn_infer64_8.dll",
        "cudnn/bin/cudnn64_9.dll",
    )


def _preload_nvidia_dlls() -> None:
    """Load NVIDIA DLLs in dependency order BEFORE importing onnxruntime.

    With multiple co-installed versions (cu11 from the legacy profile + cu12
    from reinstalls), the load order decides what the Windows loader resolves;
    without the preload the CUDA provider fails on session creation.
    """
    if os.name != "nt":
        return
    site_packages = Path(sys.prefix) / "Lib" / "site-packages"
    nvidia_root = site_packages / "nvidia"
    if not nvidia_root.is_dir():
        return

    ordered = [
        "cuda_runtime/bin",
        "cuda_nvrtc/bin",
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
            os.add_dll_directory(dir_str)
        except OSError:
            pass
        if dir_str not in os.environ.get("PATH", ""):
            os.environ["PATH"] = dir_str + os.pathsep + os.environ.get("PATH", "")

    # Only preload the cuDNN generation matching the active profile; see
    # `_cudnn_preload_dlls_for_profile` for why mixing generations crashes.
    profile = (os.getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()
    cudnn_preloads = _cudnn_preload_dlls_for_profile(profile)

    for rel in (
        "cuda_runtime/bin/cudart64_110.dll",
        "cuda_runtime/bin/cudart64_12.dll",
        "cublas/bin/cublas64_11.dll",
        "cublas/bin/cublasLt64_11.dll",
        "cublas/bin/cublas64_12.dll",
        "cufft/bin/cufft64_10.dll",
        "curand/bin/curand64_10.dll",
        "cusolver/bin/cusolver64_11.dll",
        "cusparse/bin/cusparse64_11.dll",
        *cudnn_preloads,
    ):
        dll = nvidia_root / rel
        if dll.exists():
            try:
                ctypes.WinDLL(str(dll))
            except OSError:
                pass


_preload_nvidia_dlls()

import onnxruntime as ort  # noqa: E402  — requires the DLLs to be pre-loaded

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
    global ort

    for module_name in list(sys.modules):
        if module_name == "onnxruntime" or module_name.startswith("onnxruntime."):
            sys.modules.pop(module_name, None)

    ort = importlib.import_module("onnxruntime")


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
    if os.name != "nt":
        return True, []

    if profile is None:
        profile = (os.getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()

    critical = _PROFILE_CRITICAL_FILES.get(profile)
    if not critical:
        # CPU / apple-mps / unknown -- no GPU DLLs needed
        return True, []

    site_packages, resolution_error = _resolve_onnxruntime_site_packages_root()
    if site_packages is None:
        return False, [
            f"cannot resolve site-packages for profile '{profile}'",
            resolution_error or "unknown onnxruntime import error",
        ]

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
    if os.name != "nt":
        return True

    if profile is None:
        profile = (os.getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()

    if not profile or profile in {"cpu", "apple-mps"}:
        return True

    LOGGER.info("[dll-repair] Re-installing DLLs for profile '%s'...", profile)

    site_packages, resolution_error = _resolve_onnxruntime_site_packages_root()
    if site_packages is None:
        LOGGER.warning(
            "[dll-repair] Detected malformed onnxruntime install for profile '%s': %s. Purging stale runtime files before reinstall.",
            profile,
            resolution_error or "unknown import error",
        )
        _purge_broken_onnxruntime_install()

    # Run ensure-mini-deps.py in a subprocess so it uses the same Python
    # interpreter and venv as the current process.
    # monorepo: maintenance script lives inside the package itself
    script = Path(__file__).resolve().parents[1] / "scripts" / "ensure-mini-deps.py"
    if not script.exists():
        LOGGER.error("[dll-repair] ensure-mini-deps.py not found at %s", script)
        return False

    env = os.environ.copy()
    env["MINI_BACKEND_ACCELERATION_PROFILE"] = profile

    result = subprocess.run(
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
        _reload_onnxruntime_module()
    except Exception as exc:
        LOGGER.error("[dll-repair] Failed to reload onnxruntime after repair: %s", exc)
        return False

    # Re-register DLL directories now that packages are re-installed.
    _add_nvidia_dll_directories()
    return True


def _add_nvidia_dll_directories() -> None:
    if os.name != "nt":
        return

    try:
        site_packages = Path(ort.__file__).resolve().parent.parent
    except Exception:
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
            os.add_dll_directory(dir_str)
        except OSError:
            pass
        if dir_str not in os.environ.get("PATH", ""):
            os.environ["PATH"] = dir_str + os.pathsep + os.environ.get("PATH", "")


# Register NVIDIA DLL directories at module load time, before any torch import.
_add_nvidia_dll_directories()


AccelerationProfile = str
SUPPORTED_MODEL_FAMILIES = ("ocr", "detection", "enhance", "inpainting", "translation")
PROFILE_PROVIDER_ORDER: dict[AccelerationProfile, tuple[str, ...]] = {
    "nvidia-tensorrt": (
        "TensorrtExecutionProvider",
        "CUDAExecutionProvider",
        "CPUExecutionProvider",
    ),
    "nvidia-cuda": ("CUDAExecutionProvider", "CPUExecutionProvider"),
    "nvidia-cuda-legacy": ("CUDAExecutionProvider", "CPUExecutionProvider"),
    "amd-rocm": ("ROCMExecutionProvider", "CPUExecutionProvider"),
    "apple-mps": ("CoreMLExecutionProvider", "CPUExecutionProvider"),
    "intel-openvino": ("OpenVINOExecutionProvider", "CPUExecutionProvider"),
    "windows-directml": (
        "WebGPUExecutionProvider",
        "DmlExecutionProvider",
        "CPUExecutionProvider",
    ),
    "cpu": ("CPUExecutionProvider",),
}
VALID_ACCELERATION_PROFILES = {
    "auto",
    "cpu",
    "nvidia-cuda",
    "nvidia-cuda-legacy",
    "nvidia-tensorrt",
    "apple-mps",
    "amd-rocm",
    "intel-openvino",
    "windows-directml",
}


def _preload_onnx_runtime_gpu_dlls() -> None:
    preload = getattr(ort, "preload_dlls", None)
    if not callable(preload):
        return

    try:
        import torch  # type: ignore  # noqa: F401
    except Exception:
        pass

    try:
        preload(directory="")
    except Exception:
        try:
            preload()
        except Exception:
            # Best-effort only. If preload fails we fall back to ORT defaults.
            return


def _get_onnx_available_providers() -> tuple[str, ...]:
    provider_getter = getattr(ort, "get_available_providers", None)
    if callable(provider_getter):
        return tuple(provider_getter())

    capi = getattr(ort, "capi", None)
    for state_name in ("_pybind_state", "onnxruntime_pybind11_state"):
        state = getattr(capi, state_name, None)
        provider_getter = getattr(state, "get_available_providers", None)
        if callable(provider_getter):
            return tuple(provider_getter())

    LOGGER.warning(
        "onnxruntime is missing provider discovery APIs; falling back to CPUExecutionProvider"
    )
    return ("CPUExecutionProvider",)


def reset_device_runtime_cache() -> None:
    _detect_onnx_providers.cache_clear()
    get_device_info.cache_clear()


@dataclass(frozen=True)
class TorchRuntimeInfo:
    backend: str
    device_name: str
    vram_gb: float | None
    has_gpu: bool


@dataclass(frozen=True)
class DeviceInfo:
    name: str
    has_gpu: bool
    onnx_provider: str
    available_onnx_providers: tuple[str, ...]
    vram_gb: float | None
    acceleration_profile: AccelerationProfile = "cpu"
    fallback_reason: str | None = None
    supported_model_families: tuple[str, ...] = SUPPORTED_MODEL_FAMILIES
    system_ram_gb: float | None = None
    ram_bandwidth_gbs: float | None = None


def _detect_system_ram_gb() -> float | None:
    try:
        import psutil

        total_bytes = float(psutil.virtual_memory().total)
    except Exception:  # noqa: BLE001 - best-effort probe, RAM stays unknown
        return None
    if total_bytes <= 0:
        return None
    return round(total_bytes / (1024**3), 1)


def _read_total_memory_gb(raw_memory: Any) -> float | None:
    try:
        total_memory = float(raw_memory or 0.0)
    except Exception:
        return None

    if total_memory <= 0:
        return None
    return round(total_memory / (1024**3), 2)


class _NvmlMemory(ctypes.Structure):
    _fields_ = [
        ("total", ctypes.c_uint64),
        ("free", ctypes.c_uint64),
        ("used", ctypes.c_uint64),
    ]


def _probe_nvml_vram_info() -> tuple[int, int] | None:
    lib_name = "nvml.dll" if os.name == "nt" else "libnvidia-ml.so.1"
    try:
        nvml = ctypes.CDLL(lib_name)
    except OSError:
        return None
    initialized = False
    try:
        if nvml.nvmlInit_v2() != 0:
            return None
        initialized = True
        handle = ctypes.c_void_p()
        if nvml.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(handle)) != 0:
            return None
        mem = _NvmlMemory()
        if nvml.nvmlDeviceGetMemoryInfo(handle, ctypes.byref(mem)) != 0:
            return None
        if mem.total <= 0:
            return None
        return int(mem.total), int(mem.free)
    except Exception:  # noqa: BLE001
        return None
    finally:
        if initialized:
            try:
                nvml.nvmlShutdown()
            except Exception:  # noqa: BLE001
                pass


class _Guid(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_uint8 * 8),
    ]


class _Luid(ctypes.Structure):
    _fields_ = [("LowPart", ctypes.c_uint32), ("HighPart", ctypes.c_int32)]


class _DxgiAdapterDesc1(ctypes.Structure):
    _fields_ = [
        ("Description", ctypes.c_wchar * 128),
        ("VendorId", ctypes.c_uint32),
        ("DeviceId", ctypes.c_uint32),
        ("SubSysId", ctypes.c_uint32),
        ("Revision", ctypes.c_uint32),
        ("DedicatedVideoMemory", ctypes.c_size_t),
        ("DedicatedSystemMemory", ctypes.c_size_t),
        ("SharedSystemMemory", ctypes.c_size_t),
        ("AdapterLuid", _Luid),
        ("Flags", ctypes.c_uint32),
    ]


def _com_vtable_fn(obj_ptr: ctypes.c_void_p, index: int, restype: Any, *argtypes: Any) -> Any:
    vtable = ctypes.cast(obj_ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    proto = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)
    return proto(vtable[index])


def _probe_dxgi_vram_bytes() -> int | None:
    if os.name != "nt":
        return None
    try:
        dxgi = ctypes.WinDLL("dxgi.dll")
    except OSError:
        return None
    iid_factory1 = _Guid(
        0x770AAE78,
        0xF26F,
        0x4DBA,
        (ctypes.c_uint8 * 8)(0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87),
    )
    factory_ptr = ctypes.c_void_p()
    try:
        create_fn = dxgi.CreateDXGIFactory1
        create_fn.argtypes = [ctypes.POINTER(_Guid), ctypes.POINTER(ctypes.c_void_p)]
        create_fn.restype = ctypes.c_long
        if create_fn(ctypes.byref(iid_factory1), ctypes.byref(factory_ptr)) != 0 or not factory_ptr:
            return None
        enum_adapters1 = _com_vtable_fn(factory_ptr, 12, ctypes.c_long, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p))
        best_vram = 0
        idx = 0
        while True:
            adapter_ptr = ctypes.c_void_p()
            hr = enum_adapters1(factory_ptr, idx, ctypes.byref(adapter_ptr))
            if hr != 0 or not adapter_ptr:
                break
            idx += 1
            try:
                get_desc1 = _com_vtable_fn(adapter_ptr, 10, ctypes.c_long, ctypes.POINTER(_DxgiAdapterDesc1))
                desc = _DxgiAdapterDesc1()
                if get_desc1(adapter_ptr, ctypes.byref(desc)) == 0:
                    # Skip software/WARP adapters (DXGI_ADAPTER_FLAG_SOFTWARE = 2).
                    if (desc.Flags & 2) == 0 and int(desc.DedicatedVideoMemory) > best_vram:
                        best_vram = int(desc.DedicatedVideoMemory)
            finally:
                release_adapter = _com_vtable_fn(adapter_ptr, 2, ctypes.c_ulong)
                release_adapter(adapter_ptr)
        return best_vram if best_vram > 0 else None
    except Exception:  # noqa: BLE001
        return None
    finally:
        if factory_ptr:
            try:
                release_factory = _com_vtable_fn(factory_ptr, 2, ctypes.c_ulong)
                release_factory(factory_ptr)
            except Exception:  # noqa: BLE001
                pass


def _probe_fallback_vram_gb() -> float | None:
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            _, total_bytes = torch.cuda.mem_get_info(0)
            vram = _read_total_memory_gb(total_bytes)
            if vram is not None:
                return vram
    except Exception:  # noqa: BLE001
        pass

    nvml_info = _probe_nvml_vram_info()
    if nvml_info is not None:
        vram = _read_total_memory_gb(nvml_info[0])
        if vram is not None:
            return vram

    dxgi_bytes = _probe_dxgi_vram_bytes()
    if dxgi_bytes is not None:
        return _read_total_memory_gb(dxgi_bytes)

    return None


def _detect_torch_device() -> TorchRuntimeInfo:
    try:
        import torch  # type: ignore
    except Exception:
        return TorchRuntimeInfo(
            backend="cpu", device_name="CPU", vram_gb=None, has_gpu=False
        )

    try:
        if torch.cuda.is_available():
            props: Any = torch.cuda.get_device_properties(0)
            backend = "rocm" if getattr(torch.version, "hip", None) else "cuda"
            return TorchRuntimeInfo(
                backend=backend,
                device_name=str(getattr(props, "name", "CUDA GPU")),
                vram_gb=_read_total_memory_gb(getattr(props, "total_memory", 0.0)),
                has_gpu=True,
            )
    except Exception:
        return TorchRuntimeInfo(
            backend="cuda", device_name="CUDA GPU", vram_gb=None, has_gpu=True
        )

    try:
        mps_backend = getattr(getattr(torch, "backends", None), "mps", None)
        if mps_backend and mps_backend.is_available():
            return TorchRuntimeInfo(
                backend="mps",
                device_name="Apple Silicon GPU",
                vram_gb=None,
                has_gpu=True,
            )
    except Exception:
        pass

    return TorchRuntimeInfo(
        backend="cpu", device_name="CPU", vram_gb=None, has_gpu=False
    )


def _coerce_torch_runtime_info(
    value: TorchRuntimeInfo | tuple[bool, str, float | None],
) -> TorchRuntimeInfo:
    if isinstance(value, TorchRuntimeInfo):
        return value
    has_gpu, device_name, vram_gb = value
    backend = "cuda" if has_gpu else "cpu"
    return TorchRuntimeInfo(
        backend=backend,
        device_name=device_name,
        vram_gb=vram_gb,
        has_gpu=has_gpu,
    )


def _resolve_forced_profile() -> str:
    raw_profile = (os.getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()
    if raw_profile in VALID_ACCELERATION_PROFILES:
        return raw_profile

    legacy_device = (os.getenv("MINI_BACKEND_FORCE_DEVICE") or "").strip().lower()
    if legacy_device == "cpu":
        return "cpu"
    if legacy_device in {"gpu", "cuda"}:
        return "nvidia-cuda"
    return "auto"


@lru_cache(maxsize=1)
def _detect_onnx_providers() -> tuple[tuple[str, ...], bool]:
    _preload_onnx_runtime_gpu_dlls()
    providers = _get_onnx_available_providers()

    has_cuda_provider = "CUDAExecutionProvider" in providers
    if not has_cuda_provider:
        return providers, False

    if os.name == "nt":
        provider_dll = (
            Path(ort.__file__).resolve().parent
            / "capi"
            / "onnxruntime_providers_cuda.dll"
        )
        if not provider_dll.exists():
            filtered = tuple(
                provider
                for provider in providers
                if provider != "CUDAExecutionProvider"
            )
            return filtered, False

        try:
            ctypes.WinDLL(str(provider_dll))
        except OSError:
            # Some Windows setups expose CUDAExecutionProvider correctly via
            # onnxruntime even though loading the provider DLL directly with
            # ctypes fails due to transitive dependency resolution rules.
            # Trust ORT's provider list and let actual session creation fail
            # later if the runtime is truly unusable.
            return providers, True

    return providers, True


def _resolve_auto_profile(
    *,
    system_name: str,
    providers: tuple[str, ...],
    has_cuda_provider: bool,
    torch_info: TorchRuntimeInfo,
) -> AccelerationProfile:
    if "TensorrtExecutionProvider" in providers and (
        has_cuda_provider or torch_info.backend == "cuda"
    ):
        return "nvidia-tensorrt"
    if "OpenVINOExecutionProvider" in providers:
        return "intel-openvino"
    if torch_info.backend == "mps" or "CoreMLExecutionProvider" in providers:
        return "apple-mps"
    if torch_info.backend == "rocm" or "ROCMExecutionProvider" in providers:
        return "amd-rocm"
    if has_cuda_provider or torch_info.backend == "cuda":
        return "nvidia-cuda"
    if system_name == "Darwin" and platform.machine().lower().startswith("arm"):
        return "apple-mps"
    if "WebGPUExecutionProvider" in providers or "DmlExecutionProvider" in providers:
        return "windows-directml"
    return "cpu"


def _resolve_requested_profile(
    *,
    system_name: str,
    providers: tuple[str, ...],
    has_cuda_provider: bool,
    torch_info: TorchRuntimeInfo,
) -> AccelerationProfile:
    forced_profile = _resolve_forced_profile()
    if forced_profile != "auto":
        return forced_profile
    return _resolve_auto_profile(
        system_name=system_name,
        providers=providers,
        has_cuda_provider=has_cuda_provider,
        torch_info=torch_info,
    )


def _resolve_provider_for_profile(
    profile: AccelerationProfile,
    providers: tuple[str, ...],
) -> tuple[str, str | None]:
    available_set = set(providers)
    provider_order = PROFILE_PROVIDER_ORDER.get(profile, PROFILE_PROVIDER_ORDER["cpu"])
    selected_provider = next(
        (provider for provider in provider_order if provider in available_set), None
    )
    if selected_provider:
        fallback_reason = None
        if selected_provider == "CPUExecutionProvider" and profile != "cpu":
            if profile == "nvidia-cuda":
                fallback_reason = "onnx_cuda_provider_unavailable"
            elif profile == "nvidia-cuda-legacy":
                fallback_reason = "onnx_cuda_legacy_provider_unavailable"
            elif profile == "nvidia-tensorrt":
                fallback_reason = "onnx_tensorrt_provider_unavailable"
            elif profile == "amd-rocm":
                fallback_reason = "onnx_rocm_provider_unavailable"
            elif profile == "apple-mps":
                fallback_reason = "coreml_only_for_onnx"
            elif profile == "intel-openvino":
                fallback_reason = "openvino_provider_unavailable"
            elif profile == "windows-directml":
                fallback_reason = "onnx_directml_provider_unavailable"
        return selected_provider, fallback_reason
    return (
        "CPUExecutionProvider",
        "onnx_provider_unavailable" if profile != "cpu" else None,
    )


@lru_cache(maxsize=1)
def get_device_info() -> DeviceInfo:
    system_name = platform.system()
    providers, has_cuda_provider = _detect_onnx_providers()
    torch_info = _coerce_torch_runtime_info(_detect_torch_device())
    requested_profile = _resolve_requested_profile(
        system_name=system_name,
        providers=providers,
        has_cuda_provider=has_cuda_provider,
        torch_info=torch_info,
    )
    system_ram_gb = _detect_system_ram_gb()

    if requested_profile == "cpu":
        return DeviceInfo(
            name="CPU (forced)" if _resolve_forced_profile() == "cpu" else "CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=providers,
            vram_gb=None,
            acceleration_profile="cpu",
            fallback_reason=None,
            system_ram_gb=system_ram_gb,
        )

    selected_provider, fallback_reason = _resolve_provider_for_profile(
        requested_profile, providers
    )

    profile_name_map = {
        "nvidia-tensorrt": torch_info.device_name
        if torch_info.has_gpu
        else "NVIDIA TensorRT",
        "nvidia-cuda": torch_info.device_name if torch_info.has_gpu else "NVIDIA CUDA",
        "nvidia-cuda-legacy": torch_info.device_name
        if torch_info.has_gpu
        else "NVIDIA Legacy (CUDA)",
        "amd-rocm": torch_info.device_name if torch_info.has_gpu else "AMD ROCm",
        "apple-mps": torch_info.device_name
        if torch_info.has_gpu
        else "Apple Silicon GPU",
        "intel-openvino": torch_info.device_name
        if torch_info.has_gpu
        else "Intel OpenVINO",
        "windows-directml": torch_info.device_name
        if torch_info.has_gpu
        else "Windows GPU (DirectML / WebGPU)",
    }
    profile_has_gpu = requested_profile != "cpu"
    if requested_profile == "nvidia-cuda" and not (
        has_cuda_provider or torch_info.backend == "cuda"
    ):
        profile_has_gpu = False
    if requested_profile == "nvidia-cuda-legacy" and not (
        has_cuda_provider or torch_info.backend == "cuda"
    ):
        profile_has_gpu = False
    if requested_profile == "nvidia-tensorrt" and not (
        "TensorrtExecutionProvider" in providers
        or has_cuda_provider
        or torch_info.backend == "cuda"
    ):
        profile_has_gpu = False
    if requested_profile == "amd-rocm" and not (
        "ROCMExecutionProvider" in providers or torch_info.backend == "rocm"
    ):
        profile_has_gpu = False
    if requested_profile == "apple-mps" and not (
        "CoreMLExecutionProvider" in providers or torch_info.backend == "mps"
    ):
        profile_has_gpu = False
    if (
        requested_profile == "intel-openvino"
        and "OpenVINOExecutionProvider" not in providers
    ):
        profile_has_gpu = torch_info.has_gpu
    if requested_profile == "windows-directml" and not (
        "WebGPUExecutionProvider" in providers
        or "DmlExecutionProvider" in providers
        or torch_info.has_gpu
    ):
        profile_has_gpu = False

    resolved_vram_gb = torch_info.vram_gb
    if profile_has_gpu and resolved_vram_gb is None and requested_profile != "apple-mps":
        resolved_vram_gb = _probe_fallback_vram_gb()

    return DeviceInfo(
        name=profile_name_map.get(requested_profile, torch_info.device_name),
        has_gpu=profile_has_gpu,
        onnx_provider=selected_provider,
        available_onnx_providers=providers,
        vram_gb=resolved_vram_gb,
        acceleration_profile=requested_profile,
        fallback_reason=fallback_reason,
        system_ram_gb=system_ram_gb,
    )


LOW_VRAM_THRESHOLD_GB: Final[float] = 6.0

_CUDA_LEGACY_PROVIDER_OPTIONS: dict[str, str] = {
    "cudnn_conv_algo_search": "HEURISTIC",
    "cudnn_conv_use_max_workspace": "0",
    "arena_extend_strategy": "kSameAsRequested",
}

_LOW_VRAM_CUDA_PROVIDER_OPTIONS: dict[str, str] = {
    "arena_extend_strategy": "kSameAsRequested",
}


_CONSERVATIVE_LOW_VRAM_WARNED = False


def is_low_vram_gpu(device_info: DeviceInfo) -> bool:
    """Return True when the active GPU has <= 6 GB VRAM (or unknown non-Apple GPU)."""
    global _CONSERVATIVE_LOW_VRAM_WARNED
    if not device_info.has_gpu:
        return False
    if device_info.vram_gb is not None:
        return device_info.vram_gb <= LOW_VRAM_THRESHOLD_GB
    if device_info.acceleration_profile == "apple-mps":
        return (
            device_info.system_ram_gb is not None
            and device_info.system_ram_gb <= LOW_VRAM_THRESHOLD_GB
        )
    if not _CONSERVATIVE_LOW_VRAM_WARNED:
        _CONSERVATIVE_LOW_VRAM_WARNED = True
        LOGGER.warning(
            "device.low_vram_conservative_fallback",
            extra={"profile": device_info.acceleration_profile},
        )
    return True


def get_free_vram_bytes() -> int | None:
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            free_bytes, _ = torch.cuda.mem_get_info(0)
            return int(free_bytes)
    except Exception:  # noqa: BLE001
        pass
    nvml_info = _probe_nvml_vram_info()
    return nvml_info[1] if nvml_info is not None else None


def should_evict_gpu_caches(
    device_info: DeviceInfo, *, estimated_peak_mb: float = 1536.0
) -> bool:
    if not device_info.has_gpu:
        return False
    if is_low_vram_gpu(device_info):
        return True
    free_bytes = get_free_vram_bytes()
    if free_bytes is not None and free_bytes < estimated_peak_mb * 1024 * 1024:
        return True
    return False


def get_onnx_execution_providers(
    device_info: DeviceInfo,
) -> list[str | tuple[str, dict[str, str]]]:
    available_set = set(device_info.available_onnx_providers)
    is_legacy = device_info.acceleration_profile == "nvidia-cuda-legacy"
    ordered: list[str | tuple[str, dict[str, str]]] = []
    seen: set[str] = set()
    for provider in PROFILE_PROVIDER_ORDER.get(
        device_info.acceleration_profile, ("CPUExecutionProvider",)
    ):
        if provider == "CPUExecutionProvider":
            if "CPUExecutionProvider" in available_set and provider not in seen:
                ordered.append(provider)
                seen.add(provider)
            continue
        if device_info.onnx_provider == "CPUExecutionProvider":
            continue
        if provider in available_set and provider not in seen:
            if is_legacy and provider == "CUDAExecutionProvider":
                ordered.append((provider, dict(_CUDA_LEGACY_PROVIDER_OPTIONS)))
            elif provider == "CUDAExecutionProvider" and is_low_vram_gpu(device_info):
                ordered.append((provider, dict(_LOW_VRAM_CUDA_PROVIDER_OPTIONS)))
            else:
                ordered.append(provider)
            seen.add(provider)

    if "CPUExecutionProvider" in available_set and "CPUExecutionProvider" not in seen:
        ordered.append("CPUExecutionProvider")
    if not ordered:
        ordered.append("CPUExecutionProvider")
    return ordered


type OnnxProviderSpec = str | tuple[str, dict[str, str]]


def get_provider_specs(
    device_info: DeviceInfo,
) -> tuple[OnnxProviderSpec, ...]:
    """Validated ORT session provider specs: names or (name, options) pairs.

    `get_onnx_execution_providers` legitimately returns the tuple form for
    profiles that require provider options (e.g. the CUDA-legacy cuDNN 8
    heuristics); callers must not stringify it.
    """
    specs: list[OnnxProviderSpec] = []
    for provider in get_onnx_execution_providers(device_info):
        if isinstance(provider, str) and provider:
            specs.append(provider)
            continue
        if (
            isinstance(provider, tuple)
            and len(provider) == 2
            and isinstance(provider[0], str)
            and provider[0]
            and isinstance(provider[1], dict)
            and all(
                isinstance(key, str) and isinstance(value, str)
                for key, value in provider[1].items()
            )
        ):
            specs.append((provider[0], dict(provider[1])))
            continue
        raise TypeError(
            "Expected ONNX provider names or (name, options) pairs"
        )
    if not specs:
        raise ValueError("The selected device has no ONNX execution providers")
    return tuple(specs)


type FrozenOnnxProviderSpec = str | tuple[str, tuple[tuple[str, str], ...]]


def freeze_provider_specs(
    specs: Sequence[OnnxProviderSpec],
) -> tuple[FrozenOnnxProviderSpec, ...]:
    """Hashable canonical form of provider specs (for engine cache keys).

    Options dicts are frozen as sorted (key, value) tuples so equal option
    sets always produce equal keys regardless of dict insertion order.
    """
    frozen: list[FrozenOnnxProviderSpec] = []
    for spec in specs:
        if isinstance(spec, str):
            frozen.append(spec)
            continue
        frozen.append((spec[0], tuple(sorted(spec[1].items()))))
    return tuple(frozen)


def accelerator_identity() -> str:
    info = get_device_info()
    if not info.has_gpu:
        return "cpu"
    torch_info = _coerce_torch_runtime_info(_detect_torch_device())
    return "|".join(
        (info.acceleration_profile, torch_info.device_name, str(torch_info.vram_gb))
    )


def build_device_payload(
    device_info: DeviceInfo,
) -> dict[str, str | bool | float | None | list[str]]:
    available_providers = list(device_info.available_onnx_providers)
    payload: dict[str, str | bool | float | None | list[str]] = {
        "name": device_info.name,
        "has_gpu": device_info.has_gpu,
        "provider": device_info.onnx_provider,
        "available_providers": available_providers,
        "vram_gb": device_info.vram_gb,
        "profile": device_info.acceleration_profile,
        "fallback_reason": device_info.fallback_reason,
        "supported_model_families": list(device_info.supported_model_families),
        "nvidia_cuda_available": "CUDAExecutionProvider" in available_providers,
        "nvidia_tensorrt_available": "TensorrtExecutionProvider" in available_providers,
        "intel_openvino_available": "OpenVINOExecutionProvider" in available_providers,
        "amd_rocm_available": "ROCMExecutionProvider" in available_providers,
        "windows_directml_available": "DmlExecutionProvider" in available_providers,
        "webgpu_available": "WebGPUExecutionProvider" in available_providers,
    }
    system_ram_gb = getattr(device_info, "system_ram_gb", None)
    if system_ram_gb is not None:
        payload["system_ram_gb"] = system_ram_gb
    ram_bandwidth_gbs = getattr(device_info, "ram_bandwidth_gbs", None)
    if ram_bandwidth_gbs is not None:
        payload["ram_bandwidth_gbs"] = ram_bandwidth_gbs
    return payload


def build_cpu_device_info(
    device_info: DeviceInfo | None = None,
    *,
    fallback_reason: str | None = None,
) -> DeviceInfo:
    current = device_info or get_device_info()
    available = current.available_onnx_providers
    if "CPUExecutionProvider" not in available:
        available = (*available, "CPUExecutionProvider")
    return DeviceInfo(
        name="CPU",
        has_gpu=False,
        onnx_provider="CPUExecutionProvider",
        available_onnx_providers=available,
        vram_gb=None,
        acceleration_profile="cpu",
        fallback_reason=fallback_reason,
        supported_model_families=current.supported_model_families,
        system_ram_gb=getattr(current, "system_ram_gb", None),
    )


_gpu_lease_lock = threading.Lock()
_gpu_lease_count = 0


def acquire_gpu_memory_lease() -> None:
    global _gpu_lease_count
    with _gpu_lease_lock:
        _gpu_lease_count += 1


def release_gpu_memory_lease() -> None:
    global _gpu_lease_count
    with _gpu_lease_lock:
        _gpu_lease_count -= 1


def active_gpu_memory_leases() -> int:
    with _gpu_lease_lock:
        return _gpu_lease_count


def release_gpu_memory(*, force: bool = False) -> None:
    """Release cached GPU memory after an inference operation.

    Calls gc.collect() to free Python-level cyclic references, then
    torch.cuda.empty_cache() + ipc_collect() to return unused cached VRAM
    back to the CUDA allocator pool.  Safe to call unconditionally — if
    torch is not installed or CUDA is unavailable, errors are silently
    suppressed.
    """
    if not force:
        with _gpu_lease_lock:
            if _gpu_lease_count > 0:
                return
    if force:
        gc.collect()
    else:
        gc.collect(0)
    try:
        import torch  # noqa: PLC0415 - optional heavy dependency
    except (ImportError, OSError):
        return
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            if force:
                torch.cuda.ipc_collect()
    except RuntimeError:
        LOGGER.debug("torch CUDA cache release failed", exc_info=True)


def release_onnx_gpu_memory(
    *,
    exclude: Collection[Callable[[], None]] = (),
) -> None:
    """Release ONNX Runtime GPU memory by clearing registered model caches.

    ONNX Runtime holds GPU memory in its CUDA allocator even after
    inference completes. Factories that hold InferenceSession references
    register their clear function via ``register_gpu_cache_releaser``, so
    this function clears every cache without importing models/* or routers/*.
    """
    excluded = set(exclude)
    with _gpu_cache_releasers_lock:
        releasers = tuple(_gpu_cache_releasers)
    for release in releasers:
        if release in excluded:
            continue
        try:
            release()
        except Exception:  # noqa: BLE001 - one broken cache must not block the others
            LOGGER.exception("GPU cache releaser failed")
    release_gpu_memory(force=True)
