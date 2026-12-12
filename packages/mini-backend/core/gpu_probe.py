from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
from typing import Final

GPU_PROBE_TIMEOUT_SECONDS: Final = 25.0
EXIT_CUDA_ARCH_UNSUPPORTED: Final = 42
EXIT_NVIDIA_DRIVER_TOO_OLD: Final = 43
EXIT_CUDA_PROPERTIES_UNREADABLE: Final = 44
PROFILES_WITHOUT_GPU_PROBE: Final = frozenset({"cpu", "apple-mps"})
_MINI_BACKEND_DIR: Final = Path(__file__).resolve().parents[1]
CUDA_PROFILES: Final = frozenset({"nvidia-cuda", "nvidia-cuda-legacy", "nvidia-tensorrt"})


@dataclass(frozen=True, slots=True)
class GpuProbeResult:
    ok: bool
    reason_code: str | None
    detail: str
    exit_code: int | None
    compute_capability: str | None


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
        + _field_bytes(4, struct.pack("<f", 1.0))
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
    _ = (torch.zeros((1, 1, 4, 4), device=f"cuda:{winner.ordinal}") + 1).sum().item()
    return None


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
        providers = get_onnx_execution_providers(device_info)

        if profile in CUDA_PROFILES:
            if not device_info.has_gpu or device_info.ordinal is None:
                reason_code = getattr(device_info, "selection_reason_code", None)
                if reason_code == "nvidia_driver_too_old":
                    print(
                        json.dumps(
                            {
                                "reason_code": "nvidia_driver_too_old_to_cpu",
                                "detail": "NVIDIA driver is older than required for this Torch build",
                                "required_driver": getattr(device_info, "selection_driver_required", None),
                            }
                        )
                    )
                    return EXIT_NVIDIA_DRIVER_TOO_OLD
                if reason_code == "cuda_arch_unsupported":
                    capability = getattr(device_info, "selection_compute_capability", None)
                    print(
                        json.dumps(
                            {
                                "reason_code": "cuda_arch_unsupported_to_cpu",
                                "compute_capability": capability,
                                "detail": f"CUDA capability {capability} has no compatible cubin or PTX",
                            }
                        )
                    )
                    return EXIT_CUDA_ARCH_UNSUPPORTED
                if reason_code == "cuda_properties_unreadable":
                    print(
                        json.dumps(
                            {
                                "reason_code": "cuda_properties_unreadable_to_cpu",
                                "detail": "CUDA device properties could not be read for any candidate",
                            }
                        )
                    )
                    return EXIT_CUDA_PROPERTIES_UNREADABLE
                print(
                    f"GPU probe profile '{profile}' resolved without a CUDA device",
                    file=sys.stderr,
                )
                return 1
            try:
                import torch
            except ImportError:
                print(
                    f"GPU probe profile '{profile}' requires Torch",
                    file=sys.stderr,
                )
                return 1
            _ = (
                torch.zeros((1, 1, 4, 4), device=f"cuda:{device_info.ordinal}") + 1
            ).sum().item()

        requested_gpu = any(
            (provider[0] if isinstance(provider, tuple) else provider)
            != "CPUExecutionProvider"
            for provider in providers
        )
        if profile == "intel-openvino" and not requested_gpu:
            print(device_info.fallback_reason or "openvino_gpu_unavailable", file=sys.stderr)
            return 1
        expected_gpu = profile not in PROFILES_WITHOUT_GPU_PROBE and profile != "cpu"
        session_options = ort.SessionOptions()
        prepare_onnx_session_options(session_options, providers)
        session = ort.InferenceSession(
            build_minimal_conv2d_onnx(),
            sess_options=session_options,
            providers=providers,
        )
        active_providers = session.get_providers()
        if (requested_gpu or expected_gpu) and all(
            provider == "CPUExecutionProvider" for provider in active_providers
        ):
            print(
                f"GPU execution provider failed to initialize for profile '{profile}'",
                file=sys.stderr,
            )
            return 1
        session.run(None, {"X": np.zeros((1, 1, 4, 4), dtype=np.float32)})
        return 0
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


def probe_gpu_runtime(
    profile: str,
    *,
    timeout_seconds: float = GPU_PROBE_TIMEOUT_SECONDS,
    command_override: Sequence[str] | None = None,
) -> GpuProbeResult:
    if profile in PROFILES_WITHOUT_GPU_PROBE:
        return GpuProbeResult(
            ok=True, reason_code=None, detail="probe skipped", exit_code=None, compute_capability=None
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
        )

    if completed.returncode == 0:
        return GpuProbeResult(
            ok=True, reason_code=None, detail="probe ok", exit_code=0, compute_capability=None
        )

    detail = _redacted_tail(completed.stderr.strip() or completed.stdout.strip())
    capability: str | None = None
    reason_code = "gpu_runtime_probe_failed_to_cpu"
    if completed.returncode in (
        EXIT_CUDA_ARCH_UNSUPPORTED, EXIT_NVIDIA_DRIVER_TOO_OLD, EXIT_CUDA_PROPERTIES_UNREADABLE
    ):
        try:
            payload = json.loads(completed.stdout.strip().splitlines()[-1])
        except (IndexError, ValueError):
            payload = {}
        if isinstance(payload, dict):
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
        detail = f"{_describe_exit_code(completed.returncode)}: {detail}" if detail else _describe_exit_code(
            completed.returncode
        )

    return GpuProbeResult(
        ok=False,
        reason_code=reason_code,
        detail=detail,
        exit_code=completed.returncode,
        compute_capability=capability,
    )


if __name__ == "__main__":
    sys.exit(run_gpu_probe_worker(sys.argv[1]))
