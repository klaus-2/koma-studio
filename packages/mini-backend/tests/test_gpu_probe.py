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
from core.device_providers import (
    is_nvidia_driver_supported_for_torch,
    is_torch_cuda_arch_supported,
)


class GpuProbeTests(unittest.TestCase):
    def setUp(self) -> None:
        import core.device as _device

        self._saved_profile = os.environ.get("MINI_BACKEND_ACCELERATION_PROFILE")
        _device.reset_device_runtime_cache()

    def tearDown(self) -> None:
        import core.device as _device

        if self._saved_profile is None:
            os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        else:
            os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = self._saved_profile
        _device.reset_device_runtime_cache()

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

    def test_future_sm130_is_accepted_when_compute120_ptx_is_present(self) -> None:
        future_gpu = SimpleNamespace(
            cuda=SimpleNamespace(
                get_device_capability=lambda _index: (13, 0),
                get_arch_list=lambda: ["sm_90", "sm_120", "compute_120"],
            )
        )

        self.assertEqual(
            is_torch_cuda_arch_supported(future_gpu), (True, "13.0")
        )

    def test_cuda13_driver_floor_rejects_575_and_accepts_580(self) -> None:
        torch_13 = SimpleNamespace(version=SimpleNamespace(cuda="13.0"))
        torch_128 = SimpleNamespace(version=SimpleNamespace(cuda="12.8"))

        self.assertEqual(
            is_nvidia_driver_supported_for_torch(torch_13, (575, 88)), (False, 580)
        )
        self.assertEqual(
            is_nvidia_driver_supported_for_torch(torch_13, (580, 88)), (True, 580)
        )
        self.assertEqual(
            is_nvidia_driver_supported_for_torch(torch_128, (570, 0)), (True, 570)
        )
        torch_129 = SimpleNamespace(version=SimpleNamespace(cuda="12.9"))
        self.assertEqual(
            is_nvidia_driver_supported_for_torch(torch_129, (566, 36)), (False, 570)
        )
        self.assertEqual(
            is_nvidia_driver_supported_for_torch(torch_13, None), (True, None)
        )

    def test_worker_rejects_stale_cpu_cache_for_cuda_profile(self) -> None:
        import core.device as device

        class CPUCache:
            name = "CPU"
            has_gpu = False
            ordinal = None
            acceleration_profile = "cpu"
            onnx_provider = "CPUExecutionProvider"
            available_onnx_providers = ("CPUExecutionProvider",)

        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 1,
                get_device_properties=lambda ordinal: SimpleNamespace(
                    name="GPU 0", total_memory=int(12 * 1024**3), uuid="GPU-0000"
                ),
                get_device_capability=lambda ordinal: (9, 0),
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda ordinal: (1, int(12 * 1024**3)),
            ),
        )
        seen_providers: list[object] = []

        class FakeSession:
            def __init__(
                self,
                _model: object,
                providers: object,
                sess_options: object | None = None,
            ) -> None:
                del sess_options
                seen_providers.append(providers)

            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        device.reset_device_runtime_cache()
        with (
            patch.object(device, "get_device_info", return_value=CPUCache()),
            patch.dict(sys.modules, {"torch": fake_torch}),
            patch("onnxruntime.InferenceSession", FakeSession),
        ):
            code = gpu_probe.run_gpu_probe_worker("nvidia-cuda")
        self.assertNotEqual(code, 0)
        self.assertEqual(seen_providers, [])

    def test_worker_transient_prop_selects_gpu0_for_tensor_and_onnx(self) -> None:
        props = {
            0: SimpleNamespace(name="GPU 0", total_memory=int(4 * 1024**3), uuid="GPU-0000"),
            1: SimpleNamespace(name="GPU 1", total_memory=int(12 * 1024**3), uuid="GPU-1111"),
        }
        seen: dict[str, int] = {"prop1_calls": 0}
        tensors: list[str] = []

        class Tensor:
            def __add__(self, _other: object) -> Tensor:
                return self

            def sum(self) -> Tensor:
                return self

            def item(self) -> int:
                return 1

        def properties(ordinal: int) -> object:
            if ordinal == 1:
                seen["prop1_calls"] += 1
                if seen["prop1_calls"] == 1:
                    raise RuntimeError("transient property failure")
            return props[ordinal]

        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 2,
                get_device_properties=properties,
                get_device_capability=lambda ordinal: (9, 0),
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda ordinal: (props[ordinal].total_memory // 2, props[ordinal].total_memory),
            ),
            zeros=lambda _shape, device: tensors.append(device) or Tensor(),
        )
        seen_providers: list[object] = []

        class FakeSession:
            def __init__(
                self,
                _model: object,
                providers: object,
                sess_options: object | None = None,
            ) -> None:
                del sess_options
                seen_providers.append(providers)

            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        import core.device as device
        from core.device import get_onnx_execution_providers as real_providers

        seen_infos: list[device.DeviceInfo] = []

        def recording_providers(info: device.DeviceInfo) -> list[device.OnnxProviderSpec]:
            seen_infos.append(info)
            self.assertIn("GPU-0000|0|", device.accelerator_identity())
            return real_providers(info)

        device.reset_device_runtime_cache()
        with (
            patch.dict(sys.modules, {"torch": fake_torch}),
            patch.object(device, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(device, "_detect_onnx_providers", return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True)),
            patch("core.device.get_onnx_execution_providers", side_effect=recording_providers),
            patch("onnxruntime.InferenceSession", FakeSession),
            patch.dict(os.environ, {}, clear=False),
        ):
            code = gpu_probe.run_gpu_probe_worker("nvidia-cuda")

        self.assertEqual(code, 0, f"seen providers: {seen_providers}")
        self.assertEqual(tensors, ["cuda:0"])
        self.assertEqual(
            seen_providers,
            [[("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested", "device_id": "0"})]],
        )
        self.assertTrue(seen_infos, "worker must build providers from consolidated DeviceInfo")
        self.assertEqual(seen["prop1_calls"], 1)
        info = seen_infos[0]
        self.assertEqual(info.name, "GPU 0")
        self.assertEqual(info.device_identity, "GPU-0000")
        self.assertEqual(info.vram_gb, 4.0)
        self.assertEqual(info.ordinal, 0)

    def test_worker_all_properties_unreadable_fails_without_tensor(self) -> None:
        tensors: list[str] = []

        class Tensor:
            def __add__(self, _other: object) -> Tensor:
                return self

            def sum(self) -> Tensor:
                return self

            def item(self) -> int:
                return 1

        def properties(_ordinal: int) -> object:
            raise RuntimeError("all properties unreadable")

        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 2,
                get_device_properties=properties,
                get_device_capability=lambda ordinal: (9, 0),
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda ordinal: (1, 2),
            ),
            zeros=lambda _shape, device: tensors.append(device) or Tensor(),
        )
        with (
            patch.dict(sys.modules, {"torch": fake_torch}),
            patch("core.device._probe_nvml_driver_version", return_value=(580, 0)),
        ):
            code = gpu_probe.run_gpu_probe_worker("nvidia-cuda")

        self.assertEqual(code, gpu_probe.EXIT_CUDA_PROPERTIES_UNREADABLE)
        self.assertEqual(tensors, [])

    def test_worker_reports_driver_floor_from_consolidated_decision(self) -> None:
        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="13.0", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 1,
                get_device_properties=lambda ordinal: SimpleNamespace(
                    name="RTX 4090", total_memory=int(24 * 1024**3), uuid="GPU-0000"
                ),
                get_device_capability=lambda ordinal: (9, 0),
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda ordinal: (1, int(24 * 1024**3)),
            ),
            zeros=lambda _shape, _device: None,
        )
        for available in (True, False):
            with (
                self.subTest(available=available),
                patch.dict(sys.modules, {"torch": fake_torch}),
                patch.object(fake_torch.cuda, "is_available", return_value=available),
                patch("core.device._probe_nvml_driver_version", return_value=(566, 36)),
            ):
                code = gpu_probe.run_gpu_probe_worker("nvidia-cuda")
                self.assertEqual(code, gpu_probe.EXIT_NVIDIA_DRIVER_TOO_OLD)

    def test_worker_restores_profile_env_on_success_and_error(self) -> None:
        class FakeSession:
            def __init__(
                self,
                _model: object,
                providers: object,
                sess_options: object | None = None,
            ) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        for initial_profile in ("cpu", "nvidia-cuda-legacy", None):
            for fail_session in (False, True):
                with self.subTest(initial_profile=initial_profile, fail_session=fail_session):
                    import core.device as device

                    if initial_profile is not None:
                        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = initial_profile
                    else:
                        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
                    device.reset_device_runtime_cache()

                    class _Tensor:
                        def __add__(self, _other: object) -> _Tensor:
                            return self

                        def sum(self) -> _Tensor:
                            return self

                        def item(self) -> int:
                            return 1

                    fake_torch = SimpleNamespace(
                        version=SimpleNamespace(cuda="12.8", hip=None),
                        cuda=SimpleNamespace(
                            is_available=lambda: True,
                            device_count=lambda: 1,
                            get_device_properties=lambda ordinal: SimpleNamespace(
                                name="GPU 0", total_memory=int(12 * 1024**3), uuid="GPU-0000"
                            ),
                            get_device_capability=lambda ordinal: (9, 0),
                            get_arch_list=lambda: ["sm_90"],
                            mem_get_info=lambda ordinal: (1 * 1024**3, int(12 * 1024**3)),
                        ),
                        zeros=lambda _shape, device: _Tensor(),
                    )
                    if fail_session:
                        def failing_device_info() -> object:
                            raise OSError("device info failed")

                        ctx = patch.object(device, "get_device_info", side_effect=failing_device_info)
                    else:
                        ctx = patch("onnxruntime.InferenceSession", FakeSession)
                    with (
                        patch.dict(sys.modules, {"torch": fake_torch}),
                        patch.object(device, "_probe_nvml_driver_version", return_value=(580, 0)),
                        patch.object(device, "_detect_onnx_providers", return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True)),
                        ctx,
                    ):
                        try:
                            if fail_session:
                                with self.assertRaises(OSError):
                                    gpu_probe.run_gpu_probe_worker("nvidia-cuda")
                            else:
                                code = gpu_probe.run_gpu_probe_worker("nvidia-cuda")
                                self.assertEqual(code, 0)
                        finally:
                            self.assertEqual(
                                os.environ.get("MINI_BACKEND_ACCELERATION_PROFILE"), initial_profile
                            )

    def test_probe_uses_selected_ordinal_for_arch_and_tensor(self) -> None:
        props = {
            0: SimpleNamespace(name="GPU 0", total_memory=24 * 1024**3, uuid="GPU-0000"),
            1: SimpleNamespace(name="GPU 1", total_memory=12 * 1024**3, uuid="GPU-1111"),
        }
        capabilities = {0: (7, 5), 1: (9, 0)}
        queried: list[int | None] = []
        devices: list[str] = []

        class Tensor:
            def __add__(self, _other: object) -> Tensor:
                return self

            def sum(self) -> Tensor:
                return self

            def item(self) -> int:
                return 1

        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 2,
                get_device_properties=lambda ordinal: props[ordinal],
                get_device_capability=lambda ordinal: queried.append(ordinal) or capabilities[ordinal],
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda _ordinal: (1, 2),
            ),
            zeros=lambda _shape, device: devices.append(device) or Tensor(),
        )
        for probe_failures in (True, False):
            with self.subTest(probe_failures=probe_failures):
                queried.clear()
                devices.clear()
                with (
                    patch.dict(sys.modules, {"torch": fake_torch}),
                    patch("core.device_vram._probe_nvml_driver_version", return_value=(580, 0)),
                    patch("core.device._probe_nvml_driver_version", return_value=(580, 0)),
                    patch(
                        "core.device_providers.is_torch_cuda_arch_supported",
                        side_effect=self._arch_probe(probe_failures, queried),
                    ),
                    patch(
                        "core.device_providers.is_nvidia_driver_supported_for_torch",
                        return_value=(True, None),
                    ),
                ):
                    code = gpu_probe._run_torch_cuda_probe()

                self.assertIsNone(code)
                self.assertEqual(queried, [0, 1])
                self.assertEqual(devices, ["cuda:1"])

    @staticmethod
    def _arch_probe(fail_first: bool, queried: list[int | None] | None = None):
        def probe(_torch: object, ordinal: int | None) -> tuple[bool, str | None]:
            if queried is not None:
                queried.append(ordinal)
            if fail_first and ordinal == 0:
                return False, "9.0"
            return True, None

        return probe

    def test_probe_preserves_unsupported_arch_exit_for_all_incompatible_gpus(self) -> None:
        props = {0: SimpleNamespace(name="GPU 0", total_memory=4 * 1024**3, uuid="GPU-0000")}
        capabilities = {0: (12, 0)}
        calls: list[str] = []

        class Tensor:
            def __add__(self, _other: object) -> Tensor:
                return self

            def sum(self) -> Tensor:
                return self

            def item(self) -> int:
                return 1

        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.4", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 1,
                get_device_properties=lambda ordinal: props[ordinal],
                get_device_capability=lambda ordinal: capabilities[ordinal],
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda _ordinal: (1, 2),
            ),
            zeros=lambda _shape, device: calls.append(device) or Tensor(),
        )
        with (
            patch.dict(sys.modules, {"torch": fake_torch}),
            patch("core.device._probe_nvml_driver_version", return_value=(580, 0)),
        ):
            code = gpu_probe._run_torch_cuda_probe()

        self.assertEqual(code, gpu_probe.EXIT_CUDA_ARCH_UNSUPPORTED)
        self.assertEqual(calls, [])

    def test_driver_floor_triggers_even_when_torch_cuda_reports_unavailable(self) -> None:
        fake_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="13.0"),
            cuda=SimpleNamespace(is_available=lambda: False),
        )
        with (
            patch.dict(sys.modules, {"torch": fake_torch}),
            patch("core.device_vram._probe_nvml_driver_version", return_value=(566, 36)),
        ):
            code = gpu_probe._run_torch_cuda_probe()

        self.assertEqual(code, gpu_probe.EXIT_NVIDIA_DRIVER_TOO_OLD)

    def test_nvml_driver_probe_initializes_and_shuts_down_nvml(self) -> None:
        import core.device_vram as device_vram

        events: list[str] = []

        def fake_get_driver(buf: object, _size: object) -> int:
            events.append("query")
            buf.value = b"580.88"  # type: ignore[attr-defined]
            return 0

        fake_nvml = SimpleNamespace(
            nvmlInit_v2=lambda: events.append("init") or 0,
            nvmlSystemGetDriverVersion=fake_get_driver,
            nvmlShutdown=lambda: events.append("shutdown") or 0,
        )
        with patch.object(device_vram.ctypes, "CDLL", return_value=fake_nvml):
            version = device_vram._probe_nvml_driver_version()

        self.assertEqual(version, (580, 88))
        self.assertEqual(events, ["init", "query", "shutdown"])

    def test_properties_unreadable_exit_code_preserves_reason(self) -> None:
        completed = subprocess.CompletedProcess(
            args=[], returncode=44,
            stdout='{"reason_code":"cuda_properties_unreadable_to_cpu","detail":"no properties"}',
            stderr="device.torch_properties_failed",
        )
        with patch.object(gpu_probe.subprocess, "run", return_value=completed):
            result = gpu_probe.probe_gpu_runtime("nvidia-cuda")
        self.assertEqual(result.reason_code, "cuda_properties_unreadable_to_cpu")
        self.assertEqual(result.detail, "no properties")

    def test_driver_too_old_exit_code_preserves_reason(self) -> None:
        payload = (
            '{"reason_code": "nvidia_driver_too_old_to_cpu", '
            '"detail": "NVIDIA driver 575.88 is older than required driver 580.", '
            '"driver_version": "575.88", "required_driver": 580}'
        )
        with patch.object(
            gpu_probe.subprocess,
            "run",
            return_value=subprocess.CompletedProcess(
                args=[], returncode=43, stdout=payload, stderr=""
            ),
        ):
            result = gpu_probe.probe_gpu_runtime(
                "nvidia-cuda",
                timeout_seconds=10.0,
                command_override=(sys.executable, "-c", "pass"),
            )

        self.assertFalse(result.ok)
        self.assertEqual(result.reason_code, "nvidia_driver_too_old_to_cpu")
        self.assertIn("575.88", result.detail)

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

    def test_openvino_worker_rejects_absent_plugin_without_confirmed_gpu(self) -> None:
        import core.device as device

        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device, "probe_openvino_targets", return_value=None),
            patch("onnxruntime.InferenceSession") as construct,
        ):
            construct.return_value.get_providers.return_value = [
                "OpenVINOExecutionProvider", "CPUExecutionProvider"
            ]
            code = gpu_probe.run_gpu_probe_worker("intel-openvino")

        self.assertEqual(code, 1)
        construct.assert_not_called()

    def test_fallback_reason_env_is_read_for_cpu_device_info(self) -> None:
        import core.device as device

        with (
            patch.dict(
                os.environ,
                {
                    "MINI_BACKEND_ACCELERATION_PROFILE": "cpu",
                    "KOMA_RUNTIME_FALLBACK_REASON": "cuda_arch_unsupported_to_cpu",
                },
            ),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("CPUExecutionProvider",), False),
            ),
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
        ):
            device.reset_device_runtime_cache()
            try:
                info = device.get_device_info()
            finally:
                device.reset_device_runtime_cache()
        self.assertEqual(info.acceleration_profile, "cpu")
        self.assertEqual(info.fallback_reason, "cuda_arch_unsupported_to_cpu")

    def test_apple_mps_does_not_skip_subprocess(self) -> None:
        import json

        payload = json.dumps(
            {
                "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                "profile": "apple-mps",
                "ordinal": None,
                "dxgi_index": None,
                "device_identity": None,
                "onnx_ok": False,
                "onnx_status": "failed",
                "onnx_provider": None,
                "torch_ok": True,
                "torch_status": "verified",
                "torch_backend": "mps",
                "reason_code": "gpu_probe_onnx_failed_to_cpu",
                "detail": "CoreML unavailable",
                "compute_capability": None,
            }
        )
        completed = subprocess.CompletedProcess(
            args=[], returncode=0, stdout=payload + "\n", stderr=""
        )
        with patch.object(gpu_probe.subprocess, "run", return_value=completed) as run_mock:
            result = gpu_probe.probe_gpu_runtime("apple-mps")

        run_mock.assert_called_once()
        self.assertTrue(result.ok)
        self.assertTrue(result.torch_ok)
        self.assertEqual(result.torch_backend, "mps")
        self.assertFalse(result.onnx_ok)

    def test_worker_rejects_ep_only_announced_falling_back_to_cpu_at_creation(self) -> None:
        import io
        import json
        import core.device as device

        class AnnouncedOnlySession:
            def __init__(self, _model: object, providers: object, sess_options: object | None = None) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        stdout = io.StringIO()
        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device, "_probe_dxgi_adapters", return_value=()),
            patch("onnxruntime.InferenceSession", AnnouncedOnlySession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("windows-directml")

        self.assertEqual(code, 1)
        payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
        self.assertFalse(payload["onnx_ok"])
        self.assertEqual(payload["onnx_status"], "failed")

    def test_worker_rejects_ep_dropped_after_run(self) -> None:
        import io
        import json
        import core.device as device

        class DropAfterRunSession:
            def __init__(self, _model: object, providers: object, sess_options: object | None = None) -> None:
                del providers, sess_options
                self._ran = False

            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"] if self._ran else ["DmlExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                self._ran = True
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        stdout = io.StringIO()
        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device, "_probe_dxgi_adapters", return_value=()),
            patch("onnxruntime.InferenceSession", DropAfterRunSession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("windows-directml")

        self.assertEqual(code, 1)
        payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
        self.assertFalse(payload["onnx_ok"])
        self.assertIn("dropped after Run", payload["detail"])

    def test_worker_rejects_incorrect_conv_output_value(self) -> None:
        import io
        import json
        import numpy as np
        import core.device as device

        class WrongValueSession:
            def __init__(self, _model: object, providers: object, sess_options: object | None = None) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["DmlExecutionProvider"]

            def run(self, _outputs: object, _inputs: dict[str, object]) -> list[object]:
                return [np.zeros((1, 1, 4, 4), dtype=np.float32)]

        stdout = io.StringIO()
        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device, "_probe_dxgi_adapters", return_value=()),
            patch("onnxruntime.InferenceSession", WrongValueSession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("windows-directml")

        self.assertEqual(code, 1)
        payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
        self.assertFalse(payload["onnx_ok"])
        self.assertIn("did not match expected Conv2D", payload["detail"])

    def test_worker_classifies_onnx_unverified_when_ort_lacks_disable_cpu_fallback(self) -> None:
        import io
        import json
        import onnxruntime as ort
        import core.device as device

        class ValidOutputSession:
            def __init__(self, _model: object, providers: object, sess_options: object | None = None) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["DmlExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        stdout = io.StringIO()
        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device, "_probe_dxgi_adapters", return_value=()),
            patch.object(ort, "__version__", "1.14.1"),
            patch("onnxruntime.InferenceSession", ValidOutputSession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("windows-directml")

        self.assertEqual(code, 1)
        payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
        self.assertFalse(payload["onnx_ok"])
        self.assertEqual(payload["onnx_status"], "unverified")
        self.assertEqual(payload["reason_code"], "gpu_probe_unverified_to_cpu")

    def test_probe_rejects_timeout_and_preserves_single_25s_budget(self) -> None:
        with patch.object(
            gpu_probe.subprocess,
            "run",
            side_effect=subprocess.TimeoutExpired(cmd=["python"], timeout=25.0),
        ) as run_mock:
            result = gpu_probe.probe_gpu_runtime("nvidia-cuda")

        run_mock.assert_called_once()
        self.assertEqual(run_mock.call_args.kwargs["timeout"], 25.0)
        self.assertFalse(result.ok)
        self.assertEqual(result.reason_code, "gpu_runtime_probe_failed_to_cpu")
        self.assertIn("timed out", result.detail)

    def test_probe_rejects_invalid_or_cpu_only_child_output(self) -> None:
        import json

        bad_outputs = [
            "",
            "not-json",
            json.dumps({"schema": "wrong", "profile": "nvidia-cuda", "onnx_ok": True}),
            json.dumps(
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "windows-directml",
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "DmlExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                }
            ),
            json.dumps(
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": -1,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "CUDAExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                }
            ),
            json.dumps(
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": True,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "CUDAExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                }
            ),
            json.dumps(
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "CPUExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                }
            ),
            json.dumps(
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": False,
                    "onnx_status": "failed",
                    "onnx_provider": None,
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                }
            ),
            json.dumps(
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": None,
                    "onnx_ok": False,
                    "onnx_status": "failed",
                    "onnx_provider": None,
                    "torch_ok": True,
                    "torch_status": "verified",
                    "torch_backend": "cuda",
                }
            ),
        ]
        for stdout in bad_outputs:
            with self.subTest(stdout=stdout[:80]):
                completed = subprocess.CompletedProcess(
                    args=[], returncode=0, stdout=stdout, stderr=""
                )
                with patch.object(gpu_probe.subprocess, "run", return_value=completed):
                    result = gpu_probe.probe_gpu_runtime("nvidia-cuda")
                self.assertFalse(result.ok)

    def test_worker_torch_only_partial_pass_and_ort_only_partial_pass(self) -> None:
        import io
        import json
        import core.device as device

        synced: list[int] = []

        class _FakeTensor:
            def __init__(self, vals: list[float]) -> None:
                self._vals = vals

            def __mul__(self, factor: float) -> _FakeTensor:
                return _FakeTensor([v * factor for v in self._vals])

            def __add__(self, delta: float) -> _FakeTensor:
                return _FakeTensor([v + delta for v in self._vals])

            def sum(self) -> _FakeTensor:
                return _FakeTensor([sum(self._vals)])

            def item(self) -> float:
                return self._vals[0]

        fake_torch = SimpleNamespace(
            float32="float32",
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: 1,
                get_device_properties=lambda ordinal: SimpleNamespace(
                    name="GPU 0", total_memory=int(12 * 1024**3), uuid="GPU-0000"
                ),
                get_device_capability=lambda ordinal: (9, 0),
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda ordinal: (1, int(12 * 1024**3)),
                synchronize=lambda ordinal: synced.append(ordinal),
            ),
            tensor=lambda values, **_kwargs: _FakeTensor(list(values)),
        )

        # Case 1: Torch-only (ONNX has only CPU)
        stdout_torch = io.StringIO()
        with (
            patch.dict(sys.modules, {"torch": fake_torch}),
            patch.object(device, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(device, "_detect_onnx_providers", return_value=(("CPUExecutionProvider",), False)),
            patch("sys.stdout", stdout_torch),
        ):
            code = gpu_probe.run_gpu_probe_worker("nvidia-cuda")
        self.assertEqual(code, 0)
        self.assertEqual(synced, [0])
        payload_torch = json.loads(stdout_torch.getvalue().strip().splitlines()[-1])
        self.assertTrue(payload_torch["torch_ok"])
        self.assertEqual(payload_torch["torch_backend"], "cuda")
        self.assertFalse(payload_torch["onnx_ok"])

        # Case 2: ORT-only (Torch CUDA unavailable, ONNX CUDA verified)
        class ValidCudaSession:
            def __init__(self, _model: object, providers: object, sess_options: object | None = None) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        broken_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(is_available=lambda: False),
        )
        stdout_ort = io.StringIO()
        with (
            patch.dict(sys.modules, {"torch": broken_torch}),
            patch.object(device, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
            patch("onnxruntime.InferenceSession", ValidCudaSession),
            patch("sys.stdout", stdout_ort),
        ):
            code_ort = gpu_probe.run_gpu_probe_worker("nvidia-cuda")
        self.assertEqual(code_ort, 0)
        payload_ort = json.loads(stdout_ort.getvalue().strip().splitlines()[-1])
        self.assertTrue(payload_ort["onnx_ok"])
        self.assertEqual(payload_ort["onnx_provider"], "CUDAExecutionProvider")
        self.assertFalse(payload_ort["torch_ok"])

    def test_worker_mps_without_coreml_and_coreml_without_mps(self) -> None:
        import io
        import json
        import core.device as device

        mps_synced: list[bool] = []

        class _FakeTensor:
            def __init__(self, vals: list[float]) -> None:
                self._vals = vals

            def __mul__(self, factor: float) -> _FakeTensor:
                return _FakeTensor([v * factor for v in self._vals])

            def __add__(self, delta: float) -> _FakeTensor:
                return _FakeTensor([v + delta for v in self._vals])

            def sum(self) -> _FakeTensor:
                return _FakeTensor([sum(self._vals)])

            def item(self) -> float:
                return self._vals[0]

        mps_torch = SimpleNamespace(
            float32="float32",
            version=SimpleNamespace(cuda=None, hip=None),
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True)),
            mps=SimpleNamespace(synchronize=lambda: mps_synced.append(True)),
            tensor=lambda values, **_kwargs: _FakeTensor(list(values)),
        )

        # MPS works, CoreML unavailable
        stdout_mps = io.StringIO()
        with (
            patch("platform.system", return_value="Darwin"),
            patch.dict(sys.modules, {"torch": mps_torch}),
            patch.object(device, "_detect_onnx_providers", return_value=(("CPUExecutionProvider",), False)),
            patch("sys.stdout", stdout_mps),
        ):
            code_mps = gpu_probe.run_gpu_probe_worker("apple-mps")
        self.assertEqual(code_mps, 0)
        self.assertEqual(mps_synced, [True])
        payload_mps = json.loads(stdout_mps.getvalue().strip().splitlines()[-1])
        self.assertTrue(payload_mps["torch_ok"])
        self.assertEqual(payload_mps["torch_backend"], "mps")
        self.assertFalse(payload_mps["onnx_ok"])

        # CoreML works, MPS unavailable
        class ValidCoreMLSession:
            def __init__(self, _model: object, providers: object, sess_options: object | None = None) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["CoreMLExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        no_mps_torch = SimpleNamespace(
            version=SimpleNamespace(cuda=None, hip=None),
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
        )
        stdout_coreml = io.StringIO()
        with (
            patch("platform.system", return_value="Darwin"),
            patch.dict(sys.modules, {"torch": no_mps_torch}),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("CoreMLExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch("onnxruntime.InferenceSession", ValidCoreMLSession),
            patch("sys.stdout", stdout_coreml),
        ):
            code_coreml = gpu_probe.run_gpu_probe_worker("apple-mps")
        self.assertEqual(code_coreml, 0)
        payload_coreml = json.loads(stdout_coreml.getvalue().strip().splitlines()[-1])
        self.assertFalse(payload_coreml["torch_ok"])
        self.assertTrue(payload_coreml["onnx_ok"])
        self.assertEqual(payload_coreml["onnx_provider"], "CoreMLExecutionProvider")

    def test_worker_tensorrt_degrades_to_cuda_within_single_probe(self) -> None:
        import io
        import json
        import core.device as device

        attempted: list[str] = []

        class TrtFailsCudaPassesSession:
            def __init__(self, _model: object, providers: list[object], sess_options: object | None = None) -> None:
                del sess_options
                first = providers[0]
                name = first[0] if isinstance(first, tuple) else str(first)
                attempted.append(name)
                if name == "TensorrtExecutionProvider":
                    raise RuntimeError("TensorRT nvinfer missing")
                self._name = name

            def get_providers(self) -> list[str]:
                return [self._name]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        broken_torch = SimpleNamespace(
            version=SimpleNamespace(cuda="12.8", hip=None),
            cuda=SimpleNamespace(is_available=lambda: False),
        )
        stdout = io.StringIO()
        with (
            patch.dict(sys.modules, {"torch": broken_torch}),
            patch.object(device, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(
                    ("TensorrtExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"),
                    True,
                ),
            ),
            patch("onnxruntime.InferenceSession", TrtFailsCudaPassesSession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("nvidia-tensorrt")

        self.assertEqual(code, 0)
        self.assertEqual(attempted, ["TensorrtExecutionProvider", "CUDAExecutionProvider"])
        payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
        self.assertTrue(payload["onnx_ok"])
        self.assertEqual(payload["onnx_provider"], "CUDAExecutionProvider")

    def test_probe_rejects_incompatible_unknown_or_whitespace_providers_per_profile(self) -> None:
        import json

        bad_cases: list[tuple[str, dict[str, object]]] = [
            (
                "nvidia-cuda",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "DmlExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "nvidia-cuda",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "FakeExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "nvidia-cuda",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": " CPUExecutionProvider ",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "nvidia-cuda",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": " CUDAExecutionProvider ",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "nvidia-cuda",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "TensorrtExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "nvidia-cuda",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda",
                    "ordinal": 0,
                    "onnx_ok": False,
                    "onnx_status": "failed",
                    "onnx_provider": None,
                    "torch_ok": True,
                    "torch_status": "verified",
                    "torch_backend": "rocm",
                },
            ),
            (
                "nvidia-cuda-legacy",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-cuda-legacy",
                    "ordinal": 0,
                    "dxgi_index": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "CUDAExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "nvidia-tensorrt",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "nvidia-tensorrt",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "OpenVINOExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "amd-rocm",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "amd-rocm",
                    "ordinal": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "CUDAExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "failed",
                    "torch_backend": None,
                },
            ),
            (
                "apple-mps",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "apple-mps",
                    "ordinal": 0,
                    "onnx_ok": False,
                    "onnx_status": "failed",
                    "onnx_provider": None,
                    "torch_ok": True,
                    "torch_status": "verified",
                    "torch_backend": "mps",
                },
            ),
            (
                "intel-openvino",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "intel-openvino",
                    "ordinal": None,
                    "device_identity": None,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "OpenVINOExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                },
            ),
            (
                "windows-directml",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "windows-directml",
                    "ordinal": None,
                    "dxgi_index": 0,
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "DmlExecutionProvider",
                    "torch_ok": True,
                    "torch_status": "verified",
                    "torch_backend": "cuda",
                },
            ),
            (
                "windows-directml",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "windows-directml",
                    "ordinal": None,
                    "dxgi_index": 1,
                    "device_identity": "LUID-1",
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "WebGpuExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                },
            ),
        ]
        for profile, payload in bad_cases:
            with self.subTest(profile=profile, payload=payload):
                completed = subprocess.CompletedProcess(
                    args=[], returncode=0, stdout=json.dumps(payload), stderr=""
                )
                with patch.object(gpu_probe.subprocess, "run", return_value=completed):
                    result = gpu_probe.probe_gpu_runtime(profile)
                self.assertFalse(result.ok)
                self.assertEqual(result.reason_code, "gpu_probe_invalid_output_to_cpu")

    def test_webgpu_winner_clears_directml_dxgi_luid_identity_and_vram_in_child_and_parent(
        self,
    ) -> None:
        import io
        import json
        import core.device as device

        adapter = device.DxgiAdapterInfo(
            index=1,
            name="AMD Radeon RX 6800",
            dedicated_bytes=int(8 * 1024**3),
            shared_bytes=0,
            luid="LUID-1",
        )

        class DmlFailsWebGpuPassesSession:
            def __init__(
                self,
                _model: object,
                providers: list[object],
                sess_options: object | None = None,
            ) -> None:
                del sess_options
                first = providers[0]
                name = first[0] if isinstance(first, tuple) else str(first)
                if name == "DmlExecutionProvider":
                    raise RuntimeError("DirectML init failed")
                self._name = name

            def get_providers(self) -> list[str]:
                return [self._name]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        stdout = io.StringIO()
        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(
                    ("DmlExecutionProvider", "WebGpuExecutionProvider", "CPUExecutionProvider"),
                    False,
                ),
            ),
            patch.object(device, "_probe_dxgi_adapters", return_value=(adapter,)),
            patch("onnxruntime.InferenceSession", DmlFailsWebGpuPassesSession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("windows-directml")

        self.assertEqual(code, 0)
        raw_stdout = stdout.getvalue()
        payload = json.loads(raw_stdout.strip().splitlines()[-1])
        self.assertTrue(payload["onnx_ok"])
        self.assertEqual(payload["onnx_provider"], "WebGpuExecutionProvider")
        self.assertIsNone(payload["dxgi_index"])
        self.assertIsNone(payload["device_identity"])
        self.assertIsNone(payload.get("luid"))
        self.assertIsNone(payload.get("vram_gb"))

        parsed = gpu_probe._validate_success_payload("windows-directml", raw_stdout)
        self.assertTrue(parsed.ok, parsed.detail)
        self.assertIsNone(parsed.dxgi_index)
        self.assertIsNone(parsed.device_identity)

        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "windows-directml"
        device.reset_device_runtime_cache()
        device.set_verified_gpu_capabilities(
            device.VerifiedGpuCapabilities(
                profile="windows-directml",
                onnx_ok=parsed.onnx_ok,
                onnx_provider=parsed.onnx_provider,
                torch_ok=parsed.torch_ok,
                torch_backend=parsed.torch_backend,
                ordinal=parsed.ordinal,
                dxgi_index=parsed.dxgi_index,
                device_identity=parsed.device_identity,
                onnx_status=parsed.onnx_status,
                torch_status=parsed.torch_status,
                reason_code=parsed.reason_code,
            )
        )
        with (
            patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(
                    ("DmlExecutionProvider", "WebGpuExecutionProvider", "CPUExecutionProvider"),
                    False,
                ),
            ),
            patch.object(device, "_probe_dxgi_adapters", return_value=(adapter,)),
        ):
            info = device.get_device_info()

        self.assertEqual(info.onnx_provider, "WebGpuExecutionProvider")
        self.assertEqual(info.name, "Windows GPU (WebGPU)")
        self.assertIsNone(info.dxgi_index)
        self.assertIsNone(info.luid)
        self.assertIsNone(info.device_identity)
        self.assertIsNone(info.vram_gb)

    def test_worker_classifies_onnx_unverified_when_ort_version_missing_or_unparseable(
        self,
    ) -> None:
        import io
        import json
        import onnxruntime as ort
        import core.device as device

        class ValidOutputSession:
            def __init__(
                self,
                _model: object,
                providers: object,
                sess_options: object | None = None,
            ) -> None:
                del providers, sess_options

            def get_providers(self) -> list[str]:
                return ["DmlExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        for bad_version in (None, "", "unknown", "dev"):
            with self.subTest(ort_version=bad_version):
                stdout = io.StringIO()
                with (
                    patch.object(device, "_detect_torch_device", return_value=(False, "CPU", None)),
                    patch.object(
                        device,
                        "_detect_onnx_providers",
                        return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
                    ),
                    patch.object(device, "_probe_dxgi_adapters", return_value=()),
                    patch.object(ort, "__version__", bad_version),
                    patch("onnxruntime.InferenceSession", ValidOutputSession),
                    patch("sys.stdout", stdout),
                ):
                    code = gpu_probe.run_gpu_probe_worker("windows-directml")

                self.assertEqual(code, 1)
                payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
                self.assertFalse(payload["onnx_ok"])
                self.assertEqual(payload["onnx_status"], "unverified")
                self.assertEqual(payload["reason_code"], "gpu_probe_unverified_to_cpu")

    def test_worker_mps_is_available_runtime_error_does_not_block_coreml_probe(self) -> None:
        import io
        import json
        import core.device as device

        created_sessions: list[str] = []

        class ValidCoreMLSession:
            def __init__(
                self,
                _model: object,
                providers: list[object],
                sess_options: object | None = None,
            ) -> None:
                del sess_options
                first = providers[0]
                created_sessions.append(first[0] if isinstance(first, tuple) else str(first))

            def get_providers(self) -> list[str]:
                return ["CoreMLExecutionProvider"]

            def run(self, _outputs: object, inputs: dict[str, object]) -> list[object]:
                return [inputs["X"] * 2.0]  # type: ignore[operator]

        def broken_mps_is_available() -> bool:
            raise RuntimeError("MPS backend initialization failed")

        crashing_mps_torch = SimpleNamespace(
            version=SimpleNamespace(cuda=None, hip=None),
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=broken_mps_is_available)),
        )
        stdout = io.StringIO()
        with (
            patch("platform.system", return_value="Darwin"),
            patch.dict(sys.modules, {"torch": crashing_mps_torch}),
            patch.object(
                device,
                "_detect_onnx_providers",
                return_value=(("CoreMLExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch("onnxruntime.InferenceSession", ValidCoreMLSession),
            patch("sys.stdout", stdout),
        ):
            code = gpu_probe.run_gpu_probe_worker("apple-mps")

        self.assertEqual(code, 0)
        self.assertEqual(created_sessions, ["CoreMLExecutionProvider"])
        payload = json.loads(stdout.getvalue().strip().splitlines()[-1])
        self.assertFalse(payload["torch_ok"])
        self.assertEqual(payload["torch_status"], "failed")
        self.assertTrue(payload["onnx_ok"])
        self.assertEqual(payload["onnx_status"], "verified")
        self.assertEqual(payload["onnx_provider"], "CoreMLExecutionProvider")

    def test_probe_rejects_malformed_openvino_identities_and_inconsistent_directml_luid(
        self,
    ) -> None:
        import json

        bad_cases: list[tuple[str, dict[str, object]]] = [
            (
                "intel-openvino",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "intel-openvino",
                    "ordinal": None,
                    "device_identity": "openvino:GPU.CPU",
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "OpenVINOExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                },
            ),
            (
                "intel-openvino",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "intel-openvino",
                    "ordinal": None,
                    "device_identity": "openvino:GPU.1,CPU",
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "OpenVINOExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                },
            ),
            (
                "intel-openvino",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "intel-openvino",
                    "ordinal": None,
                    "device_identity": "openvino:GPU. 0",
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "OpenVINOExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                },
            ),
            (
                "windows-directml",
                {
                    "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
                    "profile": "windows-directml",
                    "ordinal": None,
                    "dxgi_index": 0,
                    "device_identity": "LUID-A",
                    "luid": "LUID-B",
                    "onnx_ok": True,
                    "onnx_status": "verified",
                    "onnx_provider": "DmlExecutionProvider",
                    "torch_ok": False,
                    "torch_status": "not_applicable",
                    "torch_backend": None,
                },
            ),
        ]
        for profile, payload in bad_cases:
            with self.subTest(profile=profile, identity=payload.get("device_identity")):
                completed = subprocess.CompletedProcess(
                    args=[], returncode=0, stdout=json.dumps(payload), stderr=""
                )
                with patch.object(gpu_probe.subprocess, "run", return_value=completed):
                    result = gpu_probe.probe_gpu_runtime(profile)
                self.assertFalse(result.ok)
                self.assertEqual(result.reason_code, "gpu_probe_invalid_output_to_cpu")

    def test_probe_rejects_overflowing_vram_gb_without_raising(self) -> None:
        import json

        payload = {
            "schema": gpu_probe.PROBE_PAYLOAD_SCHEMA,
            "profile": "nvidia-cuda",
            "ordinal": 0,
            "device_identity": "GPU-0000",
            "vram_gb": 10**400,
            "onnx_ok": True,
            "onnx_status": "verified",
            "onnx_provider": "CUDAExecutionProvider",
            "torch_ok": True,
            "torch_status": "verified",
            "torch_backend": "cuda",
        }
        completed = subprocess.CompletedProcess(
            args=[], returncode=0, stdout=json.dumps(payload), stderr=""
        )
        with patch.object(gpu_probe.subprocess, "run", return_value=completed):
            result = gpu_probe.probe_gpu_runtime("nvidia-cuda")

        self.assertFalse(result.ok)
        self.assertEqual(result.reason_code, "gpu_probe_invalid_output_to_cpu")


if __name__ == "__main__":
    unittest.main()
