from __future__ import annotations

from pathlib import Path
from typing import Any

from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import release_gpu_memory
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import LazyRuntime, ModelFilesMissingError, RuntimeDependencyMissingError, build_result, missing_files
from models.ocr.hayai.storage import HAYAI_FILES, HAYAI_MODEL_ID, resolve_hayai_model_dir


class HayaiOcrEngine(BaseOCR):
    key = HAYAI_MODEL_ID
    name = "Hayai OCR v2.7 Supernova"
    batch_size = 8

    def __init__(self, *, model_dir: str | Path | None = None, use_gpu: bool = True) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_hayai_model_dir()
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for hayai_ocr_v2_7.")
        self.model_dir = resolved
        self.use_gpu = use_gpu
        self._runtime: LazyRuntime[tuple[Any, Any, Any, str]] = LazyRuntime(self._load_runtime)

    def _load_runtime(self) -> tuple[Any, Any, Any, str]:
        try:
            import torch  # noqa: PLC0415
            from transformers import AutoModel, AutoProcessor  # noqa: PLC0415
        except ImportError as exc:
            raise RuntimeDependencyMissingError(self.key, "torch + transformers") from exc

        missing = missing_files(self.model_dir, HAYAI_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)

        device = "cuda" if (self.use_gpu and torch.cuda.is_available()) else "cpu"
        dtype = torch.float16 if device == "cuda" else torch.float32
        processor = AutoProcessor.from_pretrained(str(self.model_dir), trust_remote_code=True, local_files_only=True)
        model = AutoModel.from_pretrained(
            str(self.model_dir),
            trust_remote_code=True,
            torch_dtype=dtype,
            local_files_only=True,
        ).to(device)
        model.eval()
        return model, processor, torch, device

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "ja",
    ) -> list[OCRTextResult]:
        _ = language
        model, processor, torch, device = self._runtime.get()
        rgb = image.convert("RGB")
        results: list[OCRTextResult] = []
        for region in regions:
            raise_if_cancelled()
            x1, y1, x2, y2 = region.bbox
            crop = rgb.crop((max(0, x1), max(0, y1), min(rgb.width, x2), min(rgb.height, y2)))
            if crop.width <= 0 or crop.height <= 0:
                results.append(OCRTextResult.empty(region, model_key=self.key))
                continue
            inputs = processor(images=crop, return_tensors="pt")
            inputs = {k: (v.to(device) if hasattr(v, "to") else v) for k, v in inputs.items()}
            with torch.inference_mode():
                generated = model.generate(**inputs, max_new_tokens=256)
            text = processor.batch_decode(generated, skip_special_tokens=True)[0].strip()
            results.append(build_result(region, text, 0.96 if text else 0.0, self.key))
        return results

    def release(self) -> None:
        self._runtime = LazyRuntime(self._load_runtime)
        release_gpu_memory(force=True)
