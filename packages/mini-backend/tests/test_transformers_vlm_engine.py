from __future__ import annotations

from pathlib import Path
import sys
import unittest

from PIL import Image


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.ocr.transformers_vlm.engine import TransformersVlmOcrEngine


class _RecordingProcessor:
    def __init__(self, *, has_chat_template: bool) -> None:
        self.calls: list[dict[str, object]] = []
        self.template_calls: list[object] = []
        self.tokenizer = object()
        self.chat_template: str | None = "template" if has_chat_template else None

    def apply_chat_template(self, conversation, *, tokenize, add_generation_prompt):  # noqa: ANN001
        self.template_calls.append(conversation)
        return "rendered-template"

    def __call__(self, *, images, return_tensors, text=None, padding=None):  # noqa: ANN001
        self.calls.append(
            {
                "text": text,
                "images": images,
                "return_tensors": return_tensors,
                "padding": padding,
            },
        )
        return {"input_ids": [[1, 2, 3]]}


class TransformersVlmEngineTests(unittest.TestCase):
    def test_got_ocr2_uses_image_only_inputs_without_prompt_text(self) -> None:
        # GOT-OCR2's processor renders its own prompt: the profile routes it to
        # image-only inputs (text=None), never through the chat template.
        engine = TransformersVlmOcrEngine(
            key="got_ocr2",
            name="GOT OCR2",
            model_dir=".",
        )
        processor = _RecordingProcessor(has_chat_template=True)

        payload = engine._build_inputs(
            processor,
            Image.new("RGB", (12, 12), "white"),
            "OCR this image",
        )

        self.assertEqual(payload["input_ids"], [[1, 2, 3]])
        self.assertEqual(len(processor.calls), 1)
        self.assertIsNone(processor.calls[0]["text"])
        self.assertEqual(processor.template_calls, [])

    def test_generic_engine_uses_chat_template_when_available(self) -> None:
        engine = TransformersVlmOcrEngine(
            key="rolmocr",
            name="RolmOCR",
            model_dir=".",
        )
        processor = _RecordingProcessor(has_chat_template=True)

        engine._build_inputs(
            processor,
            Image.new("RGB", (12, 12), "white"),
            "Read the text",
        )

        self.assertEqual(len(processor.template_calls), 1)
        self.assertEqual(len(processor.calls), 1)
        self.assertEqual(processor.calls[0]["text"], ["rendered-template"])
        self.assertEqual(processor.calls[0]["padding"], True)

    def test_processor_without_chat_template_gets_plain_text_prompt(self) -> None:
        engine = TransformersVlmOcrEngine(
            key="qwen2_5_vl_3b",
            name="Qwen2.5 VL 3B",
            model_dir=".",
        )
        processor = _RecordingProcessor(has_chat_template=False)

        engine._build_inputs(
            processor,
            Image.new("RGB", (12, 12), "white"),
            "Read the text",
        )

        self.assertEqual(processor.template_calls, [])
        self.assertEqual(len(processor.calls), 1)
        self.assertEqual(processor.calls[0]["text"], "Read the text")

    def test_load_runtime_respects_ordinal_on_worker_thread_and_cpu_mps_overrides(self) -> None:
        import tempfile
        import threading
        import types
        from unittest.mock import patch
        from core.device import DeviceInfo

        class _FakeModel:
            def __init__(self) -> None:
                self.device: str | None = None

            def to(self, device: str) -> _FakeModel:
                self.device = device
                return self

            def eval(self) -> _FakeModel:
                return self

        with tempfile.TemporaryDirectory() as tmp:
            # 1. Ordinal 1 respected inside a worker thread, mem_get_info queried on ordinal 1.
            queried_ordinals: list[int] = []
            fake_cuda_torch = types.SimpleNamespace(
                float16="fp16",
                float32="fp32",
                version=types.SimpleNamespace(cuda="12.4", hip=None),
                cuda=types.SimpleNamespace(
                    is_available=lambda: True,
                    device_count=lambda: 2,
                    mem_get_info=lambda idx=0: (queried_ordinals.append(idx) or (12 * 1024**3, 16 * 1024**3)),
                ),
            )
            fake_transformers = types.SimpleNamespace(
                AutoProcessor=types.SimpleNamespace(from_pretrained=lambda *_a, **_kw: _RecordingProcessor(has_chat_template=False)),
            )
            cuda_1 = DeviceInfo(
                name="RTX 1",
                has_gpu=True,
                onnx_provider="CUDAExecutionProvider",
                available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
                vram_gb=16.0,
                ordinal=1,
                acceleration_profile="nvidia-cuda",
                torch_gpu_available=True,
                onnx_gpu_available=True,
            )
            result_device: list[str] = []

            def _worker() -> None:
                engine = TransformersVlmOcrEngine(
                    key="got_ocr2",
                    name="GOT OCR2",
                    model_dir=tmp,
                    use_gpu=True,
                    device_info=cuda_1,
                )
                with (
                    patch.dict(sys.modules, {"torch": fake_cuda_torch, "transformers": fake_transformers}),
                    patch.object(engine, "_instantiate_model", return_value=_FakeModel()),
                ):
                    rt = engine._load_runtime()
                    result_device.append(rt.device)

            t = threading.Thread(target=_worker)
            t.start()
            t.join(timeout=5)
            self.assertEqual(result_device, ["cuda:1"])
            self.assertEqual(queried_ordinals, [1])

            # 2. CPU opt-out never touches torch.cuda.is_available().
            def _boom() -> bool:
                raise AssertionError("CUDA must not be probed when use_gpu=False or on MPS")

            fake_no_cuda = types.SimpleNamespace(
                float16="fp16",
                float32="fp32",
                cuda=types.SimpleNamespace(is_available=_boom),
                backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: True)),
            )
            cpu_engine = TransformersVlmOcrEngine(
                key="got_ocr2",
                name="GOT OCR2",
                model_dir=tmp,
                use_gpu=False,
                device_info=cuda_1,
            )
            with (
                patch.dict(sys.modules, {"torch": fake_no_cuda, "transformers": fake_transformers}),
                patch.object(cpu_engine, "_instantiate_model", return_value=_FakeModel()),
            ):
                rt_cpu = cpu_engine._load_runtime()
            self.assertEqual(rt_cpu.device, "cpu")

            # 3. MPS selects "mps" without touching torch.cuda.
            mps_info = DeviceInfo(
                name="Apple Silicon",
                has_gpu=True,
                onnx_provider="CoreMLExecutionProvider",
                available_onnx_providers=("CoreMLExecutionProvider", "CPUExecutionProvider"),
                vram_gb=None,
                acceleration_profile="apple-mps",
                torch_gpu_available=True,
                onnx_gpu_available=True,
            )
            mps_engine = TransformersVlmOcrEngine(
                key="got_ocr2",
                name="GOT OCR2",
                model_dir=tmp,
                use_gpu=True,
                device_info=mps_info,
            )
            with (
                patch.dict(sys.modules, {"torch": fake_no_cuda, "transformers": fake_transformers}),
                patch.object(mps_engine, "_instantiate_model", return_value=_FakeModel()),
            ):
                rt_mps = mps_engine._load_runtime()
            self.assertEqual(rt_mps.device, "mps")


if __name__ == "__main__":
    unittest.main()
