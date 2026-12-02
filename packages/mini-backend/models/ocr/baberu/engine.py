from __future__ import annotations

import json
from pathlib import Path
from typing import Sequence
import unicodedata

import numpy as np
import onnxruntime as ort
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec, get_device_info, get_onnx_execution_providers
from models.onnx_utils import create_session_with_trt_fallback
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import LazyRuntime, ModelFilesMissingError, build_result, missing_files
from models.ocr.baberu.storage import BABERU_FILES, BABERU_MODEL_ID, resolve_baberu_model_dir

_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)
_PAST_NAMES = tuple([f"past_k{i}" for i in range(6)] + [f"past_v{i}" for i in range(6)])


class _BaberuVocab:
    def __init__(self, vocab_path: Path) -> None:
        charset: list[str] = json.loads(vocab_path.read_text(encoding="utf-8"))
        self.id2ch: dict[int, str] = {0: "", 1: "", 2: "", 3: ""}
        for i, ch in enumerate(charset):
            self.id2ch[i + 4] = ch
        self.bos = 1
        self.eos = 2
        self.content_ids = {
            i + 4
            for i, ch in enumerate(charset)
            if len(ch) == 1 and ch not in "ーｰ〜~" and unicodedata.category(ch)[0] in "LN"
        }

    def decode(self, ids: Sequence[int]) -> str:
        return "".join(self.id2ch.get(idx, "") for idx in ids if idx >= 4)


class BaberuOcrEngine(BaseOCR):
    key = BABERU_MODEL_ID
    name = "Baberu OCR v1.2 (ONNX)"
    batch_size = 8

    def __init__(
        self,
        *,
        providers: Sequence[OnnxProviderSpec] | None = None,
        model_dir: str | Path | None = None,
    ) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_baberu_model_dir()
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for baberu_ocr_v1_2.")
        self.model_dir = resolved
        self.providers = list(providers) if providers else get_onnx_execution_providers(get_device_info())
        self._runtime: LazyRuntime[tuple[ort.InferenceSession, ort.InferenceSession, ort.InferenceSession, _BaberuVocab]] = LazyRuntime(
            self._load_runtime
        )

    def _load_runtime(self) -> tuple[ort.InferenceSession, ort.InferenceSession, ort.InferenceSession, _BaberuVocab]:
        missing = missing_files(self.model_dir, BABERU_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)
        vis = create_session_with_trt_fallback(str(self.model_dir / "onnx/vision_int4.onnx"), self.providers)
        pre = create_session_with_trt_fallback(str(self.model_dir / "onnx/decoder_prefill_int8.onnx"), self.providers)
        stp = create_session_with_trt_fallback(str(self.model_dir / "onnx/decoder_step_int8.onnx"), self.providers)
        vocab = _BaberuVocab(self.model_dir / "tokenizer/vocab.json")
        return vis, pre, stp, vocab

    def _decode_crop(self, crop: Image.Image) -> str:
        vis, pre, stp, vocab = self._runtime.get()
        img = crop.convert("RGB").resize((224, 224), Image.Resampling.BICUBIC)
        pixel_values = ((np.asarray(img, dtype=np.float32) / 255.0 - _MEAN) / _STD).transpose(2, 0, 1)[None]
        vision_embeds = vis.run(["vision_embeds"], {"pixel_values": pixel_values})[0]
        out = pre.run(None, {"vision_embeds": vision_embeds, "input_ids": np.array([[vocab.bos]], dtype=np.int64)})
        logits = out[0][0, -1].astype(np.float64)
        present = out[1:]
        seq: list[int] = [vocab.bos]
        toks: list[int] = []
        pos = int(vision_embeds.shape[1]) + 1
        max_new_tokens = 256
        repetition_penalty = 1.2

        for _ in range(max_new_tokens):
            raise_if_cancelled()
            for tid in set(seq):
                score = logits[tid]
                logits[tid] = score * repetition_penalty if score < 0 else score / repetition_penalty
            last = toks[-1] if toks else 0
            cap = 12 if last in vocab.content_ids else (16 if last > 3 else 0)
            if cap:
                run = 0
                for prev in reversed(toks):
                    if prev == last:
                        run += 1
                    else:
                        break
                if run >= cap:
                    logits[last] = -np.inf
            nxt = int(np.argmax(logits))
            if nxt == vocab.eos:
                break
            toks.append(nxt)
            seq.append(nxt)
            if len(toks) >= max_new_tokens:
                break
            feed: dict[str, np.ndarray] = {
                "input_ids": np.array([[nxt]], dtype=np.int64),
                "position_ids": np.array([[pos]], dtype=np.int64),
            }
            feed.update({name: tensor for name, tensor in zip(_PAST_NAMES, present, strict=False)})
            out = stp.run(None, feed)
            logits = out[0][0, -1].astype(np.float64)
            present = out[1:]
            pos += 1
        return vocab.decode(toks)

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "en",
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
            results.append(build_result(region, model_key=self.key, text=text, score=0.92 if text else 0.0))
        return results

    def release(self) -> None:
        self._runtime = LazyRuntime(self._load_runtime)
