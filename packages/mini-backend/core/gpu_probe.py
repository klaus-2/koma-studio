from __future__ import annotations

from collections.abc import Sequence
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
    try:
        import torch
    except ImportError:
        return None

    from core.device_vram import _probe_nvml_driver_version
    from core.device_providers import (
        is_nvidia_driver_supported_for_torch,
        is_torch_cuda_arch_supported,
    )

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

    if not torch.cuda.is_available():
        return None

    supported, capability = is_torch_cuda_arch_supported(torch)
    if not supported:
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

    _ = (torch.zeros((1, 1, 4, 4), device="cuda") + 1).sum().item()
    return None


def run_gpu_probe_worker(profile: str) -> int:
    os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = profile
    from core.device import get_device_info, get_onnx_execution_providers
    import numpy as np
    import onnxruntime as ort

    early_exit: int | None = None
    if profile in CUDA_PROFILES:
        early_exit = _run_torch_cuda_probe()
    if early_exit is not None:
        return early_exit

    providers = get_onnx_execution_providers(get_device_info())
    requested_gpu = any(
        (provider[0] if isinstance(provider, tuple) else provider) != "CPUExecutionProvider"
        for provider in providers
    )
    session = ort.InferenceSession(build_minimal_conv2d_onnx(), providers=providers)
    active_providers = session.get_providers()
    if requested_gpu and all(provider == "CPUExecutionProvider" for provider in active_providers):
        print(
            f"GPU execution provider failed to initialize for profile '{profile}'",
            file=sys.stderr,
        )
        return 1
    session.run(None, {"X": np.zeros((1, 1, 4, 4), dtype=np.float32)})
    return 0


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
    if completed.returncode in (EXIT_CUDA_ARCH_UNSUPPORTED, EXIT_NVIDIA_DRIVER_TOO_OLD):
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
