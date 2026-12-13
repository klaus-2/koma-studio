"""Torch/ONNX provider detection, acceleration-profile resolution, and device payloads.

Split out of ``core.device`` (facade) — import symbols from ``core.device``.
Functions the test-suite monkeypatches on ``core.device`` are resolved
through the facade at call time (never bound directly) so patches keep
taking effect on the code paths below.
"""

from __future__ import annotations

from collections.abc import Sequence
from functools import lru_cache
import importlib
from importlib.util import find_spec
import logging
import os
from pathlib import Path
import platform
import re
import sys
import threading
from types import ModuleType
from typing import Any

from core.device_vram import (
    DeviceInfo,
    DxgiAdapterInfo,
    TorchCandidateSelection,
    TorchRuntimeInfo,
    VerifiedGpuCapabilities,
    _probe_nvml_driver_version,
    _read_total_memory_gb,
    should_use_exact_cuda_arena,
)

LOGGER = logging.getLogger("mini-backend")

AccelerationProfile = str

CPU_PROVIDER = "CPUExecutionProvider"
DIRECTML_PROVIDER = "DmlExecutionProvider"
WEBGPU_PROVIDER = "WebGpuExecutionProvider"
OPENVINO_PROVIDER = "OpenVINOExecutionProvider"
_OPENVINO_GPU_PREFIX = "GPU"
_OPENVINO_CPU_DEVICE = "CPU"
GENERIC_FALLBACK_REASON = "gpu_runtime_fallback_to_cpu"
ALLOWED_FALLBACK_REASONS: frozenset[str] = frozenset(
    {
        "onnx_cuda_provider_unavailable",
        "onnx_cuda_legacy_provider_unavailable",
        "onnx_tensorrt_provider_unavailable",
        "onnx_rocm_provider_unavailable",
        "openvino_provider_unavailable",
        "openvino_gpu_unavailable",
        "openvino_runtime_unavailable",
        "coreml_only_for_onnx",
        "onnx_directml_provider_unavailable",
        "onnx_directml_fallback_to_webgpu",
        "onnx_provider_unavailable",
        "runtime_warmup_fallback_to_cpu",
        "gpu_native_crash_to_cpu",
        "cuda_arch_unsupported_to_cpu",
        "cuda_properties_unreadable_to_cpu",
        "nvidia_driver_too_old_to_cpu",
        "dll_verify_failed_to_cpu",
        "gpu_runtime_probe_failed_to_cpu",
        "gpu_probe_timeout_to_cpu",
        "gpu_probe_unverified_to_cpu",
        "gpu_probe_invalid_output_to_cpu",
        "gpu_probe_onnx_failed_to_cpu",
        "gpu_probe_onnx_unverified_to_cpu",
        "gpu_probe_torch_failed_to_cpu",
        "gpu_probe_reverification_required",
        GENERIC_FALLBACK_REASON,
    }
)


def sanitize_fallback_reason(value: str | None) -> str | None:
    """Return a known structured reason code from the allowlist, never raw stderr or free text."""
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    if not normalized:
        return None
    if normalized in ALLOWED_FALLBACK_REASONS:
        return normalized
    return GENERIC_FALLBACK_REASON
_OPENVINO_GPU_TARGET_RE = re.compile(r"^GPU(?:\.[0-9]+)?$")


def is_webgpu_provider(provider: str) -> bool:
    """Return True when ``provider`` matches the runtime's WebGPU EP name."""
    return provider == WEBGPU_PROVIDER


def _is_openvino_gpu_target(target: str | None) -> bool:
    return bool(
        isinstance(target, str) and _OPENVINO_GPU_TARGET_RE.fullmatch(target)
    )


def _openvino_target_from_device_info(device_info: DeviceInfo) -> str | None:
    """Extract the confirmed OpenVINO GPU target consolidated on ``device_info``."""
    identity = getattr(device_info, "device_identity", None)
    if not isinstance(identity, str) or not identity.startswith("openvino:"):
        return None
    target = identity.removeprefix("openvino:").strip()
    return target if _is_openvino_gpu_target(target) else None


def _provider_name(spec: OnnxProviderSpec) -> str:
    return spec if isinstance(spec, str) else spec[0]


def _ort_sequential_execution_mode() -> object:
    """``ORT_SEQUENTIAL`` resolved through the facade that owns onnxruntime.

    ``core.device`` imports onnxruntime only after the NVIDIA DLL preload,
    so importing it here would bypass that ordering.
    """
    execution_mode = getattr(getattr(_facade(), "ort", None), "ExecutionMode", None)
    sequential = getattr(execution_mode, "ORT_SEQUENTIAL", None)
    if sequential is None:
        raise RuntimeError(
            "onnxruntime is unavailable; the DirectML session contract "
            "cannot be applied"
        )
    return sequential


def prepare_onnx_session_options(
    session_options: object,
    providers: Sequence[OnnxProviderSpec],
) -> None:
    """Apply the provider contracts of ``providers`` to ``session_options``.

    The caller's options are mutated in place, so custom settings that do
    not conflict with the contract survive. DirectML requires sequential
    execution, no memory pattern and no compiled-graph cache.
    """
    if DIRECTML_PROVIDER not in {_provider_name(spec) for spec in providers}:
        return
    setattr(session_options, "enable_mem_pattern", False)
    setattr(session_options, "execution_mode", _ort_sequential_execution_mode())
    if getattr(session_options, "optimized_model_filepath", ""):
        LOGGER.warning(
            "onnx.graph_cache.disabled_for_provider",
            extra={"provider": DIRECTML_PROVIDER},
        )
        setattr(session_options, "optimized_model_filepath", "")


@lru_cache(maxsize=1)
def probe_openvino_targets() -> tuple[str, ...] | None:
    """Inference devices exposed by the installed OpenVINO wheel.

    ``None`` means the OpenVINO runtime could not be queried at all; a
    queried wheel always lists CPU, so an empty tuple is not an answer.
    """
    try:
        module = importlib.import_module("openvino")
    except ImportError:
        LOGGER.info("device.openvino_runtime_unavailable")
        return None
    except Exception as exc:  # noqa: BLE001 - the plugin may fail to load
        LOGGER.warning("device.openvino_import_failed: %s", type(exc).__name__)
        return None
    core_factory = getattr(module, "Core", None)
    if not callable(core_factory):
        return None
    try:
        core = core_factory()
        devices = getattr(core, "available_devices", ())
    except Exception as exc:  # noqa: BLE001 - enumeration is best effort
        LOGGER.warning("device.openvino_enumeration_failed: %s", type(exc).__name__)
        return None
    if not isinstance(devices, (list, tuple)):
        return None
    return tuple(
        device.strip()
        for device in devices
        if isinstance(device, str) and device.strip()
    )


def _openvino_gpu_target(targets: Sequence[str]) -> str | None:
    """The GPU target of the wheel, or ``None`` when it exposes no GPU."""
    gpu_targets = [target for target in targets if _is_openvino_gpu_target(target)]
    if not gpu_targets:
        return None
    if _OPENVINO_GPU_PREFIX in gpu_targets:
        return _OPENVINO_GPU_PREFIX

    def _ordinal(target: str) -> int:
        suffix = target.split(".", 1)[1]
        return int(suffix) if suffix.isdigit() else 0

    return min(gpu_targets, key=lambda target: (_ordinal(target), target))


def resolve_openvino_device_type() -> str | None:
    """``device_type`` for the OpenVINO execution provider.

    The OpenVINO wheel owns the GPU numbering, so the DXGI adapter index is
    never translated into ``GPU.N``. ``None`` means the plugin could not be
    queried, so callers must not claim a confirmed OpenVINO GPU.
    """
    targets = _facade().probe_openvino_targets()
    if targets is None:
        return None
    gpu_target = _openvino_gpu_target(targets)
    if gpu_target is not None:
        return gpu_target
    return _OPENVINO_CPU_DEVICE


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
        DIRECTML_PROVIDER,
        WEBGPU_PROVIDER,
        CPU_PROVIDER,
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


_NON_NVIDIA_PROFILES: frozenset[str] = frozenset(
    {"cpu", "apple-mps", "intel-openvino", "amd-rocm", "windows-directml"}
)

_DEVICE_STATE_LOCK = threading.RLock()
_VERIFIED_GPU_CAPABILITIES: VerifiedGpuCapabilities | None = None
_VERIFIED_GPU_GENERATION: int = 0
_DEVICE_INFO_CACHE: tuple[int, DeviceInfo] | None = None


def get_verified_gpu_capabilities() -> VerifiedGpuCapabilities | None:
    with _DEVICE_STATE_LOCK:
        return _VERIFIED_GPU_CAPABILITIES


def _clear_device_info_cache() -> None:
    global _DEVICE_INFO_CACHE, _VERIFIED_GPU_GENERATION
    with _DEVICE_STATE_LOCK:
        _DEVICE_INFO_CACHE = None
        _VERIFIED_GPU_GENERATION += 1


def set_verified_gpu_capabilities(
    capabilities: VerifiedGpuCapabilities | None,
) -> None:
    global _VERIFIED_GPU_CAPABILITIES, _VERIFIED_GPU_GENERATION, _DEVICE_INFO_CACHE
    with _DEVICE_STATE_LOCK:
        _VERIFIED_GPU_CAPABILITIES = capabilities
        _VERIFIED_GPU_GENERATION += 1
        _DEVICE_INFO_CACHE = None


def _facade() -> ModuleType:
    """The ``core.device`` facade module (falls back to this module when imported standalone)."""
    return sys.modules.get("core.device") or sys.modules[__name__]


def _torch_device_count(torch_module: Any) -> int:
    if torch_module is None:
        return 0
    cuda = getattr(torch_module, "cuda", None)
    getter = getattr(cuda, "device_count", None)
    if not callable(getter):
        LOGGER.warning("device.torch_device_count_unavailable")
        return 0
    try:
        count = int(getter())
    except Exception as exc:
        LOGGER.warning("device.torch_device_count_failed: %s", type(exc).__name__)
        return 0
    return max(count, 0)


def _resolve_cuda_device_indices(torch_module: Any) -> tuple[int, ...]:
    """Torch already reports process-local ordinals after visibility filtering."""
    return tuple(range(_torch_device_count(torch_module)))


def _torch_candidate_from_properties(
    *,
    backend: str,
    ordinal: int,
    props: Any,
    is_hip: bool,
    hip_version: Any,
) -> TorchRuntimeInfo:
    device_identity: str | None = None
    for attr in ("uuid", "pci_bus_id"):
        raw_identity = getattr(props, attr, None)
        if raw_identity is None:
            continue
        text = str(raw_identity).strip()
        if text:
            device_identity = text
            break
    if is_hip and device_identity is None and hip_version is not None and str(hip_version).strip():
        device_identity = f"hip:{ordinal}:{str(hip_version).strip()}"
    return TorchRuntimeInfo(
        backend=backend,
        device_name=str(getattr(props, "name", "CUDA GPU")),
        vram_gb=_read_total_memory_gb(getattr(props, "total_memory", 0.0)),
        has_gpu=True,
        ordinal=ordinal,
        device_identity=device_identity,
    )


def _enumerate_torch_candidates(
    torch_module: Any, *, is_hip: bool
) -> TorchCandidateSelection:
    """Single enumeration: every readable property becomes a full candidate."""
    if not is_hip and getattr(_torch_version_module(torch_module), "cuda", None):
        driver_version = _facade()._probe_nvml_driver_version()
        supported, required = is_nvidia_driver_supported_for_torch(torch_module, driver_version)
        if not supported:
            return TorchCandidateSelection(
                winner=None,
                driver_unsupported=True,
                diagnostic_reason_code="nvidia_driver_too_old",
                diagnostic_driver_required=required,
            )
    if not torch_module.cuda.is_available():
        return TorchCandidateSelection(winner=None)
    ordinals = _resolve_cuda_device_indices(torch_module)
    if not ordinals:
        return TorchCandidateSelection(winner=None)
    backend = "rocm" if is_hip else "cuda"
    hip_version = getattr(_torch_version_module(torch_module), "hip", None)
    candidates: list[TorchRuntimeInfo] = []
    properties_failed = 0
    unsupported_capability: str | None = None
    for ordinal in ordinals:
        try:
            props = torch_module.cuda.get_device_properties(ordinal)
        except Exception as exc:
            properties_failed += 1
            LOGGER.warning(
                "device.torch_properties_failed",
                extra={"ordinal": ordinal, "error": type(exc).__name__},
            )
            continue
        if not is_hip:
            supported, capability = _facade().is_torch_cuda_arch_supported(torch_module, ordinal)
            if not supported:
                unsupported_capability = capability or unsupported_capability
                continue
        candidates.append(
            _torch_candidate_from_properties(
                backend=backend,
                ordinal=ordinal,
                props=props,
                is_hip=is_hip,
                hip_version=hip_version,
            )
        )
    if candidates:
        candidates.sort(
            key=lambda c: (-(c.vram_gb if c.vram_gb is not None else -1.0), c.ordinal if c.ordinal is not None else 0)
        )
        return TorchCandidateSelection(winner=candidates[0])
    reason = "no_eligible_device"
    if properties_failed == len(ordinals):
        reason = "cuda_properties_unreadable"
    elif unsupported_capability is not None:
        reason = "cuda_arch_unsupported"
    return TorchCandidateSelection(
        winner=None,
        properties_unreadable=reason == "cuda_properties_unreadable",
        architecture_unsupported_capability=unsupported_capability,
        diagnostic_reason_code=reason,
        diagnostic_capability=unsupported_capability,
    )


def _select_torch_ordinal(torch_module: Any, *, is_hip: bool) -> int | None:
    winner = _enumerate_torch_candidates(torch_module, is_hip=is_hip).winner
    return winner.ordinal if winner is not None else None


def _torch_version_module(torch_module: Any) -> Any:
    """Return the version namespace without leaking Pyright's module attribute guess."""
    return getattr(torch_module, "version", None)


def _select_torch_cuda_ordinal(torch_module: Any) -> int | None:
    return _select_torch_ordinal(torch_module, is_hip=False)


def _cuda_device_identity(torch_module: Any, ordinal: int | None) -> str | None:
    if ordinal is None:
        return None
    getter = getattr(getattr(torch_module, "cuda", None), "get_device_properties", None)
    if not callable(getter):
        return None
    try:
        props = getter(ordinal)
    except Exception as exc:
        LOGGER.debug("device.cuda_identity_failed: %s", type(exc).__name__)
        return None
    for attr in ("uuid", "pci_bus_id"):
        value = getattr(props, attr, None)
        if value is not None:
            text = str(value).strip()
            if text:
                return text
    return None


def _detect_torch_device() -> TorchCandidateSelection:
    profile = _resolve_forced_profile()
    cpu = TorchCandidateSelection(winner=None)
    if profile in {"cpu", "intel-openvino", "windows-directml"}:
        return cpu
    if profile == "apple-mps" and platform.system() != "Darwin":
        return cpu
    if profile == "amd-rocm" and platform.system() != "Linux":
        return cpu

    try:
        if profile == "amd-rocm" and "torch" not in sys.modules:
            # CUDA wheels load NVIDIA dependencies before torch.version is available.
            spec = find_spec("torch")
            if spec is None or not spec.origin:
                return cpu
            if (Path(spec.origin).parent / "lib/libtorch_cuda.so").is_file():
                return cpu
        import torch
    except Exception:
        LOGGER.debug("Torch unavailable", exc_info=True)
        return cpu

    try:
        is_hip = bool(getattr(_torch_version_module(torch), "hip", None))
        matches_backend = profile == "amd-rocm" if is_hip else profile.startswith("nvidia-")
        if profile == "auto" or matches_backend:
            selection = _enumerate_torch_candidates(torch, is_hip=is_hip)
            if selection.winner is not None or selection.diagnostic_reason_code is not None:
                return selection
        if profile in {"auto", "apple-mps"}:
            mps_backend = getattr(getattr(torch, "backends", None), "mps", None)
            if mps_backend and mps_backend.is_available():
                return TorchCandidateSelection(
                    winner=TorchRuntimeInfo(
                        backend="mps",
                        device_name="Apple Silicon GPU",
                        vram_gb=None,
                        has_gpu=True,
                    )
                )
    except Exception:
        LOGGER.debug("Torch device probe failed", exc_info=True)
    return cpu


def _parse_compute_capability_token(token: str) -> tuple[int, int] | None:
    if "." in token:
        parts = token.split(".")
        if len(parts) != 2 or not all(part.isdigit() for part in parts):
            return None
        return int(parts[0]), int(parts[1])
    if len(token) < 2 or not token.isdigit():
        return None
    numeric = int(token)
    return numeric // 10, numeric % 10


def is_torch_cuda_arch_supported(
    torch_module: Any, ordinal: int | None = None
) -> tuple[bool, str | None]:
    try:
        major, minor = torch_module.cuda.get_device_capability(ordinal or 0)
    except Exception:
        return True, None

    capability = f"{major}.{minor}"
    get_arch_list = getattr(torch_module.cuda, "get_arch_list", None)
    if not callable(get_arch_list):
        return True, capability
    try:
        arch_list_raw = get_arch_list()
    except Exception:
        return True, capability
    if not isinstance(arch_list_raw, (list, tuple)) or not arch_list_raw:
        return True, capability
    arch_list = tuple(str(arch) for arch in arch_list_raw)

    target_sm = f"sm_{major}{minor}"
    for arch in arch_list:
        normalized = arch.strip().lower()
        if normalized in (target_sm, f"{target_sm}a"):
            return True, capability
        if normalized.startswith("compute_"):
            parsed = _parse_compute_capability_token(normalized.removeprefix("compute_"))
            if parsed is not None and parsed <= (int(major), int(minor)):
                return True, capability
    return False, capability


def is_torch_cuda_arch_supported_at(
    torch_module: Any, ordinal: int | None = None
) -> tuple[bool, str | None]:
    return _facade().is_torch_cuda_arch_supported(torch_module, ordinal)


def is_nvidia_driver_supported_for_torch(
    torch_module: Any, driver_version: tuple[int, int] | None
) -> tuple[bool, int | None]:
    if driver_version is None:
        return True, None
    raw_version = str(getattr(getattr(torch_module, "version", None), "cuda", "") or "")
    parts = raw_version.split(".")
    if not parts or not parts[0].isdigit():
        return True, None
    major = int(parts[0])
    if major >= 13:
        required = 580
    elif major == 12 and len(parts) > 1 and parts[1].isdigit() and int(parts[1]) >= 8:
        required = 570
    else:
        return True, None
    return driver_version[0] >= required, required


def _coerce_torch_runtime_info(
    value: TorchRuntimeInfo | TorchCandidateSelection | tuple[bool, str, float | None],
) -> TorchRuntimeInfo:
    if isinstance(value, TorchCandidateSelection):
        if value.winner is not None:
            return value.winner
        return TorchRuntimeInfo(backend="cpu", device_name="CPU", vram_gb=None, has_gpu=False)
    if isinstance(value, TorchRuntimeInfo):
        return value
    has_gpu, device_name, vram_gb = value
    backend = "cuda" if has_gpu else "cpu"
    return TorchRuntimeInfo(
        backend=backend,
        device_name=device_name,
        vram_gb=vram_gb,
        has_gpu=has_gpu,
        ordinal=0 if has_gpu else None,
    )


def _get_onnx_available_providers() -> tuple[str, ...]:
    ort = _facade().ort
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


@lru_cache(maxsize=1)
def _detect_onnx_providers() -> tuple[tuple[str, ...], bool]:
    facade = _facade()
    facade._preload_onnx_runtime_gpu_dlls()
    providers = _get_onnx_available_providers()

    has_cuda_provider = "CUDAExecutionProvider" in providers
    if not has_cuda_provider or _resolve_forced_profile() in _NON_NVIDIA_PROFILES:
        return providers, False

    if facade.os.name == "nt":
        provider_dll = (
            facade.Path(facade.ort.__file__).resolve().parent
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
            facade.ctypes.WinDLL(str(provider_dll))
        except OSError:
            # Some Windows setups expose CUDAExecutionProvider correctly via
            # onnxruntime even though loading the provider DLL directly with
            # ctypes fails due to transitive dependency resolution rules.
            # Trust ORT's provider list and let actual session creation fail
            # later if the runtime is truly unusable.
            LOGGER.debug("Direct CUDA provider DLL check failed", exc_info=True)
            return providers, True

    return providers, True


def _resolve_forced_profile() -> str:
    getenv = _facade().os.getenv
    raw_profile = (getenv("MINI_BACKEND_ACCELERATION_PROFILE") or "").strip().lower()
    if raw_profile in VALID_ACCELERATION_PROFILES:
        return raw_profile

    legacy_device = (getenv("MINI_BACKEND_FORCE_DEVICE") or "").strip().lower()
    if legacy_device == "cpu":
        return "cpu"
    if legacy_device in {"gpu", "cuda"}:
        return "nvidia-cuda"
    return "auto"


def _torch_backend_matches_profile(
    torch_info: TorchRuntimeInfo, profile: AccelerationProfile
) -> bool:
    if not torch_info.has_gpu:
        return False
    if profile in {"nvidia-cuda", "nvidia-tensorrt", "nvidia-cuda-legacy"}:
        return torch_info.backend == "cuda"
    if profile == "amd-rocm":
        return torch_info.backend == "rocm"
    if profile == "apple-mps":
        return torch_info.backend == "mps"
    return False


def _resolve_auto_profile(
    *,
    system_name: str,
    providers: tuple[str, ...],
    has_cuda_provider: bool,
    torch_info: TorchRuntimeInfo,
) -> AccelerationProfile:
    if OPENVINO_PROVIDER in providers:
        if _is_openvino_gpu_target(resolve_openvino_device_type()):
            return "intel-openvino"
    if torch_info.backend == "mps" or "CoreMLExecutionProvider" in providers:
        return "apple-mps"
    if torch_info.backend == "rocm" or "ROCMExecutionProvider" in providers:
        return "amd-rocm"
    if has_cuda_provider or torch_info.backend == "cuda":
        return "nvidia-cuda"
    if system_name == "Darwin" and platform.machine().lower().startswith("arm"):
        return "apple-mps"
    if any(is_webgpu_provider(p) for p in providers) or DIRECTML_PROVIDER in providers:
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
        if is_webgpu_provider(selected_provider) and profile == "windows-directml":
            fallback_reason = "onnx_directml_fallback_to_webgpu"
        elif selected_provider == "CPUExecutionProvider" and profile != "cpu":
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


def _build_device_info(
    *,
    verified: VerifiedGpuCapabilities | None,
    generation: int,
) -> DeviceInfo:
    facade = _facade()
    system_name = platform.system()
    providers, has_cuda_provider = facade._detect_onnx_providers()
    forced_profile = _resolve_forced_profile()
    raw_torch_info = (
        TorchRuntimeInfo(backend="cpu", device_name="CPU", vram_gb=None, has_gpu=False)
        if forced_profile == "cpu"
        else facade._detect_torch_device()
    )
    torch_info = _coerce_torch_runtime_info(raw_torch_info)
    selection_reason_code: str | None = None
    selection_driver_required: int | None = None
    selection_compute_capability: str | None = None
    if isinstance(raw_torch_info, TorchCandidateSelection):
        selection_reason_code = raw_torch_info.diagnostic_reason_code
        selection_driver_required = raw_torch_info.diagnostic_driver_required
        selection_compute_capability = raw_torch_info.diagnostic_capability
    requested_profile = _resolve_requested_profile(
        system_name=system_name,
        providers=providers,
        has_cuda_provider=has_cuda_provider,
        torch_info=torch_info,
    )
    system_ram_gb = facade._detect_system_ram_gb()

    if requested_profile == "cpu":
        fallback_reason = sanitize_fallback_reason(os.getenv("KOMA_RUNTIME_FALLBACK_REASON"))
        return DeviceInfo(
            name="CPU (forced)" if forced_profile == "cpu" else "CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=providers,
            vram_gb=None,
            acceleration_profile="cpu",
            fallback_reason=fallback_reason,
            system_ram_gb=system_ram_gb,
            selection_reason_code=selection_reason_code,
            selection_driver_required=selection_driver_required,
            selection_compute_capability=selection_compute_capability,
            torch_gpu_available=False,
            onnx_gpu_available=False,
        )

    selected_provider, fallback_reason = _resolve_provider_for_profile(
        requested_profile, providers
    )

    backend_matches_profile = _torch_backend_matches_profile(torch_info, requested_profile)
    torch_name = torch_info.device_name if backend_matches_profile else None
    profile_name_map = {
        "nvidia-tensorrt": torch_name if torch_name else "NVIDIA TensorRT",
        "nvidia-cuda": torch_name if torch_name else "NVIDIA CUDA",
        "nvidia-cuda-legacy": torch_name if torch_name else "NVIDIA Legacy (CUDA)",
        "amd-rocm": torch_name if torch_name else "AMD ROCm",
        "apple-mps": torch_name if torch_name else "Apple Silicon GPU",
        "intel-openvino": torch_name if torch_name else "Intel OpenVINO",
        "windows-directml": (
            torch_name
            if torch_name
            else (
                "Windows GPU (WebGPU)"
                if is_webgpu_provider(selected_provider)
                else "Windows GPU (DirectML)"
            )
        ),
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
    openvino_target: str | None = None
    if requested_profile == "intel-openvino":
        if OPENVINO_PROVIDER not in providers:
            profile_has_gpu = False
        else:
            openvino_target = resolve_openvino_device_type()
            if not _is_openvino_gpu_target(openvino_target):
                profile_has_gpu = False
                selected_provider = CPU_PROVIDER
                fallback_reason = (
                    "openvino_gpu_unavailable"
                    if openvino_target == _OPENVINO_CPU_DEVICE
                    else "openvino_runtime_unavailable"
                )
                profile_name_map["intel-openvino"] = "CPU"
    if requested_profile == "windows-directml" and not (
        any(is_webgpu_provider(p) for p in providers)
        or DIRECTML_PROVIDER in providers
    ):
        profile_has_gpu = False

    resolved_vram_gb = torch_info.vram_gb if backend_matches_profile else None
    adapter_ordinal = (
        torch_info.ordinal
        if backend_matches_profile and requested_profile != "windows-directml"
        else None
    )
    adapter_identity = (
        torch_info.device_identity
        if backend_matches_profile and requested_profile != "windows-directml"
        else None
    )
    if (
        requested_profile == "intel-openvino"
        and profile_has_gpu
        and _is_openvino_gpu_target(openvino_target)
    ):
        adapter_identity = f"openvino:{openvino_target}"
    dxgi_index: int | None = None
    dxgi_luid: str | None = None
    best_dxgi: DxgiAdapterInfo | None = None
    dxgi_providers = False
    if (
        requested_profile == "windows-directml"
        and profile_has_gpu
        and selected_provider == DIRECTML_PROVIDER
    ):
        dxgi_providers = True
        best_dxgi = max(
            facade._probe_dxgi_adapters(),
            key=lambda adapter: (
                adapter.dedicated_bytes > 0,
                adapter.dedicated_bytes,
                -adapter.index,
            ),
            default=None,
        )
        if best_dxgi is not None:
            if best_dxgi.name:
                profile_name_map[requested_profile] = best_dxgi.name
            adapter_identity = best_dxgi.luid or None
            dxgi_index = best_dxgi.index
            dxgi_luid = best_dxgi.luid or None
    if profile_has_gpu and resolved_vram_gb is None and requested_profile != "apple-mps":
        if dxgi_providers:
            resolved_vram_gb = (
                _read_total_memory_gb(best_dxgi.dedicated_bytes)
                if best_dxgi is not None
                else None
            )
        elif backend_matches_profile and requested_profile.startswith("nvidia-"):
            resolved_vram_gb = facade._probe_fallback_vram_gb(torch_info)

    torch_gpu_available = backend_matches_profile
    onnx_gpu_available = profile_has_gpu and selected_provider != CPU_PROVIDER
    resolved_name = profile_name_map.get(requested_profile, torch_info.device_name)
    if verified is not None:
        if verified.profile != requested_profile:
            LOGGER.warning(
                "device.verified_profile_diverged",
                extra={
                    "verified_profile": verified.profile,
                    "requested_profile": requested_profile,
                    "generation": generation,
                },
            )
            return DeviceInfo(
                name="CPU",
                has_gpu=False,
                onnx_provider=CPU_PROVIDER,
                available_onnx_providers=providers,
                vram_gb=None,
                acceleration_profile="cpu",
                fallback_reason="gpu_probe_reverification_required",
                system_ram_gb=system_ram_gb,
                selection_reason_code=selection_reason_code,
                selection_driver_required=selection_driver_required,
                selection_compute_capability=selection_compute_capability,
                torch_gpu_available=False,
                onnx_gpu_available=False,
            )

        torch_gpu_available = bool(verified.torch_ok)
        available_provider_set = set(providers)
        if verified.onnx_ok and verified.onnx_provider and verified.onnx_provider != CPU_PROVIDER:
            verified_provider_usable = verified.onnx_provider in available_provider_set
            if verified_provider_usable and verified.onnx_provider == OPENVINO_PROVIDER:
                local_ov_targets = facade.probe_openvino_targets()
                verified_ov_target = (
                    verified.device_identity.removeprefix("openvino:")
                    if isinstance(verified.device_identity, str)
                    and verified.device_identity.startswith("openvino:")
                    else None
                )
                verified_provider_usable = bool(
                    local_ov_targets is not None
                    and verified_ov_target is not None
                    and _is_openvino_gpu_target(verified_ov_target)
                    and verified_ov_target in local_ov_targets
                )
            if verified_provider_usable:
                selected_provider = verified.onnx_provider
                onnx_gpu_available = True
                if (
                    requested_profile == "nvidia-tensorrt"
                    and selected_provider == "CUDAExecutionProvider"
                    and fallback_reason is None
                ):
                    fallback_reason = "onnx_tensorrt_provider_unavailable"
                elif (
                    requested_profile == "windows-directml"
                    and is_webgpu_provider(selected_provider)
                    and fallback_reason is None
                ):
                    fallback_reason = "onnx_directml_fallback_to_webgpu"
            else:
                LOGGER.warning(
                    "device.verified_onnx_provider_diverged",
                    extra={
                        "verified_provider": verified.onnx_provider,
                        "available_providers": providers,
                        "requested_profile": requested_profile,
                        "generation": generation,
                    },
                )
                selected_provider = CPU_PROVIDER
                onnx_gpu_available = False
                fallback_reason = "gpu_probe_reverification_required"
        else:
            selected_provider = CPU_PROVIDER
            onnx_gpu_available = False
            if fallback_reason is None:
                fallback_reason = verified.reason_code or (
                    "gpu_probe_onnx_unverified_to_cpu"
                    if verified.onnx_status == "unverified"
                    else "gpu_probe_onnx_failed_to_cpu"
                )
        profile_has_gpu = bool(onnx_gpu_available or torch_gpu_available)
        if not profile_has_gpu:
            return DeviceInfo(
                name="CPU",
                has_gpu=False,
                onnx_provider=CPU_PROVIDER,
                available_onnx_providers=providers,
                vram_gb=None,
                acceleration_profile="cpu",
                fallback_reason=fallback_reason or "gpu_probe_reverification_required",
                system_ram_gb=system_ram_gb,
                selection_reason_code=selection_reason_code,
                selection_driver_required=selection_driver_required,
                selection_compute_capability=selection_compute_capability,
                torch_gpu_available=False,
                onnx_gpu_available=False,
            )
        generic_profile_names = {
            "nvidia-tensorrt": "NVIDIA TensorRT",
            "nvidia-cuda": "NVIDIA CUDA",
            "nvidia-cuda-legacy": "NVIDIA Legacy (CUDA)",
            "amd-rocm": "AMD ROCm",
            "apple-mps": "Apple Silicon GPU",
            "intel-openvino": "Intel OpenVINO",
            "windows-directml": (
                "Windows GPU (WebGPU)"
                if is_webgpu_provider(selected_provider)
                else "Windows GPU (DirectML)"
            ),
        }
        generic_name = generic_profile_names.get(requested_profile, "GPU")
        if requested_profile == "windows-directml" and is_webgpu_provider(selected_provider):
            resolved_name = verified.device_name or "Windows GPU (WebGPU)"
            resolved_vram_gb = None
            adapter_ordinal = None
            dxgi_index = None
            dxgi_luid = None
            adapter_identity = None
        elif requested_profile == "windows-directml":
            has_positive_dxgi_match = (
                (verified.luid is not None and dxgi_luid == verified.luid)
                or (
                    verified.device_identity is not None
                    and adapter_identity == verified.device_identity
                )
                or (
                    verified.dxgi_index is not None
                    and dxgi_index == verified.dxgi_index
                )
            )
            local_matches = (
                dxgi_providers
                and has_positive_dxgi_match
                and (verified.dxgi_index is None or dxgi_index == verified.dxgi_index)
                and (verified.device_identity is None or adapter_identity == verified.device_identity)
                and (verified.luid is None or dxgi_luid == verified.luid)
            )
            adapter_ordinal = None
            dxgi_index = verified.dxgi_index
            adapter_identity = verified.device_identity
            dxgi_luid = (
                verified.luid
                if verified.luid is not None
                else (
                    dxgi_luid
                    if local_matches
                    and verified.device_identity is not None
                    and dxgi_luid == verified.device_identity
                    else None
                )
            )
            resolved_name = (
                verified.device_name
                or (resolved_name if local_matches else generic_name)
            )
            resolved_vram_gb = (
                verified.vram_gb
                if verified.vram_gb is not None
                else (resolved_vram_gb if local_matches else None)
            )
        elif requested_profile in {
            "nvidia-tensorrt",
            "nvidia-cuda",
            "nvidia-cuda-legacy",
            "amd-rocm",
        }:
            has_positive_torch_match = (
                (
                    verified.device_identity is not None
                    and adapter_identity == verified.device_identity
                )
                or (
                    verified.ordinal is not None
                    and adapter_ordinal == verified.ordinal
                )
            )
            local_matches = (
                backend_matches_profile
                and has_positive_torch_match
                and (verified.ordinal is None or adapter_ordinal == verified.ordinal)
                and (
                    verified.device_identity is None
                    or adapter_identity == verified.device_identity
                )
            )
            adapter_ordinal = verified.ordinal
            adapter_identity = verified.device_identity
            dxgi_index = None
            dxgi_luid = None
            resolved_name = (
                verified.device_name
                or (resolved_name if local_matches else generic_name)
            )
            resolved_vram_gb = (
                verified.vram_gb
                if verified.vram_gb is not None
                else (resolved_vram_gb if local_matches else None)
            )
        else:
            adapter_ordinal = None
            dxgi_index = None
            dxgi_luid = None
            adapter_identity = verified.device_identity
            resolved_name = verified.device_name or generic_name
            resolved_vram_gb = None

    fallback_reason = sanitize_fallback_reason(fallback_reason)
    effective_active_profile: str | None = None
    if not profile_has_gpu:
        effective_active_profile = "cpu"
    elif requested_profile == "nvidia-tensorrt" and selected_provider == "CUDAExecutionProvider":
        effective_active_profile = "nvidia-cuda"

    return DeviceInfo(
        name=resolved_name,
        has_gpu=profile_has_gpu,
        onnx_provider=selected_provider,
        available_onnx_providers=providers,
        vram_gb=resolved_vram_gb,
        ordinal=adapter_ordinal,
        device_identity=adapter_identity,
        dxgi_index=dxgi_index,
        luid=dxgi_luid,
        acceleration_profile=requested_profile,
        fallback_reason=fallback_reason,
        system_ram_gb=system_ram_gb,
        selection_reason_code=selection_reason_code,
        selection_driver_required=selection_driver_required,
        selection_compute_capability=selection_compute_capability,
        torch_gpu_available=torch_gpu_available,
        onnx_gpu_available=onnx_gpu_available,
        active_profile=effective_active_profile,
    )


def get_device_info() -> DeviceInfo:
    global _DEVICE_INFO_CACHE
    while True:
        with _DEVICE_STATE_LOCK:
            generation = _VERIFIED_GPU_GENERATION
            cached = _DEVICE_INFO_CACHE
            if cached is not None and cached[0] == generation:
                return cached[1]
            verified = _VERIFIED_GPU_CAPABILITIES

        info = _build_device_info(verified=verified, generation=generation)

        with _DEVICE_STATE_LOCK:
            if generation != _VERIFIED_GPU_GENERATION:
                continue
            if _DEVICE_INFO_CACHE is None:
                _DEVICE_INFO_CACHE = (generation, info)
            return _DEVICE_INFO_CACHE[1]


setattr(get_device_info, "cache_clear", _clear_device_info_cache)


_CUDA_LEGACY_PROVIDER_OPTIONS: dict[str, str] = {
    "cudnn_conv_algo_search": "HEURISTIC",
    "cudnn_conv_use_max_workspace": "0",
    "arena_extend_strategy": "kSameAsRequested",
}

_LOW_VRAM_CUDA_PROVIDER_OPTIONS: dict[str, str] = {
    "arena_extend_strategy": "kSameAsRequested",
}


def _provider_options_for_cuda(
    device_info: DeviceInfo, base_options: dict[str, str] | None = None
) -> dict[str, str] | None:
    options = dict(base_options or {})
    profile = getattr(device_info, "acceleration_profile", "")
    ordinal = getattr(device_info, "ordinal", None)
    if isinstance(profile, str) and profile.startswith("nvidia-") and ordinal is not None:
        options["device_id"] = str(ordinal)
    return options or None


def get_onnx_execution_providers(
    device_info: DeviceInfo,
) -> list[str | tuple[str, dict[str, str]]]:
    facade = _facade()
    available_set = set(device_info.available_onnx_providers)
    is_legacy = device_info.acceleration_profile == "nvidia-cuda-legacy"
    ordered: list[str | tuple[str, dict[str, str]]] = []
    seen: set[str] = set()
    provider_order = PROFILE_PROVIDER_ORDER.get(
        device_info.acceleration_profile, ("CPUExecutionProvider",)
    )
    if (
        device_info.onnx_provider != "CPUExecutionProvider"
        and device_info.onnx_provider in provider_order
    ):
        provider_order = provider_order[provider_order.index(device_info.onnx_provider) :]
    onnx_allowed = getattr(device_info, "onnx_gpu_available", None) is not False
    if (
        device_info.onnx_provider != "CPUExecutionProvider"
        and device_info.onnx_provider not in available_set
    ):
        onnx_allowed = False
    for provider in provider_order:
        if provider == "CPUExecutionProvider":
            if "CPUExecutionProvider" in available_set and provider not in seen:
                ordered.append(provider)
                seen.add(provider)
            continue
        if device_info.onnx_provider == "CPUExecutionProvider" or not onnx_allowed:
            continue
        if provider in available_set and provider not in seen:
            backend_matches = device_info.has_gpu
            if backend_matches and provider in {
                "CUDAExecutionProvider",
                "TensorrtExecutionProvider",
            } and device_info.acceleration_profile.startswith("nvidia-"):
                if is_legacy and provider == "CUDAExecutionProvider":
                    base_options = _CUDA_LEGACY_PROVIDER_OPTIONS
                elif provider == "CUDAExecutionProvider" and (
                    facade.is_low_vram_gpu(device_info)
                    or should_use_exact_cuda_arena(device_info)
                ):
                    base_options = _LOW_VRAM_CUDA_PROVIDER_OPTIONS
                else:
                    base_options = None
                options = _provider_options_for_cuda(device_info, base_options)
                ordered.append(provider if options is None else (provider, options))
            elif (
                device_info.has_gpu
                and provider == "ROCMExecutionProvider"
                and device_info.acceleration_profile == "amd-rocm"
                and device_info.ordinal is not None
            ):
                ordered.append((provider, {"device_id": str(device_info.ordinal)}))
            elif provider == "DmlExecutionProvider":
                adapter_index = getattr(device_info, "dxgi_index", None) if device_info.acceleration_profile == "windows-directml" else None
                if adapter_index is None:
                    ordered.append(provider)
                else:
                    ordered.append((provider, {"device_id": str(adapter_index)}))
            elif provider == OPENVINO_PROVIDER:
                if not device_info.has_gpu:
                    continue
                openvino_device = _openvino_target_from_device_info(device_info)
                if openvino_device is None:
                    continue
                ordered.append((provider, {"device_type": openvino_device}))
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
    facade = _facade()
    info = facade.get_device_info()
    if not info.has_gpu:
        return "cpu"
    device_key = getattr(info, "device_identity", None) or info.name
    ordinal_value = getattr(info, "ordinal", None)
    dxgi_value = getattr(info, "dxgi_index", None)
    ordinal = "none" if ordinal_value is None else str(ordinal_value)
    dxgi = "none" if dxgi_value is None else str(dxgi_value)
    resolved_vram = "none" if info.vram_gb is None else str(info.vram_gb)
    return "|".join(
        (info.acceleration_profile, device_key, ordinal, dxgi, resolved_vram)
    )


def _resolve_active_profile(device_info: DeviceInfo) -> str:
    explicit = getattr(device_info, "active_profile", None)
    if isinstance(explicit, str):
        normalized = explicit.strip().lower()
        if normalized in VALID_ACCELERATION_PROFILES:
            return normalized
    requested = (getattr(device_info, "acceleration_profile", None) or "cpu").strip().lower()
    if not device_info.has_gpu:
        return "cpu"
    if requested == "nvidia-tensorrt" and device_info.onnx_provider == "CUDAExecutionProvider":
        return "nvidia-cuda"
    return requested


def build_device_payload(
    device_info: DeviceInfo,
) -> dict[str, str | bool | float | None | list[str]]:
    available_providers = list(device_info.available_onnx_providers)
    fallback_reason = sanitize_fallback_reason(device_info.fallback_reason)
    payload: dict[str, str | bool | float | None | list[str]] = {
        "name": device_info.name,
        "has_gpu": device_info.has_gpu,
        "provider": device_info.onnx_provider,
        "available_providers": available_providers,
        "vram_gb": device_info.vram_gb,
        "profile": device_info.acceleration_profile,
        "fallback_reason": fallback_reason,
        "supported_model_families": list(device_info.supported_model_families),
        "nvidia_cuda_available": "CUDAExecutionProvider" in available_providers,
        "nvidia_tensorrt_available": "TensorrtExecutionProvider" in available_providers,
        "intel_openvino_available": "OpenVINOExecutionProvider" in available_providers,
        "amd_rocm_available": "ROCMExecutionProvider" in available_providers,
        "windows_directml_available": DIRECTML_PROVIDER in available_providers,
        "webgpu_available": any(is_webgpu_provider(p) for p in available_providers),
    }
    active_profile = _resolve_active_profile(device_info)
    if active_profile != device_info.acceleration_profile:
        payload["active_profile"] = active_profile
    torch_gpu_available = getattr(device_info, "torch_gpu_available", None)
    if torch_gpu_available is not None:
        payload["torch_gpu_available"] = bool(torch_gpu_available)
    onnx_gpu_available = getattr(device_info, "onnx_gpu_available", None)
    if onnx_gpu_available is not None:
        payload["onnx_gpu_available"] = bool(onnx_gpu_available)
    system_ram_gb = getattr(device_info, "system_ram_gb", None)
    if system_ram_gb is not None:
        payload["system_ram_gb"] = system_ram_gb
    ram_bandwidth_gbs = getattr(device_info, "ram_bandwidth_gbs", None)
    if ram_bandwidth_gbs is not None:
        payload["ram_bandwidth_gbs"] = ram_bandwidth_gbs
    return payload


def torch_device_ordinal(device: str) -> int | None:
    """Return the CUDA/HIP ordinal for ``device``, or ``None`` for CPU/MPS."""
    normalized = device.strip().lower()
    if normalized == "cuda":
        return 0
    if normalized.startswith("cuda:"):
        suffix = normalized.split(":", 1)[1]
        if suffix.isdigit():
            return int(suffix)
    return None


def torch_device_cache_key(device_info: DeviceInfo, target: str) -> str:
    """Torch uses the same cuda:N spelling for HIP and CUDA devices."""
    if device_info.acceleration_profile == "amd-rocm" and torch_device_ordinal(target) is not None:
        return f"rocm:{target}"
    return target


def resolve_torch_device(
    device_info: DeviceInfo | None = None,
    *,
    prefer_cpu: bool = False,
    allow_cuda: bool = True,
    allow_hip: bool = True,
    allow_mps: bool = True,
    torch_module: Any = None,
) -> str:
    """Resolve the effective Torch device string for a model/stage.

    Respects stage-level CPU opt-out/retry, validated capability flags on
    ``DeviceInfo``, per-model backend support (CUDA/HIP/MPS), and the selected
    ordinal (returning ``cuda:<ordinal>`` so worker threads stay pinned to the
    same device). Never falls back to GPU via ``is_available()`` when CPU is
    requested or the active profile has no Torch GPU (e.g. DirectML/OpenVINO).
    """
    if prefer_cpu:
        return "cpu"

    info = device_info if device_info is not None else _facade().get_device_info()
    if not info.has_gpu or info.torch_gpu_available is False:
        return "cpu"

    profile = info.acceleration_profile
    if profile in {"cpu", "windows-directml", "intel-openvino"}:
        return "cpu"

    if profile == "apple-mps":
        if not allow_mps:
            return "cpu"
        if torch_module is not None:
            mps_backend = getattr(getattr(torch_module, "backends", None), "mps", None)
            is_avail = getattr(mps_backend, "is_available", None)
            if not callable(is_avail) or not is_avail():
                return "cpu"
        return "mps"

    if profile == "amd-rocm":
        if not allow_hip:
            return "cpu"
        if torch_module is not None:
            version = _torch_version_module(torch_module)
            if version is not None and not getattr(version, "hip", None) and getattr(version, "cuda", None):
                return "cpu"
            cuda = getattr(torch_module, "cuda", None)
            is_avail = getattr(cuda, "is_available", None)
            if not callable(is_avail) or not is_avail():
                return "cpu"
            if info.ordinal is not None:
                count_getter = getattr(cuda, "device_count", None)
                if callable(count_getter):
                    try:
                        if int(count_getter()) <= info.ordinal:
                            return "cpu"
                    except Exception:  # noqa: BLE001
                        return "cpu"
        return f"cuda:{info.ordinal}" if info.ordinal is not None else "cuda"

    if profile in {"nvidia-cuda", "nvidia-tensorrt", "nvidia-cuda-legacy"}:
        if not allow_cuda:
            return "cpu"
        if torch_module is not None:
            version = _torch_version_module(torch_module)
            if version is not None and getattr(version, "hip", None):
                return "cpu"
            cuda = getattr(torch_module, "cuda", None)
            is_avail = getattr(cuda, "is_available", None)
            if not callable(is_avail) or not is_avail():
                return "cpu"
            if info.ordinal is not None:
                count_getter = getattr(cuda, "device_count", None)
                if callable(count_getter):
                    try:
                        if int(count_getter()) <= info.ordinal:
                            return "cpu"
                    except Exception:  # noqa: BLE001
                        return "cpu"
        return f"cuda:{info.ordinal}" if info.ordinal is not None else "cuda"

    return "cpu"


def build_cpu_device_info(
    device_info: DeviceInfo | None = None,
    *,
    fallback_reason: str | None = None,
) -> DeviceInfo:
    current = device_info or _facade().get_device_info()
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
        torch_gpu_available=False,
        onnx_gpu_available=False,
    )
