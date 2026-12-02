from __future__ import annotations

from pathlib import Path
from typing import Sequence

import numpy as np
import onnxruntime as ort
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec, get_device_info, get_onnx_execution_providers
from models.onnx_utils import create_session_with_trt_fallback
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import LazyRuntime, ModelFilesMissingError, build_result, missing_files
from models.ocr.manga_ocr_mobile.storage import (
    MANGA_OCR_MOBILE_FILES,
    MANGA_OCR_MOBILE_MODEL_ID,
    resolve_manga_ocr_mobile_model_dir,
)


class MangaOcrMobileEngine(BaseOCR):
    key = MANGA_OCR_MOBILE_MODEL_ID
    name = "Manga OCR Mobile (ONNX)"
    batch_size = 8

    def __init__(
        self,
        *,
        providers: Sequence[OnnxProviderSpec] | None = None,
        model_dir: str | Path | None = None,
    ) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_manga_ocr_mobile_model_dir()
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for manga_ocr_mobile.")
        self.model_dir = resolved
        self.providers = list(providers) if providers else get_onnx_execution_providers(get_device_info())
        self._runtime: LazyRuntime[tuple[ort.InferenceSession, ort.InferenceSession, ort.InferenceSession, list[str]]] = LazyRuntime(
            self._load_runtime
        )

    def _load_runtime(self) -> tuple[ort.InferenceSession, ort.InferenceSession, ort.InferenceSession, list[str]]:
        missing = missing_files(self.model_dir, MANGA_OCR_MOBILE_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)
        enc = create_session_with_trt_fallback(str(self.model_dir / "encoder.onnx"), self.providers)
        dec_init = create_session_with_trt_fallback(str(self.model_dir / "decoder_init.onnx"), self.providers)
        dec_step = create_session_with_trt_fallback(str(self.model_dir / "decoder_step.onnx"), self.providers)
        vocab = (self.model_dir / "vocab.txt").read_text(encoding="utf-8").splitlines()
        return enc, dec_init, dec_step, vocab

    def _decode_crop(self, crop: Image.Image) -> str:
        enc, dec_init, dec_step, vocab = self._runtime.get()
        img = crop.convert("RGB").resize((224, 224), Image.Resampling.BILINEAR)
        x = (np.asarray(img, dtype=np.float32) / 255.0 - 0.5) / 0.5
        pixel_values = x.transpose(2, 0, 1)[None]
        enc_in = enc.get_inputs()[0].name
        enc_hidden = enc.run(None, {enc_in: pixel_values})[0]

        bos_id = 2
        eos_id = 3
        init_inputs = {inp.name: enc_hidden if "enc" in inp.name or inp.name == "encoder_hidden_states" else np.array([[bos_id]], dtype=np.int64) for inp in dec_init.get_inputs()}
        out = dec_init.run(None, init_inputs)
        logits = out[0][0, -1]
        past = out[1:]

        tokens: list[int] = []
        step_input_names = [inp.name for inp in dec_step.get_inputs()]
        for _ in range(128):
            raise_if_cancelled()
            nxt = int(np.argmax(logits))
            if nxt == eos_id:
                break
            tokens.append(nxt)
            feed: dict[str, np.ndarray] = {}
            past_iter = iter(past)
            for name in step_input_names:
                if "input_ids" in name:
                    feed[name] = np.array([[nxt]], dtype=np.int64)
                elif "enc" in name or name == "encoder_hidden_states":
                    feed[name] = enc_hidden
                else:
                    feed[name] = next(past_iter)
            out = dec_step.run(None, feed)
            logits = out[0][0, -1]
            past = out[1:]

        chars = [
            vocab[idx]
            for idx in tokens
            if 0 <= idx < len(vocab) and not (vocab[idx].startswith("[") and vocab[idx].endswith("]"))
        ]
        return "".join(chars).replace(" ", "")

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "ja",
    ) -> list[OCRTextResult]:
        _ = language
        rgb = image.convert("RGB")
        results: list[OCRTextResult] = []
        for region in regions:
            raise_if_cancelled()
            x1, y1, x2, y2 = region.bbox
            crop = rgb.crop((max(0, x1), max(0, y1), min(rgb.width, x2), min(rgb.height, y2)))
            if crop.width <= 0 or crop.height <= 0:
                results.append(OCRTextResult.empty(region, model_key=self.key))
                continue
            text = self._decode_crop(crop).strip()
            results.append(build_result(region, text, 0.90 if text else 0.0, self.key))
        return results

    def release(self) -> None:
        self._runtime = LazyRuntime(self._load_runtime)
