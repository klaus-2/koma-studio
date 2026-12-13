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
    ordinal: int | None = None
    device_identity: str | None = None


@dataclass(frozen=True)
class TorchCandidateSelection:
    winner: TorchRuntimeInfo | None
    properties_unreadable: bool = False
    architecture_unsupported_capability: str | None = None
    driver_unsupported: bool = False
    diagnostic_reason_code: str | None = None
    diagnostic_driver_required: int | None = None
    diagnostic_capability: str | None = None


SUPPORTED_MODEL_FAMILIES = ("ocr", "detection", "enhance", "inpainting", "translation")


@dataclass(frozen=True, slots=True)
class VerifiedGpuCapabilities:
    profile: str
    onnx_ok: bool
    onnx_provider: str | None
    torch_ok: bool
    torch_backend: str | None
    ordinal: int | None = None
    dxgi_index: int | None = None
    device_identity: str | None = None
    device_name: str | None = None
    vram_gb: float | None = None
    luid: str | None = None
    onnx_status: str = "not_applicable"
    torch_status: str = "not_applicable"
    reason_code: str | None = None


@dataclass(frozen=True)
class DeviceInfo:
    name: str
    has_gpu: bool
    onnx_provider: str
    available_onnx_providers: tuple[str, ...]
    vram_gb: float | None
    ordinal: int | None = None
    device_identity: str | None = None
    dxgi_index: int | None = None
    luid: str | None = None
    acceleration_profile: str = "cpu"
    fallback_reason: str | None = None
    selection_reason_code: str | None = None
    selection_driver_required: int | None = None
    selection_compute_capability: str | None = None
    supported_model_families: tuple[str, ...] = SUPPORTED_MODEL_FAMILIES
    system_ram_gb: float | None = None
    ram_bandwidth_gbs: float | None = None
    torch_gpu_available: bool | None = None
    onnx_gpu_available: bool | None = None
    active_profile: str | None = None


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


def _nvml_identifier_key(identity: str) -> str:
    """Match Torch's bare UUID with NVML's ``GPU-`` prefixed UUID."""
    text = identity.strip()
    if text[:4].upper() == "GPU-":
        text = text[4:]
    return text.lower()


def _nvml_device_identity(nvml: ctypes.CDLL, handle: ctypes.c_void_p) -> str | None:
    """Read UUID first; NVML index is never treated as a device identity."""
    getter = getattr(nvml, "nvmlDeviceGetUUID", None)
    if getter is None:
        return None
    try:
        getter.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint]
        getter.restype = ctypes.c_int
        buffer = ctypes.create_string_buffer(128)
        if getter(handle, buffer, ctypes.c_uint(len(buffer))) != 0:
            return None
        raw = buffer.value.decode("utf-8", errors="replace").strip()
    except Exception as exc:  # noqa: BLE001
        LOGGER.debug("nvml uuid probe failed: %s", type(exc).__name__)
        return None
    return raw or None


def _probe_nvml_device(
    ordinal: int | None = None,
    expected_identity: str | None = None,
    *,
    require_identity: bool = False,
) -> tuple[str | None, int, int] | None:
    lib_name = "nvml.dll" if os.name == "nt" else "libnvidia-ml.so.1"
    try:
        nvml = ctypes.CDLL(lib_name)
    except OSError:
        return None
    handle_getter = getattr(nvml, "nvmlDeviceGetHandleByIndex_v2", None)
    memory_getter = getattr(nvml, "nvmlDeviceGetMemoryInfo", None)
    if not callable(handle_getter) or not callable(memory_getter):
        return None
    initialized = False
    try:
        if nvml.nvmlInit_v2() != 0:
            return None
        initialized = True
        if ordinal is None:
            return None
        handle = ctypes.c_void_p()
        if handle_getter(ordinal, ctypes.byref(handle)) != 0:
            return None
        identity = _nvml_device_identity(nvml, handle)
        identity_key = _nvml_identifier_key(identity) if identity is not None else None
        expected_key = (
            _nvml_identifier_key(expected_identity)
            if expected_identity is not None
            else None
        )
        if identity_key is None and (require_identity or expected_identity is not None):
            LOGGER.warning(
                "device.nvml_identity_unavailable",
                extra={"ordinal": ordinal, "expected": expected_identity},
            )
            return None
        if expected_key is not None and identity_key != expected_key:
            LOGGER.warning(
                "device.nvml_identity_mismatch",
                extra={"ordinal": ordinal, "expected": expected_identity},
            )
            return None
        mem = _NvmlMemory()
        if memory_getter(handle, ctypes.byref(mem)) != 0:
            return None
        if mem.total <= 0:
            return None
        return identity, int(mem.total), int(mem.free)
    except Exception as exc:  # noqa: BLE001
        LOGGER.debug("nvml probe failed: %s", type(exc).__name__)
        return None
    finally:
        if initialized:
            try:
                nvml.nvmlShutdown()
            except Exception:  # noqa: BLE001
                pass


def _probe_nvml_vram_info(
    ordinal: int | None = None, device_identity: str | None = None
) -> tuple[int, int] | None:
    """Compatibility wrapper; reads memory only for a correlated adapter."""
    if ordinal is None or device_identity is None:
        LOGGER.debug("device.nvml_correlation_unavailable")
        return None
    return _probe_nvml_correlated_vram(ordinal, device_identity)


def _probe_nvml_correlated_vram(
    ordinal: int | None, device_identity: str | None
) -> tuple[int, int] | None:
    """Only return NVML memory when its UUID matches the selected adapter."""
    if ordinal is None or device_identity is None:
        LOGGER.debug("device.nvml_correlation_unavailable")
        return None
    device = _probe_nvml_device(ordinal, expected_identity=device_identity)
    if device is None:
        return None
    nvml_identity, total_bytes, free_bytes = device
    if nvml_identity is None or _nvml_identifier_key(nvml_identity) != _nvml_identifier_key(device_identity):
        LOGGER.warning(
            "device.nvml_identity_mismatch",
            extra={"ordinal": ordinal, "expected": device_identity},
        )
        return None
    return total_bytes, free_bytes


def _nvml_indexes_for_identity(preferred: tuple[int, ...]) -> tuple[int, ...]:
    """Keep preferred ordinals first, then probe every NVML index once."""
    indexes = [ordinal for ordinal in preferred if ordinal >= 0]
    lib_name = "nvml.dll" if os.name == "nt" else "libnvidia-ml.so.1"
    try:
        nvml = ctypes.CDLL(lib_name)
        count_getter = getattr(nvml, "nvmlDeviceGetCount_v2", None)
        if not callable(count_getter):
            count_getter = getattr(nvml, "nvmlDeviceGetCount", None)
        if callable(count_getter) and callable(getattr(nvml, "nvmlInit_v2", None)):
            if nvml.nvmlInit_v2() == 0:
                try:
                    count_value = ctypes.c_uint()
                    if count_getter(ctypes.byref(count_value)) == 0:
                        indexes.extend(range(int(count_value.value)))
                finally:
                    try:
                        nvml.nvmlShutdown()
                    except Exception:  # noqa: BLE001
                        pass
    except Exception as exc:  # noqa: BLE001
        LOGGER.debug("device.nvml_enumeration_failed: %s", type(exc).__name__)
    return tuple(dict.fromkeys(indexes))


def _probe_nvml_vram_for_identity(
    device_identity: str | None, ordinals: tuple[int, ...]
) -> tuple[int, int] | None:
    """Resolve a UUID across candidate NVML indices before reading memory."""
    if device_identity is None:
        LOGGER.debug("device.nvml_identity_required")
        return None
    for ordinal in _nvml_indexes_for_identity(ordinals):
        device = _probe_nvml_device(ordinal, expected_identity=device_identity)
        if device is None:
            continue
        _, total_bytes, free_bytes = device
        return total_bytes, free_bytes
    LOGGER.warning(
        "device.nvml_identity_not_found", extra={"ordinals": len(ordinals)}
    )
    return None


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


@dataclass(frozen=True)
class DxgiAdapterInfo:
    index: int
    name: str
    luid: str
    dedicated_bytes: int
    shared_bytes: int


def _dxgi_luid(desc: _DxgiAdapterDesc1) -> str:
    low = int(desc.AdapterLuid.LowPart) & 0xFFFFFFFF
    high = int(desc.AdapterLuid.HighPart) & 0xFFFFFFFF
    return f"{low:08X}-{high:08X}"


def _probe_dxgi_adapters() -> tuple[DxgiAdapterInfo, ...]:
    """Enumerate physical DXGI adapters preserving index, name and LUID."""
    if os.name != "nt":
        return ()
    try:
        dxgi = ctypes.WinDLL("dxgi.dll")
    except OSError as exc:
        LOGGER.warning("device.dxgi_load_failed: %s", type(exc).__name__)
        return ()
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
            LOGGER.warning("device.dxgi_factory_failed")
            return ()
        enum_adapters1 = _com_vtable_fn(factory_ptr, 12, ctypes.c_long, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p))
        adapters: list[DxgiAdapterInfo] = []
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
                if get_desc1(adapter_ptr, ctypes.byref(desc)) == 0 and (desc.Flags & 2) == 0:
                    adapters.append(
                        DxgiAdapterInfo(
                            index=adapter_index,
                            name=str(desc.Description).strip(),
                            luid=_dxgi_luid(desc),
                            dedicated_bytes=int(desc.DedicatedVideoMemory),
                            shared_bytes=int(desc.SharedSystemMemory),
                        )
                    )
            finally:
                release_adapter = _com_vtable_fn(adapter_ptr, 2, ctypes.c_ulong)
                release_adapter(adapter_ptr)
        return tuple(adapters)
    except Exception as exc:  # noqa: BLE001
        LOGGER.warning("device.dxgi_enumeration_failed: %s", type(exc).__name__)
        return ()
    finally:
        if factory_ptr:
            try:
                release_factory = _com_vtable_fn(factory_ptr, 2, ctypes.c_ulong)
                release_factory(factory_ptr)
            except Exception:  # noqa: BLE001
                pass


def _probe_dxgi_best_adapter() -> tuple[int, int] | None:
    """Compatibility wrapper used by existing monkeypatched call sites."""
    adapters = _probe_dxgi_adapters()
    if not adapters:
        return None
    best = max(
        adapters,
        key=lambda adapter: (
            adapter.dedicated_bytes > 0,
            adapter.dedicated_bytes,
            -adapter.index,
        ),
    )
    return (best.index, best.dedicated_bytes) if best.dedicated_bytes > 0 else None


def _probe_dxgi_vram_bytes() -> int | None:
    best = _probe_dxgi_best_adapter()
    return best[1] if best is not None else None


def _probe_fallback_vram_gb(torch_info: TorchRuntimeInfo | None = None) -> float | None:
    torch = sys.modules.get("torch") if torch_info is not None else None
    try:
        if torch is not None and torch.cuda.is_available():
            ordinal = torch_info.ordinal if torch_info is not None else None
            if ordinal is None:
                LOGGER.debug("device.vram_probe_ordinal_unavailable")
            else:
                try:
                    _, total_bytes = torch.cuda.mem_get_info(ordinal)
                    vram = _read_total_memory_gb(total_bytes)
                    if vram is not None:
                        return vram
                except Exception as exc:  # noqa: BLE001
                    LOGGER.warning(
                        "device.vram_probe_failed",
                        extra={"ordinal": ordinal, "error": type(exc).__name__},
                    )
    except Exception as exc:  # noqa: BLE001
        LOGGER.warning(
            "device.cuda_probe_failed",
            extra={"error": type(exc).__name__},
        )
    device_identity = torch_info.device_identity if torch_info is not None else None
    ordinal = torch_info.ordinal if torch_info is not None else None
    nvml_info = _probe_nvml_vram_for_identity(
        device_identity, (ordinal,) if ordinal is not None else ()
    )
    return _read_total_memory_gb(nvml_info[0]) if nvml_info is not None else None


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


def get_free_vram_bytes(torch_info: TorchRuntimeInfo | None = None) -> int | None:
    if torch_info is not None:
        ordinal = torch_info.ordinal
        torch = sys.modules.get("torch")
        try:
            if (
                torch is not None
                and ordinal is not None
                and torch.cuda.is_available()
            ):
                free_bytes, _ = torch.cuda.mem_get_info(ordinal)
                return int(free_bytes)
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning(
                "device.free_vram_probe_failed",
                extra={"ordinal": ordinal, "error": type(exc).__name__},
            )
        nvml_info = _probe_nvml_vram_for_identity(
            torch_info.device_identity, (ordinal,) if ordinal is not None else ()
        )
        return nvml_info[1] if nvml_info is not None else None
    return None


def should_evict_gpu_caches(
    device_info: DeviceInfo, *, estimated_peak_mb: float = 1536.0
) -> bool:
    if not device_info.has_gpu:
        return False
    if is_low_vram_gpu(device_info):
        return True
    if device_info.acceleration_profile not in {
        "nvidia-cuda",
        "nvidia-tensorrt",
        "nvidia-cuda-legacy",
    }:
        return False
    torch_info = TorchRuntimeInfo(
        backend="cuda",
        device_name=device_info.name,
        vram_gb=device_info.vram_gb,
        has_gpu=True,
        ordinal=device_info.ordinal,
        device_identity=device_info.device_identity,
    )
    free_bytes = None
    try:
        free_bytes = _facade().get_free_vram_bytes(torch_info)
    except Exception as exc:  # noqa: BLE001
        LOGGER.warning(
            "device.free_vram_decision_failed",
            extra={"error": type(exc).__name__},
        )
    if free_bytes is not None and free_bytes < estimated_peak_mb * 1024 * 1024:
        return True
    return False
