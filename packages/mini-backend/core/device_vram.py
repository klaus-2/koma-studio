"""Device/VRAM dataclasses, RAM + VRAM probes, and the low-VRAM policy.

Split out of ``core.device`` (facade) — import symbols from ``core.device``.
"""

from __future__ import annotations

import ctypes
import logging
import os
import sys
from dataclasses import dataclass
from types import ModuleType
from typing import Any, Final

LOGGER = logging.getLogger("mini-backend")


def _facade() -> ModuleType:
    """The ``core.device`` facade module (falls back to this module when imported standalone)."""
    return sys.modules.get("core.device") or sys.modules[__name__]


@dataclass(frozen=True)
class TorchRuntimeInfo:
    backend: str
    device_name: str
    vram_gb: float | None
    has_gpu: bool


SUPPORTED_MODEL_FAMILIES = ("ocr", "detection", "enhance", "inpainting", "translation")


@dataclass(frozen=True)
class DeviceInfo:
    name: str
    has_gpu: bool
    onnx_provider: str
    available_onnx_providers: tuple[str, ...]
    vram_gb: float | None
    acceleration_profile: str = "cpu"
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


def _probe_nvml_driver_version() -> tuple[int, int] | None:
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
        getter = nvml.nvmlSystemGetDriverVersion
        getter.argtypes = [ctypes.c_char_p, ctypes.c_uint]
        getter.restype = ctypes.c_int
        buffer = ctypes.create_string_buffer(128)
        if getter(buffer, ctypes.c_uint(len(buffer))) != 0:
            return None
        raw = buffer.value.decode("utf-8", errors="replace").strip()
        parts = raw.split(".")
        if len(parts) < 2 or not parts[0].isdigit() or not parts[1].isdigit():
            return None
        return int(parts[0]), int(parts[1])
    except Exception as exc:  # noqa: BLE001
        LOGGER.debug("nvml driver probe failed: %s", type(exc).__name__)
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


def _probe_dxgi_best_adapter() -> tuple[int, int] | None:
    """Return (adapter index, dedicated VRAM bytes) for the best non-software adapter."""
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
        best_index = 0
        idx = 0
        while True:
            adapter_ptr = ctypes.c_void_p()
            hr = enum_adapters1(factory_ptr, idx, ctypes.byref(adapter_ptr))
            if hr != 0 or not adapter_ptr:
                break
            adapter_index = idx
            idx += 1
            try:
                get_desc1 = _com_vtable_fn(adapter_ptr, 10, ctypes.c_long, ctypes.POINTER(_DxgiAdapterDesc1))
                desc = _DxgiAdapterDesc1()
                if get_desc1(adapter_ptr, ctypes.byref(desc)) == 0:
                    # Skip software/WARP adapters (DXGI_ADAPTER_FLAG_SOFTWARE = 2).
                    if (desc.Flags & 2) == 0 and int(desc.DedicatedVideoMemory) > best_vram:
                        best_vram = int(desc.DedicatedVideoMemory)
                        best_index = adapter_index
            finally:
                release_adapter = _com_vtable_fn(adapter_ptr, 2, ctypes.c_ulong)
                release_adapter(adapter_ptr)
        return (best_index, best_vram) if best_vram > 0 else None
    except Exception:  # noqa: BLE001
        return None
    finally:
        if factory_ptr:
            try:
                release_factory = _com_vtable_fn(factory_ptr, 2, ctypes.c_ulong)
                release_factory(factory_ptr)
            except Exception:  # noqa: BLE001
                pass


def _probe_dxgi_vram_bytes() -> int | None:
    best = _probe_dxgi_best_adapter()
    return best[1] if best is not None else None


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


LOW_VRAM_THRESHOLD_GB: Final[float] = 6.0
CUDA_EXACT_ARENA_THRESHOLD_GB: Final[float] = 8.5

_CONSERVATIVE_LOW_VRAM_WARNED = False


def should_use_exact_cuda_arena(device_info: DeviceInfo) -> bool:
    if not device_info.has_gpu or device_info.vram_gb is None:
        return False
    if device_info.acceleration_profile not in {"nvidia-cuda", "nvidia-tensorrt"}:
        return False
    return device_info.vram_gb <= CUDA_EXACT_ARENA_THRESHOLD_GB


def is_low_vram_gpu(device_info: DeviceInfo) -> bool:
    """Return True when the active GPU has <= 6 GB VRAM (or unknown non-Apple GPU)."""
    facade = _facade()
    if not device_info.has_gpu:
        return False
    if device_info.vram_gb is not None:
        return device_info.vram_gb <= LOW_VRAM_THRESHOLD_GB
    if device_info.acceleration_profile == "apple-mps":
        return (
            device_info.system_ram_gb is not None
            and device_info.system_ram_gb <= LOW_VRAM_THRESHOLD_GB
        )
    if not facade._CONSERVATIVE_LOW_VRAM_WARNED:
        facade._CONSERVATIVE_LOW_VRAM_WARNED = True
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
