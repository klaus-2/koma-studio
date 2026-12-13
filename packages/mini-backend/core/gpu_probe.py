from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
from typing import Any, Final

GPU_PROBE_TIMEOUT_SECONDS: Final = 25.0
EXIT_CUDA_ARCH_UNSUPPORTED: Final = 42
EXIT_NVIDIA_DRIVER_TOO_OLD: Final = 43
EXIT_CUDA_PROPERTIES_UNREADABLE: Final = 44
PROFILES_WITHOUT_GPU_PROBE: Final = frozenset({"cpu"})
_MINI_BACKEND_DIR: Final = Path(__file__).resolve().parents[1]
CUDA_PROFILES: Final = frozenset({"nvidia-cuda", "nvidia-cuda-legacy", "nvidia-tensorrt"})
TORCH_GPU_PROFILES: Final = frozenset(
    {"nvidia-cuda", "nvidia-cuda-legacy", "nvidia-tensorrt", "amd-rocm", "apple-mps"}
)
PROBE_PAYLOAD_SCHEMA: Final = "koma.gpu_probe.v1"
_DISABLE_CPU_EP_FALLBACK_KEY: Final = "session.disable_cpu_ep_fallback"
_MIN_ORT_DISABLE_CPU_FALLBACK_VERSION: Final = (1, 15)
_CONV_WEIGHT_SCALE: Final = 2.0
_VALID_ONNX_STATUSES: Final = frozenset({"verified", "failed", "unverified", "not_applicable"})
_VALID_TORCH_STATUSES: Final = frozenset({"verified", "failed", "not_applicable"})
_VALID_TORCH_BACKENDS: Final = frozenset({"cuda", "rocm", "mps"})
_WEBGPU_PROVIDER: Final = "WebGpuExecutionProvider"
_OPENVINO_GPU_TARGET_RE: Final = re.compile(r"^GPU(?:\.[0-9]+)?$")


@dataclass(frozen=True, slots=True)
class _ProfileCapabilityContract:
    allowed_onnx_providers: frozenset[str]
    allowed_torch_backends: frozenset[str]
    allow_ordinal: bool = False
    requires_ordinal_for_torch: bool = False
    allow_dxgi: bool = False
    allow_luid: bool = False
    allow_vram: bool = False
    requires_openvino_gpu_identity: bool = False


_PROFILE_CAPABILITY_MATRIX: Final[dict[str, _ProfileCapabilityContract]] = {
    "nvidia-tensorrt": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"TensorrtExecutionProvider", "CUDAExecutionProvider"}),
        allowed_torch_backends=frozenset({"cuda"}),
        allow_ordinal=True,
        requires_ordinal_for_torch=True,
        allow_vram=True,
    ),
    "nvidia-cuda": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"CUDAExecutionProvider"}),
        allowed_torch_backends=frozenset({"cuda"}),
        allow_ordinal=True,
        requires_ordinal_for_torch=True,
        allow_vram=True,
    ),
    "nvidia-cuda-legacy": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"CUDAExecutionProvider"}),
        allowed_torch_backends=frozenset({"cuda"}),
        allow_ordinal=True,
        requires_ordinal_for_torch=True,
        allow_vram=True,
    ),
    "amd-rocm": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"ROCMExecutionProvider"}),
        allowed_torch_backends=frozenset({"rocm"}),
        allow_ordinal=True,
        requires_ordinal_for_torch=True,
        allow_vram=True,
    ),
    "apple-mps": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"CoreMLExecutionProvider"}),
        allowed_torch_backends=frozenset({"mps"}),
    ),
    "intel-openvino": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"OpenVINOExecutionProvider"}),
        allowed_torch_backends=frozenset(),
        requires_openvino_gpu_identity=True,
    ),
    "windows-directml": _ProfileCapabilityContract(
        allowed_onnx_providers=frozenset({"DmlExecutionProvider", _WEBGPU_PROVIDER}),
        allowed_torch_backends=frozenset(),
        allow_dxgi=True,
        allow_luid=True,
        allow_vram=True,
    ),
}


@dataclass(frozen=True, slots=True)
class GpuProbeResult:
    ok: bool
    reason_code: str | None
    detail: str
    exit_code: int | None
    compute_capability: str | None
    profile: str | None = None
    ordinal: int | None = None
    dxgi_index: int | None = None
    device_identity: str | None = None
    device_name: str | None = None
    vram_gb: float | None = None
    luid: str | None = None
    onnx_ok: bool = False
    onnx_status: str = "not_applicable"
    onnx_provider: str | None = None
    torch_ok: bool = False
    torch_status: str = "not_applicable"
    torch_backend: str | None = None


def _encode_varint(value: int) -> bytes:
    encoded = bytearray()
    remaining = value
    while remaining >= 0x80:
        encoded.append((remaining & 0x7F) | 0x80)
        remaining >>= 7
    encoded.append(remaining)
    return bytes(encoded)


def _field_varint(field_number: int, value: int) -> bytes:
    return _encode_varint((field_number << 3) | 0) + _encode_varint(value)


def _field_bytes(field_number: int, payload: bytes) -> bytes:
    return _encode_varint((field_number << 3) | 2) + _encode_varint(len(payload)) + payload


def _tensor_shape(dimensions: Sequence[int]) -> bytes:
    dims = b"".join(_field_bytes(1, _field_varint(1, dim)) for dim in dimensions)
    tensor = _field_varint(1, 1) + _field_bytes(2, dims)
    return _field_bytes(1, tensor)


def _value_info(name: str, dimensions: Sequence[int]) -> bytes:
    return _field_bytes(1, name.encode("utf-8")) + _field_bytes(2, _tensor_shape(dimensions))


def build_minimal_conv2d_onnx() -> bytes:
    node = (
        _field_bytes(1, b"X")
        + _field_bytes(1, b"W")
        + _field_bytes(2, b"Y")
        + _field_bytes(3, b"probe_conv")
        + _field_bytes(4, b"Conv")
    )
    weight = (
        _field_bytes(1, b"\x01\x01\x01\x01")
        + _field_varint(2, 1)
        + _field_bytes(4, struct.pack("<f", _CONV_WEIGHT_SCALE))
        + _field_bytes(8, b"W")
    )
    graph = (
        _field_bytes(1, node)
        + _field_bytes(2, b"gpu_probe_graph")
        + _field_bytes(5, weight)
        + _field_bytes(11, _value_info("X", (1, 1, 4, 4)))
        + _field_bytes(12, _value_info("Y", (1, 1, 4, 4)))
    )
    opset = _field_varint(2, 13)
    return (
        _field_varint(1, 8)
        + _field_bytes(8, opset)
        + _field_bytes(2, b"koma-gpu-probe")
        + _field_bytes(7, graph)
    )


def _parse_ort_version(raw_version: object) -> tuple[int, int] | None:
    if not isinstance(raw_version, str):
        return None
    parts = raw_version.strip().split(".")
    if len(parts) < 2:
        return None
    major_str = parts[0]
    minor_digits = ""
    for ch in parts[1]:
        if ch.isdigit():
            minor_digits += ch
        else:
            break
    if not major_str.isdigit() or not minor_digits:
        return None
    return int(major_str), int(minor_digits)


def _configure_strict_ep_session_options(ort_module: Any, session_options: object) -> bool:
    """Disable silent CPU EP fallback in the isolated microtest when ORT supports it."""
    parsed_version = _parse_ort_version(getattr(ort_module, "__version__", None))
    if parsed_version is None or parsed_version < _MIN_ORT_DISABLE_CPU_FALLBACK_VERSION:
        return False
    add_entry = getattr(session_options, "add_session_config_entry", None)
    if not callable(add_entry):
        return False
    try:
        add_entry(_DISABLE_CPU_EP_FALLBACK_KEY, "1")
    except Exception:  # noqa: BLE001
        return False
    return True


def _probe_conv_input_and_expected(np_module: Any) -> tuple[Any, Any]:
    probe_input = (
        np_module.arange(1, 17, dtype=np_module.float32).reshape(1, 1, 4, 4)
        * np_module.float32(0.25)
    )
    expected = probe_input * np_module.float32(_CONV_WEIGHT_SCALE)
    return probe_input, expected


def _validate_conv_output(
    np_module: Any, outputs: object, expected: Any
) -> tuple[bool, str | None]:
    if not isinstance(outputs, (list, tuple)) or not outputs:
        return False, "ONNX probe returned empty outputs"
    try:
        actual = np_module.asarray(outputs[0], dtype=np_module.float32)
    except Exception as exc:  # noqa: BLE001
        return False, f"ONNX probe output conversion failed: {type(exc).__name__}"
    if tuple(actual.shape) != tuple(expected.shape):
        return False, f"ONNX probe output shape {tuple(actual.shape)} != {tuple(expected.shape)}"
    if not bool(np_module.isfinite(actual).all()):
        return False, "ONNX probe output contains NaN or infinity"
    if not bool(np_module.allclose(actual, expected, rtol=1e-3, atol=1e-3)):
        return False, "ONNX probe output values did not match expected Conv2D result"
    return True, None


def _run_torch_tensor_check(torch_module: Any, device_str: str, *, backend: str, ordinal: int | None) -> None:
    if hasattr(torch_module, "tensor") and callable(torch_module.tensor):
        dtype = getattr(torch_module, "float32", None)
        kwargs: dict[str, Any] = {"device": device_str}
        if dtype is not None:
            kwargs["dtype"] = dtype
        base = torch_module.tensor([1.0, 2.0, 3.0, 4.0], **kwargs)
        result = (base * 2.0 + 1.0).sum()
        expected = 24.0
    else:
        base = torch_module.zeros((1, 1, 4, 4), device=device_str)
        result = (base + 1).sum()
        expected = None

    if backend in {"cuda", "rocm"}:
        sync = getattr(getattr(torch_module, "cuda", None), "synchronize", None)
        if callable(sync):
            if ordinal is not None:
                try:
                    sync(ordinal)
                except TypeError:
                    sync()
            else:
                sync()
    elif backend == "mps":
        sync = getattr(getattr(torch_module, "mps", None), "synchronize", None)
        if callable(sync):
            sync()

    value = float(result.item())
    if not math.isfinite(value):
        raise RuntimeError(f"Torch {backend} probe returned non-finite value: {value!r}")
    if expected is not None:
        if abs(value - expected) > 1e-3:
            raise RuntimeError(
                f"Torch {backend} probe returned unexpected value {value!r} (expected {expected!r})"
            )
    elif value <= 0:
        raise RuntimeError(f"Torch {backend} probe returned non-positive value {value!r}")


def _probe_torch_runtime(
    profile: str, device_info: Any
) -> tuple[bool, str, str | None, str | None]:
    if profile not in TORCH_GPU_PROFILES:
        return False, "not_applicable", None, None

    try:
        import torch
    except ImportError:
        return False, "failed", None, "torch is not installed"
    except Exception as exc:  # noqa: BLE001
        return False, "failed", None, f"torch import failed: {type(exc).__name__}: {exc}"

    if profile in CUDA_PROFILES:
        ordinal = getattr(device_info, "ordinal", None)
        if ordinal is None:
            return False, "failed", None, f"no eligible CUDA ordinal for profile '{profile}'"
        try:
            if not torch.cuda.is_available():
                return False, "failed", None, "torch.cuda.is_available() returned False"
            _run_torch_tensor_check(
                torch, f"cuda:{ordinal}", backend="cuda", ordinal=ordinal
            )
            return True, "verified", "cuda", None
        except Exception as exc:  # noqa: BLE001
            return False, "failed", None, f"Torch CUDA probe failed: {type(exc).__name__}: {exc}"

    if profile == "amd-rocm":
        ordinal = getattr(device_info, "ordinal", None)
        hip_version = getattr(getattr(torch, "version", None), "hip", None)
        if not hip_version or ordinal is None:
            return False, "failed", None, "no eligible ROCm/HIP Torch device"
        try:
            if not torch.cuda.is_available():
                return False, "failed", None, "torch.cuda.is_available() returned False for ROCm"
            _run_torch_tensor_check(
                torch, f"cuda:{ordinal}", backend="rocm", ordinal=ordinal
            )
            return True, "verified", "rocm", None
        except Exception as exc:  # noqa: BLE001
            return False, "failed", None, f"Torch ROCm probe failed: {type(exc).__name__}: {exc}"

    if profile == "apple-mps":
        try:
            mps_backend = getattr(getattr(torch, "backends", None), "mps", None)
            is_available = getattr(mps_backend, "is_available", None)
            if not callable(is_available) or not is_available():
                return False, "failed", None, "torch.backends.mps.is_available() returned False"
            _run_torch_tensor_check(torch, "mps", backend="mps", ordinal=None)
            return True, "verified", "mps", None
        except Exception as exc:  # noqa: BLE001
            return False, "failed", None, f"Torch MPS probe failed: {type(exc).__name__}: {exc}"

    return False, "not_applicable", None, None


def _probe_onnx_providers(
    profile: str,
    device_info: Any,
    providers: Sequence[str | tuple[str, dict[str, str]]],
    *,
    ort_module: Any,
    np_module: Any,
    prepare_options: Callable[[object, Sequence[str | tuple[str, dict[str, str]]]], None],
) -> tuple[bool, str, str | None, str | None]:
    gpu_specs = [
        spec
        for spec in providers
        if (spec[0] if isinstance(spec, tuple) else spec) != "CPUExecutionProvider"
    ]
    if not gpu_specs:
        reason = getattr(device_info, "fallback_reason", None) or (
            f"no eligible GPU execution provider for profile '{profile}'"
        )
        return False, "failed", None, str(reason)

    model_bytes = build_minimal_conv2d_onnx()
    probe_input, expected_output = _probe_conv_input_and_expected(np_module)
    saw_unverified = False
    errors: list[str] = []

    for spec in gpu_specs:
        provider_name = spec[0] if isinstance(spec, tuple) else spec
        try:
            session_options = ort_module.SessionOptions()
            prepare_options(session_options, [spec])
            strict_no_cpu = _configure_strict_ep_session_options(ort_module, session_options)
            session = ort_module.InferenceSession(
                model_bytes,
                sess_options=session_options,
                providers=[spec],
            )
            active_before = tuple(session.get_providers())
            if provider_name not in active_before:
                errors.append(
                    f"{provider_name} missing from active providers after creation: {list(active_before)}"
                )
                continue
            outputs = session.run(None, {"X": probe_input})
            active_after = tuple(session.get_providers())
            if provider_name not in active_after:
                errors.append(
                    f"{provider_name} dropped after Run: {list(active_after)}"
                )
                continue
            valid, validation_error = _validate_conv_output(
                np_module, outputs, expected_output
            )
            if not valid:
                errors.append(f"{provider_name}: {validation_error}")
                continue
            if not strict_no_cpu:
                saw_unverified = True
                errors.append(
                    f"{provider_name}: ORT version cannot disable silent CPU EP fallback"
                )
                continue
            return True, "verified", provider_name, None
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{provider_name}: {type(exc).__name__}: {exc}")
            continue

    status = "unverified" if saw_unverified else "failed"
    return False, status, None, "; ".join(errors) if errors else "ONNX probe failed"


def _run_torch_cuda_probe() -> int | None:
    """Direct-entry helper kept for existing call sites.

    The worker path no longer uses this selection: it consumes the
    consolidated ``DeviceInfo`` decision (see ``run_gpu_probe_worker``).
    When called directly without an ordinal, every candidate property is
    probed once; a total property failure is a controlled error.
    """
    try:
        import torch
    except ImportError:
        return None

    from core.device_providers import (
        _enumerate_torch_candidates,
        is_nvidia_driver_supported_for_torch,
    )
    from core.device_vram import _probe_nvml_driver_version

    driver_version = _probe_nvml_driver_version()
    supported_driver, required_driver = is_nvidia_driver_supported_for_torch(
        torch, driver_version
    )
    if not supported_driver:
        detected = ".".join(str(part) for part in driver_version) if driver_version else "unknown"
        print(
            json.dumps(
                {
                    "reason_code": "nvidia_driver_too_old_to_cpu",
                    "detail": f"NVIDIA driver {detected} is older than required driver {required_driver}.",
                    "driver_version": detected,
                    "required_driver": required_driver,
                }
            )
        )
        return EXIT_NVIDIA_DRIVER_TOO_OLD

    selection = _enumerate_torch_candidates(torch, is_hip=False)
    if selection.properties_unreadable:
        print(
            json.dumps(
                {
                    "reason_code": "cuda_properties_unreadable_to_cpu",
                    "detail": "CUDA device properties could not be read for any candidate",
                }
            )
        )
        return EXIT_CUDA_PROPERTIES_UNREADABLE
    if selection.driver_unsupported:
        print(
            json.dumps(
                {
                    "reason_code": "nvidia_driver_too_old_to_cpu",
                    "detail": "NVIDIA driver is older than required for this Torch build",
                }
            )
        )
        return EXIT_NVIDIA_DRIVER_TOO_OLD
    if selection.architecture_unsupported_capability is not None:
        print(
            json.dumps(
                {
                    "reason_code": "cuda_arch_unsupported_to_cpu",
                    "compute_capability": selection.architecture_unsupported_capability,
                    "detail": f"CUDA capability {selection.architecture_unsupported_capability} has no compatible cubin or PTX",
                }
            )
        )
        return EXIT_CUDA_ARCH_UNSUPPORTED
    winner = selection.winner
    if winner is None or winner.ordinal is None:
        return None
    _run_torch_tensor_check(
        torch, f"cuda:{winner.ordinal}", backend="cuda", ordinal=winner.ordinal
    )
    return None


def _clean_optional_str(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _clean_optional_vram_gb(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        numeric = float(value)
    except (OverflowError, ValueError, TypeError):
        return None
    if not math.isfinite(numeric) or numeric <= 0:
        return None
    return numeric


def _derive_verified_metadata(
    profile: str,
    device_info: Any,
    *,
    onnx_ok: bool,
    onnx_provider: str | None,
) -> dict[str, object]:
    """Derive adapter metadata strictly from the provider/backend that passed."""
    raw_ordinal = getattr(device_info, "ordinal", None)
    ordinal = raw_ordinal if _is_non_negative_int(raw_ordinal) else None
    raw_dxgi = getattr(device_info, "dxgi_index", None)
    dxgi_index = raw_dxgi if _is_non_negative_int(raw_dxgi) else None
    device_identity = _clean_optional_str(getattr(device_info, "device_identity", None))
    device_name = _clean_optional_str(getattr(device_info, "name", None))
    vram_gb = _clean_optional_vram_gb(getattr(device_info, "vram_gb", None))
    luid = _clean_optional_str(getattr(device_info, "luid", None))

    if profile == "windows-directml":
        if onnx_ok and onnx_provider == _WEBGPU_PROVIDER:
            return {
                "ordinal": None,
                "dxgi_index": None,
                "device_identity": None,
                "device_name": "Windows GPU (WebGPU)",
                "vram_gb": None,
                "luid": None,
            }
        return {
            "ordinal": None,
            "dxgi_index": dxgi_index,
            "device_identity": device_identity,
            "device_name": device_name,
            "vram_gb": vram_gb,
            "luid": luid,
        }
    if profile in CUDA_PROFILES or profile == "amd-rocm":
        return {
            "ordinal": ordinal,
            "dxgi_index": None,
            "device_identity": device_identity,
            "device_name": device_name,
            "vram_gb": vram_gb,
            "luid": None,
        }
    return {
        "ordinal": None,
        "dxgi_index": None,
        "device_identity": device_identity,
        "device_name": device_name,
        "vram_gb": None,
        "luid": None,
    }


def _emit_probe_payload(payload: dict[str, object]) -> None:
    print(json.dumps(payload))


def run_gpu_probe_worker(profile: str) -> int:
    previous_profile = os.environ.get("MINI_BACKEND_ACCELERATION_PROFILE")
    os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = profile
    reset_cache: Callable[[], None] | None = None
    try:
        from core.device import (
            get_device_info,
            get_onnx_execution_providers,
            prepare_onnx_session_options,
            reset_device_runtime_cache,
        )

        reset_cache = reset_device_runtime_cache
        reset_cache()
        import numpy as np
        import onnxruntime as ort

        device_info = get_device_info()

        if profile in CUDA_PROFILES:
            reason_code = getattr(device_info, "selection_reason_code", None)
            if reason_code == "nvidia_driver_too_old":
                _emit_probe_payload(
                    {
                        "schema": PROBE_PAYLOAD_SCHEMA,
                        "profile": profile,
                        "reason_code": "nvidia_driver_too_old_to_cpu",
                        "detail": "NVIDIA driver is older than required for this Torch build",
                        "required_driver": getattr(device_info, "selection_driver_required", None),
                    }
                )
                return EXIT_NVIDIA_DRIVER_TOO_OLD
            if reason_code == "cuda_arch_unsupported":
                capability = getattr(device_info, "selection_compute_capability", None)
                _emit_probe_payload(
                    {
                        "schema": PROBE_PAYLOAD_SCHEMA,
                        "profile": profile,
                        "reason_code": "cuda_arch_unsupported_to_cpu",
                        "compute_capability": capability,
                        "detail": f"CUDA capability {capability} has no compatible cubin or PTX",
                    }
                )
                return EXIT_CUDA_ARCH_UNSUPPORTED
            if reason_code == "cuda_properties_unreadable":
                _emit_probe_payload(
                    {
                        "schema": PROBE_PAYLOAD_SCHEMA,
                        "profile": profile,
                        "reason_code": "cuda_properties_unreadable_to_cpu",
                        "detail": "CUDA device properties could not be read for any candidate",
                    }
                )
                return EXIT_CUDA_PROPERTIES_UNREADABLE

        providers = get_onnx_execution_providers(device_info)
        torch_ok, torch_status, torch_backend, torch_error = _probe_torch_runtime(
            profile, device_info
        )
        onnx_ok, onnx_status, onnx_provider, onnx_error = _probe_onnx_providers(
            profile,
            device_info,
            providers,
            ort_module=ort,
            np_module=np,
            prepare_options=prepare_onnx_session_options,
        )

        detail_parts = [part for part in (onnx_error, torch_error) if part]
        ordinal = getattr(device_info, "ordinal", None)
        dxgi_index = getattr(device_info, "dxgi_index", None)
        device_identity = getattr(device_info, "device_identity", None)

        if onnx_ok or torch_ok:
            partial_reason: str | None = None
            if not onnx_ok:
                partial_reason = (
                    "gpu_probe_onnx_unverified_to_cpu"
                    if onnx_status == "unverified"
                    else "gpu_probe_onnx_failed_to_cpu"
                )
            elif profile in TORCH_GPU_PROFILES and not torch_ok:
                partial_reason = "gpu_probe_torch_failed_to_cpu"
            verified_meta = _derive_verified_metadata(
                profile,
                device_info,
                onnx_ok=onnx_ok,
                onnx_provider=onnx_provider,
            )
            _emit_probe_payload(
                {
                    "schema": PROBE_PAYLOAD_SCHEMA,
                    "profile": profile,
                    "ordinal": verified_meta["ordinal"],
                    "dxgi_index": verified_meta["dxgi_index"],
                    "device_identity": verified_meta["device_identity"],
                    "device_name": verified_meta["device_name"],
                    "vram_gb": verified_meta["vram_gb"],
                    "luid": verified_meta["luid"],
                    "onnx_ok": onnx_ok,
                    "onnx_status": onnx_status,
                    "onnx_provider": onnx_provider,
                    "torch_ok": torch_ok,
                    "torch_status": torch_status,
                    "torch_backend": torch_backend,
                    "reason_code": partial_reason,
                    "detail": "; ".join(detail_parts) if detail_parts else "probe ok",
                    "compute_capability": None,
                }
            )
            return 0

        failure_reason = (
            "gpu_probe_unverified_to_cpu"
            if onnx_status == "unverified"
            else "gpu_runtime_probe_failed_to_cpu"
        )
        failure_detail = "; ".join(detail_parts) if detail_parts else (
            f"GPU probe failed for profile '{profile}'"
        )
        _emit_probe_payload(
            {
                "schema": PROBE_PAYLOAD_SCHEMA,
                "profile": profile,
                "ordinal": ordinal,
                "dxgi_index": dxgi_index,
                "device_identity": device_identity if isinstance(device_identity, str) else None,
                "onnx_ok": False,
                "onnx_status": onnx_status,
                "onnx_provider": None,
                "torch_ok": False,
                "torch_status": torch_status,
                "torch_backend": None,
                "reason_code": failure_reason,
                "detail": failure_detail,
                "compute_capability": None,
            }
        )
        print(failure_detail, file=sys.stderr)
        return 1
    finally:
        if previous_profile is None:
            os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        else:
            os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = previous_profile
        if reset_cache is not None:
            reset_cache()


def _redacted_tail(value: str, limit: int = 1200) -> str:
    return value[-limit:] if len(value) > limit else value


def _describe_exit_code(exit_code: int) -> str:
    if exit_code >= 0x80000000 and exit_code <= 0xFFFFFFFF:
        return f"exit {exit_code} / 0x{exit_code:08X}"
    if exit_code <= -0x10000 and exit_code >= -0x80000000:
        return f"exit {exit_code} / 0x{exit_code & 0xFFFFFFFF:08X}"
    return f"exit {exit_code}"


def _parse_last_json_line(stdout: str) -> dict[str, object] | None:
    lines = [line.strip() for line in stdout.splitlines() if line.strip()]
    if not lines:
        return None
    try:
        parsed = json.loads(lines[-1])
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _is_non_negative_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _is_strict_non_empty_str(value: object) -> bool:
    return isinstance(value, str) and bool(value) and value == value.strip()


def _is_valid_openvino_gpu_identity(identity: object) -> bool:
    if not _is_strict_non_empty_str(identity):
        return False
    assert isinstance(identity, str)
    if not identity.startswith("openvino:"):
        return False
    target = identity.removeprefix("openvino:")
    return bool(_OPENVINO_GPU_TARGET_RE.fullmatch(target))


def _invalid_payload_result(profile: str, detail: str) -> GpuProbeResult:
    return GpuProbeResult(
        ok=False,
        reason_code="gpu_probe_invalid_output_to_cpu",
        detail=detail,
        exit_code=0,
        compute_capability=None,
        profile=profile,
    )


def _validate_success_payload(
    profile: str, stdout: str
) -> GpuProbeResult:
    contract = _PROFILE_CAPABILITY_MATRIX.get(profile)
    if contract is None:
        return _invalid_payload_result(
            profile, f"GPU probe received unsupported profile {profile!r}"
        )

    payload = _parse_last_json_line(stdout)
    if payload is None:
        return _invalid_payload_result(
            profile, "GPU probe exited 0 without a valid JSON result payload"
        )

    if payload.get("schema") != PROBE_PAYLOAD_SCHEMA:
        return _invalid_payload_result(
            profile, f"GPU probe returned unexpected schema: {payload.get('schema')!r}"
        )

    reported_profile = payload.get("profile")
    if not isinstance(reported_profile, str) or reported_profile != profile:
        return _invalid_payload_result(
            profile,
            f"GPU probe profile mismatch: expected {profile!r}, got {reported_profile!r}",
        )

    raw_ordinal = payload.get("ordinal")
    if raw_ordinal is not None and not _is_non_negative_int(raw_ordinal):
        return _invalid_payload_result(
            profile, f"GPU probe returned invalid ordinal: {raw_ordinal!r}"
        )
    ordinal: int | None = raw_ordinal if isinstance(raw_ordinal, int) else None

    raw_dxgi = payload.get("dxgi_index")
    if raw_dxgi is not None and not _is_non_negative_int(raw_dxgi):
        return _invalid_payload_result(
            profile, f"GPU probe returned invalid dxgi_index: {raw_dxgi!r}"
        )
    dxgi_index: int | None = raw_dxgi if isinstance(raw_dxgi, int) else None

    raw_identity = payload.get("device_identity")
    if raw_identity is not None and not _is_strict_non_empty_str(raw_identity):
        return _invalid_payload_result(profile, "GPU probe returned invalid device_identity")
    device_identity: str | None = raw_identity if isinstance(raw_identity, str) else None

    raw_device_name = payload.get("device_name")
    if raw_device_name is not None and not _is_strict_non_empty_str(raw_device_name):
        return _invalid_payload_result(profile, "GPU probe returned invalid device_name")
    device_name: str | None = raw_device_name if isinstance(raw_device_name, str) else None

    raw_vram = payload.get("vram_gb")
    vram_gb: float | None = None
    if raw_vram is not None:
        vram_gb = _clean_optional_vram_gb(raw_vram)
        if vram_gb is None:
            return _invalid_payload_result(
                profile, "GPU probe returned invalid vram_gb"
            )

    raw_luid = payload.get("luid")
    if raw_luid is not None and not _is_strict_non_empty_str(raw_luid):
        return _invalid_payload_result(profile, "GPU probe returned invalid luid")
    luid: str | None = raw_luid if isinstance(raw_luid, str) else None

    onnx_ok = payload.get("onnx_ok")
    torch_ok = payload.get("torch_ok")
    onnx_status = payload.get("onnx_status")
    torch_status = payload.get("torch_status")
    onnx_provider = payload.get("onnx_provider")
    torch_backend = payload.get("torch_backend")

    if (
        not isinstance(onnx_ok, bool)
        or not isinstance(torch_ok, bool)
        or not isinstance(onnx_status, str)
        or onnx_status not in _VALID_ONNX_STATUSES
        or not isinstance(torch_status, str)
        or torch_status not in _VALID_TORCH_STATUSES
    ):
        return _invalid_payload_result(
            profile, "GPU probe returned malformed capability status fields"
        )

    if onnx_ok:
        if (
            onnx_status != "verified"
            or not _is_strict_non_empty_str(onnx_provider)
            or onnx_provider not in contract.allowed_onnx_providers
        ):
            return _invalid_payload_result(
                profile,
                f"GPU probe claimed ONNX success with incompatible provider {onnx_provider!r} for profile {profile!r}",
            )
    else:
        if onnx_status == "verified" or onnx_provider is not None:
            return _invalid_payload_result(
                profile,
                f"GPU probe returned contradictory ONNX failure state: status={onnx_status!r}, provider={onnx_provider!r}",
            )

    if torch_ok:
        if (
            torch_status != "verified"
            or not _is_strict_non_empty_str(torch_backend)
            or torch_backend not in contract.allowed_torch_backends
        ):
            return _invalid_payload_result(
                profile,
                f"GPU probe claimed Torch success with incompatible backend {torch_backend!r} for profile {profile!r}",
            )
        if contract.requires_ordinal_for_torch and ordinal is None:
            return _invalid_payload_result(
                profile,
                f"GPU probe claimed Torch {torch_backend} success without a valid ordinal",
            )
    else:
        if torch_status == "verified" or torch_backend is not None:
            return _invalid_payload_result(
                profile,
                f"GPU probe returned contradictory Torch failure state: status={torch_status!r}, backend={torch_backend!r}",
            )
        if not contract.allowed_torch_backends and torch_status != "not_applicable":
            return _invalid_payload_result(
                profile,
                f"GPU probe returned invalid Torch status {torch_status!r} for non-Torch profile {profile!r}",
            )

    if not onnx_ok and not torch_ok:
        return GpuProbeResult(
            ok=False,
            reason_code=(
                "gpu_probe_unverified_to_cpu"
                if onnx_status == "unverified"
                else "gpu_runtime_probe_failed_to_cpu"
            ),
            detail="GPU probe passed neither ONNX nor Torch verification",
            exit_code=0,
            compute_capability=None,
            profile=profile,
            ordinal=ordinal,
            dxgi_index=dxgi_index,
            device_identity=device_identity,
            device_name=device_name,
            vram_gb=vram_gb,
            luid=luid,
            onnx_ok=False,
            onnx_status=onnx_status,
            onnx_provider=None,
            torch_ok=False,
            torch_status=torch_status,
            torch_backend=None,
        )

    if not contract.allow_ordinal and ordinal is not None:
        return _invalid_payload_result(
            profile, f"GPU probe returned unexpected ordinal {ordinal!r} for profile {profile!r}"
        )
    if not contract.allow_dxgi and dxgi_index is not None:
        return _invalid_payload_result(
            profile, f"GPU probe returned unexpected dxgi_index {dxgi_index!r} for profile {profile!r}"
        )
    if not contract.allow_luid and luid is not None:
        return _invalid_payload_result(
            profile, f"GPU probe returned unexpected luid for profile {profile!r}"
        )
    if not contract.allow_vram and vram_gb is not None:
        return _invalid_payload_result(
            profile, f"GPU probe returned unexpected vram_gb {vram_gb!r} for profile {profile!r}"
        )
    if contract.requires_openvino_gpu_identity and onnx_ok:
        if not _is_valid_openvino_gpu_identity(device_identity):
            return _invalid_payload_result(
                profile,
                f"GPU probe for intel-openvino requires openvino:GPU* identity, got {device_identity!r}",
            )
    if profile == "windows-directml" and onnx_provider == _WEBGPU_PROVIDER:
        if (
            dxgi_index is not None
            or luid is not None
            or device_identity is not None
            or vram_gb is not None
        ):
            return _invalid_payload_result(
                profile,
                "GPU probe for WebGPU must not carry DirectML dxgi_index, luid, identity, or vram_gb",
            )
    if (
        profile == "windows-directml"
        and luid is not None
        and device_identity is not None
        and device_identity != luid
    ):
        return _invalid_payload_result(
            profile,
            f"GPU probe for windows-directml returned inconsistent device_identity {device_identity!r} and luid {luid!r}",
        )

    raw_reason = payload.get("reason_code")
    reason_code = raw_reason.strip() if isinstance(raw_reason, str) and raw_reason.strip() else None
    raw_detail = payload.get("detail")
    detail = raw_detail.strip() if isinstance(raw_detail, str) and raw_detail.strip() else "probe ok"
    return GpuProbeResult(
        ok=True,
        reason_code=reason_code,
        detail=detail,
        exit_code=0,
        compute_capability=None,
        profile=profile,
        ordinal=ordinal,
        dxgi_index=dxgi_index,
        device_identity=device_identity,
        device_name=device_name,
        vram_gb=vram_gb,
        luid=luid,
        onnx_ok=onnx_ok,
        onnx_status=onnx_status,
        onnx_provider=onnx_provider if isinstance(onnx_provider, str) else None,
        torch_ok=torch_ok,
        torch_status=torch_status,
        torch_backend=torch_backend if isinstance(torch_backend, str) else None,
    )


def probe_gpu_runtime(
    profile: str,
    *,
    timeout_seconds: float = GPU_PROBE_TIMEOUT_SECONDS,
    command_override: Sequence[str] | None = None,
) -> GpuProbeResult:
    if profile in PROFILES_WITHOUT_GPU_PROBE:
        return GpuProbeResult(
            ok=True,
            reason_code=None,
            detail="probe skipped",
            exit_code=None,
            compute_capability=None,
            profile=profile,
        )

    command = list(command_override) if command_override is not None else [
        sys.executable,
        "-s",
        "-B",
        "-m",
        "core.gpu_probe",
        profile,
    ]
    env = os.environ.copy()
    env["MINI_BACKEND_ACCELERATION_PROFILE"] = profile
    env.pop("KOMA_RUNTIME_FALLBACK_REASON", None)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    try:
        completed = subprocess.run(
            command,
            cwd=str(_MINI_BACKEND_DIR),
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            creationflags=creationflags,
        )
    except subprocess.TimeoutExpired:
        return GpuProbeResult(
            ok=False,
            reason_code="gpu_runtime_probe_failed_to_cpu",
            detail=f"GPU probe timed out after {timeout_seconds:g}s",
            exit_code=None,
            compute_capability=None,
            profile=profile,
        )

    if completed.returncode == 0:
        return _validate_success_payload(profile, completed.stdout)

    detail = _redacted_tail(completed.stderr.strip() or completed.stdout.strip())
    capability: str | None = None
    reason_code = "gpu_runtime_probe_failed_to_cpu"
    payload = _parse_last_json_line(completed.stdout)
    if completed.returncode in (
        EXIT_CUDA_ARCH_UNSUPPORTED,
        EXIT_NVIDIA_DRIVER_TOO_OLD,
        EXIT_CUDA_PROPERTIES_UNREADABLE,
    ):
        if payload is not None:
            raw_code = payload.get("reason_code")
            raw_capability = payload.get("compute_capability")
            raw_detail = payload.get("detail")
            if isinstance(raw_code, str) and raw_code.strip():
                reason_code = raw_code.strip()
            if isinstance(raw_capability, str):
                capability = raw_capability
            if isinstance(raw_detail, str) and raw_detail.strip():
                detail = raw_detail.strip()
    else:
        if payload is not None and payload.get("schema") == PROBE_PAYLOAD_SCHEMA:
            raw_code = payload.get("reason_code")
            raw_detail = payload.get("detail")
            if isinstance(raw_code, str) and raw_code.strip():
                reason_code = raw_code.strip()
            if isinstance(raw_detail, str) and raw_detail.strip():
                detail = raw_detail.strip()
        detail = (
            f"{_describe_exit_code(completed.returncode)}: {detail}"
            if detail
            else _describe_exit_code(completed.returncode)
        )

    return GpuProbeResult(
        ok=False,
        reason_code=reason_code,
        detail=detail,
        exit_code=completed.returncode,
        compute_capability=capability,
        profile=profile,
    )


if __name__ == "__main__":
    sys.exit(run_gpu_probe_worker(sys.argv[1]))
