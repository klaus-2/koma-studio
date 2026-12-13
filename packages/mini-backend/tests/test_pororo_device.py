from __future__ import annotations

import importlib
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error


IMPORT_ERROR: Exception | None = None
try:
    import torch
    from core.device import DeviceInfo
    from models.errors import GpuOutOfMemoryError, InferenceError, ModelNotInstalledError
    from models.ocr.pororo_engine import PororoOCREngine
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)


_PORORO_MODULES_WITHOUT_GLOBAL_DEVICE = (
    "models.ocr.pororo.pororo.pororo",
    "models.ocr.pororo.pororo.models.brainOCR._modules",
    "models.ocr.pororo.pororo.models.brainOCR.modules.prediction",
    "models.ocr.pororo.pororo.models.brainOCR.modules.transformation",
    "models.ocr.pororo.pororo.models.brainOCR.modules.basenet",
)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class PororoDeviceTests(unittest.TestCase):
    def test_importing_pororo_modules_never_queries_cuda_or_sets_module_device(self) -> None:
        def _forbid_cuda_check() -> bool:
            raise AssertionError("Pororo import must not call torch.cuda.is_available()")

        with patch.object(torch.cuda, "is_available", side_effect=_forbid_cuda_check):
            for module_name in _PORORO_MODULES_WITHOUT_GLOBAL_DEVICE:
                mod = importlib.import_module(module_name)
                mod = importlib.reload(mod)
                self.assertFalse(
                    hasattr(mod, "device"),
                    f"{module_name} must not define a module-level global device",
                )

    def test_pororo_ocr_propagates_explicit_device_without_querying_cuda(self) -> None:
        from models.ocr.pororo.main import PororoOcr
        from models.ocr.pororo.pororo import pororo as pororo_mod

        loaded_devices: list[torch.device] = []

        class _FakeTaskFactory:
            def __init__(self, task: str, lang: str, model: str | None = None) -> None:
                self.task = task
                self.lang = lang
                self.model = model

            def load(self, device: torch.device) -> object:
                loaded_devices.append(device)
                return object()

        def _forbid_cuda_check() -> bool:
            raise AssertionError("Pororo() must not call torch.cuda.is_available()")

        with (
            patch.object(torch.cuda, "is_available", side_effect=_forbid_cuda_check),
            patch.dict(pororo_mod.SUPPORTED_TASKS, {"ocr": _FakeTaskFactory}),
        ):
            PororoOcr(lang="ko")
            PororoOcr(lang="ko", device="cpu")
            PororoOcr(lang="ko", device="cuda:1")
            PororoOcr(lang="ko", device="mps")

        self.assertEqual(
            loaded_devices,
            [
                torch.device("cpu"),
                torch.device("cpu"),
                torch.device("cuda:1"),
                torch.device("mps"),
            ],
        )

    def test_pororo_engine_respects_cpu_opt_out_and_dml_without_touching_cuda(self) -> None:
        cuda_info = DeviceInfo(
            name="RTX 4090",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=24.0,
            ordinal=0,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        dml_info = DeviceInfo(
            name="AMD RX 6800",
            has_gpu=True,
            onnx_provider="DmlExecutionProvider",
            available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
            vram_gb=16.0,
            ordinal=0,
            acceleration_profile="windows-directml",
            torch_gpu_available=False,
            onnx_gpu_available=True,
        )

        captured_devices: list[object] = []

        class _FakePororoOcr:
            def __init__(self, lang: str = "ko", device: object = None, **_kwargs: object) -> None:
                del lang
                captured_devices.append(device)

            def run_ocr(self, _image: object) -> object:
                return []

            def get_ocr_result(self) -> dict[str, object]:
                return {"description": []}

        def _forbid_cuda_check() -> bool:
            raise AssertionError("CPU/DML Pororo engine must not query torch.cuda.is_available()")

        fake_main = types.SimpleNamespace(PororoOcr=_FakePororoOcr)
        with (
            patch.object(torch.cuda, "is_available", side_effect=_forbid_cuda_check),
            patch.dict(sys.modules, {"models.ocr.pororo.main": fake_main}),
        ):
            PororoOCREngine(language="ko", use_gpu=False, device_info=cuda_info)._ensure_model()
            PororoOCREngine(language="ko", use_gpu=True, device_info=dml_info)._ensure_model()

        self.assertEqual(captured_devices, ["cpu", "cpu"])

    def test_pororo_engine_propagates_cuda_ordinal_hip_and_mps(self) -> None:
        cuda_1 = DeviceInfo(
            name="RTX 1",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=1,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        hip_1 = DeviceInfo(
            name="RX 7900",
            has_gpu=True,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=16.0,
            ordinal=1,
            acceleration_profile="amd-rocm",
            torch_gpu_available=True,
            onnx_gpu_available=False,
        )
        mps_info = DeviceInfo(
            name="Apple M3",
            has_gpu=True,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            ordinal=None,
            acceleration_profile="apple-mps",
            torch_gpu_available=True,
            onnx_gpu_available=False,
        )

        captured_devices: list[object] = []

        class _FakePororoOcr:
            def __init__(self, lang: str = "ko", device: object = None, **_kwargs: object) -> None:
                del lang
                captured_devices.append(device)

            def run_ocr(self, _image: object) -> object:
                return []

            def get_ocr_result(self) -> dict[str, object]:
                return {"description": []}

        fake_main = types.SimpleNamespace(PororoOcr=_FakePororoOcr)

        fake_cuda_torch = types.SimpleNamespace(
            version=types.SimpleNamespace(cuda="12.4", hip=None),
            cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False)),
        )
        fake_hip_torch = types.SimpleNamespace(
            version=types.SimpleNamespace(cuda=None, hip="6.2"),
            cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False)),
        )
        fake_mps_torch = types.SimpleNamespace(
            version=types.SimpleNamespace(cuda=None, hip=None),
            cuda=types.SimpleNamespace(
                is_available=lambda: (_ for _ in ()).throw(AssertionError("MPS must not touch torch.cuda")),
            ),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)),
        )

        with patch.dict(sys.modules, {"models.ocr.pororo.main": fake_main, "torch": fake_cuda_torch}):
            PororoOCREngine(language="ko", use_gpu=True, device_info=cuda_1)._ensure_model()
        with patch.dict(sys.modules, {"models.ocr.pororo.main": fake_main, "torch": fake_hip_torch}):
            PororoOCREngine(language="ko", use_gpu=True, device_info=hip_1)._ensure_model()
        with patch.dict(sys.modules, {"models.ocr.pororo.main": fake_main, "torch": fake_mps_torch}):
            PororoOCREngine(language="ko", use_gpu=True, device_info=mps_info)._ensure_model()

        self.assertEqual(captured_devices, ["cuda:1", "cuda:1", "mps"])

    def test_pororo_engine_maps_missing_weights_only_to_model_not_installed(self) -> None:
        cpu_info = DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="cpu",
        )

        class _MissingWeightsPororoOcr:
            def __init__(self, **_kwargs: object) -> None:
                raise RuntimeError("Pororo OCR models are not installed in the managed local directory.")

        class _DeviceFailurePororoOcr:
            def __init__(self, **_kwargs: object) -> None:
                raise RuntimeError("CUDA out of memory")

        with patch.dict(
            sys.modules,
            {"models.ocr.pororo.main": types.SimpleNamespace(PororoOcr=_MissingWeightsPororoOcr)},
        ):
            with self.assertRaises(ModelNotInstalledError):
                PororoOCREngine(language="ko", use_gpu=False, device_info=cpu_info)._ensure_model()

        with patch.dict(
            sys.modules,
            {"models.ocr.pororo.main": types.SimpleNamespace(PororoOcr=_DeviceFailurePororoOcr)},
        ):
            with self.assertRaises(GpuOutOfMemoryError):
                PororoOCREngine(language="ko", use_gpu=False, device_info=cpu_info)._ensure_model()

        with patch("models.ocr.pororo.main.PororoOcr", side_effect=RuntimeError("CUDA driver not installed")):
            with self.assertRaises(InferenceError):
                PororoOCREngine(device_info=cpu_info)._ensure_model()

    def test_cpu_recognition_and_contrast_retry_do_not_probe_cuda(self) -> None:
        import numpy as np
        from models.ocr.pororo.pororo.models.brainOCR import recognition

        options = {
            "imgW": 32, "imgH": 16, "adjust_contrast": 0.5,
            "batch_size": 1, "n_workers": 0, "contrast_ths": 0.9,
            "device": torch.device("cpu"),
        }
        crop = np.full((16, 32), 128, dtype=np.uint8)
        recognizer = torch.nn.Flatten(1, 2)
        converter = types.SimpleNamespace(decode_greedy=lambda indices, lengths: ["text"])
        with (
            patch.object(torch.cuda, "is_available", side_effect=AssertionError("CUDA query")),
            patch.object(torch.cuda, "current_device", side_effect=AssertionError("CUDA device")),
            patch.object(recognition, "recognizer_predict", wraps=recognition.recognizer_predict) as predict,
        ):
            recognition.get_text([((), crop)], recognizer, converter, options)
        self.assertEqual(predict.call_count, 2)

    def test_tps_and_attention_minimal_forward_on_cpu_never_touches_cuda_and_preserves_dtype(self) -> None:
        from models.ocr.pororo.pororo.models.brainOCR import _modules as legacy_modules
        from models.ocr.pororo.pororo.models.brainOCR.modules.prediction import Attention
        from models.ocr.pororo.pororo.models.brainOCR.modules.transformation import (
            TpsSpatialTransformerNetwork,
        )

        def _forbid_cuda_check() -> bool:
            raise AssertionError("Forward pass on CPU must not query torch.cuda.is_available()")

        with patch.object(torch.cuda, "is_available", side_effect=_forbid_cuda_check):
            for tps_cls in (TpsSpatialTransformerNetwork, legacy_modules.TpsSpatialTransformerNetwork):
                tps = tps_cls(F=20, I_size=(16, 32), I_r_size=(16, 32), I_channel_num=1).eval()
                x = torch.randn(1, 1, 16, 32, dtype=torch.float32)
                with torch.no_grad():
                    out = tps(x)
                self.assertEqual(out.device.type, "cpu")
                self.assertEqual(out.dtype, torch.float32)
                self.assertEqual(tuple(out.shape), (1, 1, 16, 32))

                tps_f64 = tps.double()
                x_f64 = x.double()
                with torch.no_grad():
                    out_f64 = tps_f64(x_f64)
                self.assertEqual(out_f64.device.type, "cpu")
                self.assertEqual(out_f64.dtype, torch.float64)

            attn = Attention(input_size=8, hidden_size=8, num_classes=6).eval()
            batch_h = torch.randn(2, 4, 8, dtype=torch.float32)
            text = torch.zeros((2, 4), dtype=torch.long)
            with torch.no_grad():
                probs_eval = attn(batch_h, text, is_train=False, batch_max_length=3)
                probs_train = attn(batch_h, text, is_train=True, batch_max_length=3)
            self.assertEqual(probs_eval.device.type, "cpu")
            self.assertEqual(probs_eval.dtype, torch.float32)
            self.assertEqual(tuple(probs_eval.shape), (2, 4, 6))
            self.assertEqual(probs_train.device.type, "cpu")
            self.assertEqual(probs_train.dtype, torch.float32)
            self.assertEqual(tuple(probs_train.shape), (2, 4, 6))

            attn_f64 = attn.double()
            with torch.no_grad():
                probs_f64 = attn_f64(batch_h.double(), text, is_train=False, batch_max_length=3)
            self.assertEqual(probs_f64.device.type, "cpu")
            self.assertEqual(probs_f64.dtype, torch.float64)

    def test_cpu_then_cuda_instances_do_not_mix_tensors(self) -> None:
        if not torch.cuda.is_available():
            self.skipTest("CUDA device not available in this test environment")

        from models.ocr.pororo.pororo.models.brainOCR import _modules as legacy_modules
        from models.ocr.pororo.pororo.models.brainOCR.modules.prediction import Attention
        from models.ocr.pororo.pororo.models.brainOCR.modules.transformation import (
            TpsSpatialTransformerNetwork,
        )

        cpu_device = torch.device("cpu")
        cuda_device = torch.device("cuda:0")

        tps_cpu = TpsSpatialTransformerNetwork(F=20, I_size=(16, 32), I_r_size=(16, 32), I_channel_num=1).to(cpu_device).eval()
        tps_cuda = TpsSpatialTransformerNetwork(F=20, I_size=(16, 32), I_r_size=(16, 32), I_channel_num=1).to(cuda_device).eval()
        legacy_cpu = legacy_modules.TpsSpatialTransformerNetwork(F=20, I_size=(16, 32), I_r_size=(16, 32), I_channel_num=1).to(cpu_device).eval()
        legacy_cuda = legacy_modules.TpsSpatialTransformerNetwork(F=20, I_size=(16, 32), I_r_size=(16, 32), I_channel_num=1).to(cuda_device).eval()
        attn_cpu = Attention(input_size=8, hidden_size=8, num_classes=6).to(cpu_device).eval()
        attn_cuda = Attention(input_size=8, hidden_size=8, num_classes=6).to(cuda_device).eval()

        x_cpu = torch.randn(1, 1, 16, 32, device=cpu_device)
        x_cuda = torch.randn(1, 1, 16, 32, device=cuda_device)
        h_cpu = torch.randn(1, 4, 8, device=cpu_device)
        h_cuda = torch.randn(1, 4, 8, device=cuda_device)
        text_cpu = torch.zeros((1, 4), dtype=torch.long, device=cpu_device)
        text_cuda = torch.zeros((1, 4), dtype=torch.long, device=cuda_device)

        with torch.no_grad():
            self.assertEqual(tps_cpu(x_cpu).device, cpu_device)
            self.assertEqual(tps_cuda(x_cuda).device, cuda_device)
            self.assertEqual(legacy_cpu(x_cpu).device, cpu_device)
            self.assertEqual(legacy_cuda(x_cuda).device, cuda_device)
            self.assertEqual(attn_cpu(h_cpu, text_cpu, is_train=False, batch_max_length=3).device, cpu_device)
            self.assertEqual(attn_cuda(h_cuda, text_cuda, is_train=False, batch_max_length=3).device, cuda_device)
            # Re-running CPU after CUDA must still stay purely on CPU.
            self.assertEqual(tps_cpu(x_cpu).device, cpu_device)
            self.assertEqual(attn_cpu(h_cpu, text_cpu, is_train=False, batch_max_length=3).device, cpu_device)


if __name__ == "__main__":
    unittest.main()
