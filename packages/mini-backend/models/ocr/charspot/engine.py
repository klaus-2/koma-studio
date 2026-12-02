from __future__ import annotations

import json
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
from models.ocr.charspot.storage import (
    CHARSPOT_FILES,
    CHARSPOT_MODEL_ID,
    resolve_charspot_model_dir,
)


def _nms_char_boxes(
    boxes: np.ndarray,
    scores: np.ndarray,
    iou_thresh: float = 0.2,
) -> list[int]:
    if len(boxes) == 0:
        return []
    order = np.argsort(-scores)
    kept: list[int] = []
    while order.size > 0:
        idx = int(order[0])
        kept.append(idx)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(boxes[idx, 0], boxes[rest, 0])
        yy1 = np.maximum(boxes[idx, 1], boxes[rest, 1])
        xx2 = np.minimum(boxes[idx, 2], boxes[rest, 2])
        yy2 = np.minimum(boxes[idx, 3], boxes[rest, 3])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        area_i = (boxes[idx, 2] - boxes[idx, 0]) * (boxes[idx, 3] - boxes[idx, 1])
        area_r = (boxes[rest, 2] - boxes[rest, 0]) * (boxes[rest, 3] - boxes[rest, 1])
        iou = inter / np.maximum(1e-6, area_i + area_r - inter)
        order = rest[iou <= iou_thresh]
    return kept


class CharspotOcrEngine(BaseOCR):
    key = CHARSPOT_MODEL_ID
    name = "Manga OCR CharSpot Small (ONNX, NC)"
    batch_size = 8

    def __init__(
        self,
        *,
        providers: Sequence[OnnxProviderSpec] | None = None,
        model_dir: str | Path | None = None,
    ) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_charspot_model_dir()
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for manga_ocr_charspot.")
        self.model_dir = resolved
        self.providers = list(providers) if providers else get_onnx_execution_providers(get_device_info())
        self._runtime: LazyRuntime[tuple[ort.InferenceSession, list[str], dict[str, object]]] = LazyRuntime(
            self._load_runtime
        )

    def _load_runtime(self) -> tuple[ort.InferenceSession, list[str], dict[str, object]]:
        missing = missing_files(self.model_dir, CHARSPOT_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)
        sess_options = ort.SessionOptions()
        sess_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
        session = create_session_with_trt_fallback(
            str(self.model_dir / "model.onnx"),
            self.providers,
            sess_options=sess_options,
        )
        vocab_raw = json.loads((self.model_dir / "vocab.json").read_text(encoding="utf-8"))
        if isinstance(vocab_raw, dict) and isinstance(vocab_raw.get("characters"), list):
            vocab = [str(ch) for ch in vocab_raw["characters"]]
        elif isinstance(vocab_raw, list):
            vocab = [str(ch) for ch in vocab_raw]
        else:
            vocab = [str(vocab_raw[str(i)]) for i in range(len(vocab_raw))]
        cfg = json.loads((self.model_dir / "config.json").read_text(encoding="utf-8"))
        return session, vocab, cfg

    @staticmethod
    def _prepare_charspot_input(
        rgb: Image.Image,
        cfg: dict[str, object],
    ) -> np.ndarray:
        raw_input = cfg.get("input")
        input_cfg = raw_input if isinstance(raw_input, dict) else {}
        cell = max(1, int(input_cfg.get("cell", 16)))
        budget_cells = max(1, int(input_cfg.get("budget_cells", 256)))

        w, h = rgb.size
        scale = min(1.0, ((budget_cells * cell * cell) / float(max(1, w * h))) ** 0.5)
        rw = max(1, int(round(w * scale)))
        rh = max(1, int(round(h * scale)))
        while ((rw + cell - 1) // cell) * ((rh + cell - 1) // cell) > budget_cells and max(rw, rh) > cell:
            scale *= 0.9
            rw = max(1, int(round(w * scale)))
            rh = max(1, int(round(h * scale)))

        resized = rgb if (rw, rh) == (w, h) else rgb.resize((rw, rh), Image.Resampling.BICUBIC)
        pw = max(cell, ((rw + cell - 1) // cell) * cell)
        ph = max(cell, ((rh + cell - 1) // cell) * cell)
        if (pw, ph) == (rw, rh):
            canvas = np.asarray(resized, dtype=np.float32)
        else:
            arr_resized = np.asarray(resized, dtype=np.uint8)
            border_pixels = np.concatenate(
                [arr_resized[0, :], arr_resized[-1, :], arr_resized[:, 0], arr_resized[:, -1]],
                axis=0,
            )
            median_rgb = np.median(border_pixels, axis=0).astype(np.uint8)
            canvas_u8 = np.empty((ph, pw, 3), dtype=np.uint8)
            canvas_u8[:, :] = median_rgb
            canvas_u8[:rh, :rw] = arr_resized
            canvas = canvas_u8.astype(np.float32)
        return np.ascontiguousarray(canvas.transpose(2, 0, 1)[None])

    def _decode_crop(self, crop: Image.Image) -> tuple[str, float]:
        session, vocab, cfg = self._runtime.get()
        rgb = crop.convert("RGB")
        w, h = rgb.size
        arr = self._prepare_charspot_input(rgb, cfg)
        inp_name = session.get_inputs()[0].name
        outputs = session.run(None, {inp_name: arr})
        if len(outputs) >= 4:
            scores_arr = np.asarray(outputs[1]).reshape(-1)
            ids_arr = np.asarray(outputs[2]).reshape(-1)
            order_arr = np.asarray(outputs[3]).reshape(-1)
            chars: list[str] = []
            confs: list[float] = []
            for raw_idx in order_arr:
                idx = int(raw_idx)
                if 0 <= idx < len(ids_arr):
                    cid = int(ids_arr[idx])
                    if 0 <= cid < len(vocab):
                        chars.append(vocab[cid])
                        confs.append(float(scores_arr[idx]) if idx < len(scores_arr) else 0.9)
            return "".join(chars), (float(np.mean(confs)) if confs else 0.0)

        logits = np.asarray(outputs[0])[0]
        if logits.ndim < 3:
            return "", 0.0
        heat = 1.0 / (1.0 + np.exp(-logits[0]))
        ys, xs = np.where(heat >= 0.30)
        if len(ys) == 0:
            return "", 0.0
        scores = heat[ys, xs]
        boxes = np.stack([xs - 1.0, ys - 1.0, xs + 1.0, ys + 1.0], axis=1)
        kept = _nms_char_boxes(boxes, scores, iou_thresh=0.2)
        if not kept:
            return "", 0.0
        vertical = h > w * 1.2
        kept.sort(key=(lambda i: (-xs[i], ys[i])) if vertical else (lambda i: (ys[i], xs[i])))
        cls_map = logits[1:]
        chars = []
        confs = []
        for idx in kept:
            y, x = int(ys[idx]), int(xs[idx])
            if cls_map.shape[0] > 0:
                c_idx = int(np.argmax(cls_map[:, y, x]))
                if c_idx < len(vocab):
                    chars.append(vocab[c_idx])
                    confs.append(float(scores[idx]))
        return "".join(chars), (float(np.mean(confs)) if confs else 0.0)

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
            text, score = self._decode_crop(crop)
            results.append(build_result(region, model_key=self.key, text=text.strip(), score=score))
        return results

    def release(self) -> None:
        self._runtime = LazyRuntime(self._load_runtime)
