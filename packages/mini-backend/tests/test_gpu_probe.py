from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import core.gpu_probe as gpu_probe
from core.device_providers import is_torch_cuda_arch_supported


class GpuProbeTests(unittest.TestCase):
    def test_minimal_conv2d_onnx_executes_on_cpu_provider(self) -> None:
        import numpy as np
        import onnxruntime as ort

        session = ort.InferenceSession(
            gpu_probe.build_minimal_conv2d_onnx(),
            providers=["CPUExecutionProvider"],
        )
        result = session.run(None, {"X": np.zeros((1, 1, 4, 4), dtype=np.float32)})

        self.assertEqual(len(result), 1)
        self.assertEqual(result[0].shape, (1, 1, 4, 4))

    def test_blackwell_sm120_rejected_against_cu124_arch_list(self) -> None:
        fake_torch = SimpleNamespace(
            cuda=SimpleNamespace(
                get_device_capability=lambda _index: (12, 0),
                get_arch_list=lambda: [
                    "sm_50",
                    "sm_60",
                    "sm_61",
                    "sm_70",
                    "sm_75",
                    "sm_80",
                    "sm_86",
                    "sm_90",
                ],
            )
        )

        supported, capability = is_torch_cuda_arch_supported(fake_torch)

        self.assertFalse(supported)
        self.assertEqual(capability, "12.0")

    def test_blackwell_sm120_accepted_against_cu128_arch_list(self) -> None:
        fake_torch = SimpleNamespace(
            cuda=SimpleNamespace(
                get_device_capability=lambda _index: (12, 0),
                get_arch_list=lambda: ["sm_80", "sm_90", "sm_120"],
            )
        )

        supported, capability = is_torch_cuda_arch_supported(fake_torch)

        self.assertTrue(supported)
        self.assertEqual(capability, "12.0")

    def test_ptx_compute_target_accepts_newer_arch_and_rejects_older_arch(self) -> None:
        blackwell_with_ptx90 = SimpleNamespace(
            cuda=SimpleNamespace(
                get_device_capability=lambda _index: (12, 0),
                get_arch_list=lambda: ["sm_80", "sm_90", "compute_90"],
            )
        )
        ada_with_ptx120 = SimpleNamespace(
            cuda=SimpleNamespace(
                get_device_capability=lambda _index: (8, 9),
                get_arch_list=lambda: ["compute_120"],
            )
        )
        blackwell_with_sm120a = SimpleNamespace(
            cuda=SimpleNamespace(
                get_device_capability=lambda _index: (12, 0),
                get_arch_list=lambda: ["sm_90", "sm_120a"],
            )
        )

        self.assertEqual(is_torch_cuda_arch_supported(blackwell_with_ptx90), (True, "12.0"))
        self.assertEqual(is_torch_cuda_arch_supported(ada_with_ptx120), (False, "8.9"))
        self.assertEqual(is_torch_cuda_arch_supported(blackwell_with_sm120a), (True, "12.0"))

    def test_describe_exit_code_formats_signed_and_unsigned_ntstatus(self) -> None:
        self.assertEqual(
            gpu_probe._describe_exit_code(3221226505),
            "exit 3221226505 / 0xC0000409",
        )
        self.assertEqual(
            gpu_probe._describe_exit_code(-1073740791),
            "exit -1073740791 / 0xC0000409",
        )
        self.assertEqual(gpu_probe._describe_exit_code(-6), "exit -6")
        self.assertEqual(gpu_probe._describe_exit_code(1), "exit 1")

    def test_subprocess_probe_survives_native_abort_and_returns_failure(self) -> None:
        abort_command = (
            sys.executable,
            "-c",
            "import os; os._exit(0xC0000409 & 0xFFFFFFFF)",
        )

        result = gpu_probe.probe_gpu_runtime(
            "nvidia-cuda",
            timeout_seconds=10.0,
            command_override=abort_command,
        )

        self.assertFalse(result.ok)
        self.assertEqual(result.reason_code, "gpu_runtime_probe_failed_to_cpu")
        self.assertIsNotNone(result.exit_code)
        self.assertNotEqual(result.exit_code, 0)

    def test_unsupported_arch_exit_code_preserves_reason(self) -> None:
        payload = (
            '{"reason_code": "cuda_arch_unsupported_to_cpu", '
            '"compute_capability": "12.0", "detail": "no cubin"}'
        )
        with patch.object(
            gpu_probe.subprocess,
            "run",
            return_value=subprocess.CompletedProcess(
                args=[], returncode=42, stdout=payload, stderr=""
            ),
        ):
            result = gpu_probe.probe_gpu_runtime(
                "nvidia-cuda",
                timeout_seconds=10.0,
                command_override=(sys.executable, "-c", "pass"),
            )

        self.assertFalse(result.ok)
        self.assertEqual(result.reason_code, "cuda_arch_unsupported_to_cpu")
        self.assertEqual(result.compute_capability, "12.0")

    def test_cpu_profile_skips_subprocess(self) -> None:
        with patch.object(gpu_probe.subprocess, "run") as run_mock:
            result = gpu_probe.probe_gpu_runtime("cpu")

        self.assertTrue(result.ok)
        run_mock.assert_not_called()

    def test_fallback_reason_env_is_read_for_cpu_device_info(self) -> None:
        import core.device as device

        previous = os.environ.get("KOMA_RUNTIME_FALLBACK_REASON")
        try:
            os.environ["KOMA_RUNTIME_FALLBACK_REASON"] = "cuda_arch_unsupported_to_cpu"
            device.get_device_info.cache_clear()
            with (
                patch.object(device, "_detect_onnx_providers", return_value=(("CPUExecutionProvider",), False)),
                patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            ):
                info = device.get_device_info()
            self.assertEqual(info.fallback_reason, "cuda_arch_unsupported_to_cpu")
        finally:
            device.get_device_info.cache_clear()
            if previous is None:
                os.environ.pop("KOMA_RUNTIME_FALLBACK_REASON", None)
            else:
                os.environ["KOMA_RUNTIME_FALLBACK_REASON"] = previous


if __name__ == "__main__":
    unittest.main()
