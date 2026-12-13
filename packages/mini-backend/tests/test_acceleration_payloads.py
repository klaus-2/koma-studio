from __future__ import annotations

from pathlib import Path
import sys
import unittest


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.device import DeviceInfo, build_device_payload


class DevicePayloadTests(unittest.TestCase):
    def test_build_device_payload_includes_profile_and_capabilities(self) -> None:
        payload = build_device_payload(
            DeviceInfo(
                name="Apple M3 Max",
                has_gpu=True,
                onnx_provider="CoreMLExecutionProvider",
                available_onnx_providers=("CoreMLExecutionProvider", "CPUExecutionProvider"),
                vram_gb=36.0,
                acceleration_profile="apple-mps",
                fallback_reason="coreml_only_for_onnx",
                supported_model_families=("ocr", "translation", "detection"),
            ),
        )

        self.assertEqual(
            payload,
            {
                "name": "Apple M3 Max",
                "has_gpu": True,
                "provider": "CoreMLExecutionProvider",
                "available_providers": ["CoreMLExecutionProvider", "CPUExecutionProvider"],
                "vram_gb": 36.0,
                "profile": "apple-mps",
                "fallback_reason": "coreml_only_for_onnx",
                "supported_model_families": ["ocr", "translation", "detection"],
                "nvidia_cuda_available": False,
                "nvidia_tensorrt_available": False,
                "intel_openvino_available": False,
                "amd_rocm_available": False,
                "windows_directml_available": False,
                "webgpu_available": False,
            },
        )

    def test_payload_emits_active_profile_when_execution_diverges_to_cpu(self) -> None:
        payload = build_device_payload(
            DeviceInfo(
                name="CPU",
                has_gpu=False,
                onnx_provider="CPUExecutionProvider",
                available_onnx_providers=("CPUExecutionProvider",),
                vram_gb=None,
                acceleration_profile="nvidia-cuda",
                fallback_reason="onnx_cuda_provider_unavailable",
                torch_gpu_available=False,
                onnx_gpu_available=False,
            )
        )

        self.assertEqual(payload["profile"], "nvidia-cuda")
        self.assertEqual(payload["active_profile"], "cpu")
        self.assertEqual(payload["provider"], "CPUExecutionProvider")
        self.assertEqual(payload["fallback_reason"], "onnx_cuda_provider_unavailable")
        self.assertIs(payload["torch_gpu_available"], False)
        self.assertIs(payload["onnx_gpu_available"], False)

    def test_payload_emits_active_profile_for_trt_to_cuda_degradation(self) -> None:
        payload = build_device_payload(
            DeviceInfo(
                name="RTX 4070",
                has_gpu=True,
                onnx_provider="CUDAExecutionProvider",
                available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
                vram_gb=12.0,
                acceleration_profile="nvidia-tensorrt",
                fallback_reason="onnx_tensorrt_provider_unavailable",
                torch_gpu_available=True,
                onnx_gpu_available=True,
            )
        )

        self.assertEqual(payload["profile"], "nvidia-tensorrt")
        self.assertEqual(payload["active_profile"], "nvidia-cuda")
        self.assertEqual(payload["provider"], "CUDAExecutionProvider")
        self.assertEqual(payload["fallback_reason"], "onnx_tensorrt_provider_unavailable")
        self.assertIs(payload["torch_gpu_available"], True)
        self.assertIs(payload["onnx_gpu_available"], True)

    def test_payload_exposes_separate_torch_and_onnx_capabilities_for_partial_mps(self) -> None:
        payload = build_device_payload(
            DeviceInfo(
                name="Apple Silicon GPU",
                has_gpu=True,
                onnx_provider="CPUExecutionProvider",
                available_onnx_providers=("CPUExecutionProvider",),
                vram_gb=None,
                acceleration_profile="apple-mps",
                fallback_reason="coreml_only_for_onnx",
                torch_gpu_available=True,
                onnx_gpu_available=False,
            )
        )

        self.assertEqual(payload["profile"], "apple-mps")
        self.assertNotIn("active_profile", payload)
        self.assertEqual(payload["provider"], "CPUExecutionProvider")
        self.assertEqual(payload["fallback_reason"], "coreml_only_for_onnx")
        self.assertIs(payload["torch_gpu_available"], True)
        self.assertIs(payload["onnx_gpu_available"], False)

    def test_payload_sanitizes_stderr_and_paths_in_fallback_reason(self) -> None:
        for unsafe_reason in (
            r"OSError: C:\Users\alice\AppData\Local\koma\cublas64_12.dll missing",
            "Traceback (most recent call last):\nRuntimeError: /home/bob/secret/libcuda.so",
            "CUDA error: out of memory",
            "segfault",
            "secret_token",
        ):
            with self.subTest(unsafe_reason=unsafe_reason):
                payload = build_device_payload(
                    DeviceInfo(
                        name="CPU",
                        has_gpu=False,
                        onnx_provider="CPUExecutionProvider",
                        available_onnx_providers=("CPUExecutionProvider",),
                        vram_gb=None,
                        acceleration_profile="cpu",
                        fallback_reason=unsafe_reason,
                        torch_gpu_available=False,
                        onnx_gpu_available=False,
                    )
                )
                self.assertEqual(payload["fallback_reason"], "gpu_runtime_fallback_to_cpu")


if __name__ == "__main__":
    unittest.main()
