from __future__ import annotations

from collections.abc import Sequence
from typing import Any, ClassVar, Final

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec
from models.detection.base_detector import BaseDetector, Bbox, TextDetection
from models.detection.storage import resolve_detection_model_dir
from models.errors import ModelNotInstalledError
from models.geometry import greedy_nms
from models.onnx_utils import create_session_with_trt_fallback

_BLOCK_INPUT_SIZE: Final[int] = 640
_LINE_MAX_SIDE: Final[int] = 960


def _iou(a: Bbox, b: Bbox) -> float:
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = float((ix2 - ix1) * (iy2 - iy1))
    area_a = float(max(1, (a[2] - a[0]) * (a[3] - a[1])))
    area_b = float(max(1, (b[2] - b[0]) * (b[3] - b[1])))
    return inter / max(1e-6, area_a + area_b - inter)


def _contains_center(outer: Bbox, inner: Bbox) -> bool:
    cx = 0.5 * (inner[0] + inner[2])
    cy = 0.5 * (inner[1] + inner[3])
    return outer[0] <= cx <= outer[2] and outer[1] <= cy <= outer[3]


def half_width_trim_boxes(
    block_boxes: Sequence[Bbox],
    line_boxes: Sequence[Bbox],
) -> list[Bbox]:
    if not block_boxes:
        return list(line_boxes)
    if not line_boxes:
        return list(block_boxes)

    assigned: dict[int, list[Bbox]] = {idx: [] for idx in range(len(block_boxes))}
    for line in line_boxes:
        containing = [
            idx for idx, blk in enumerate(block_boxes) if _contains_center(blk, line)
        ]
        if containing:
            best_idx = min(
                containing,
                key=lambda i: (block_boxes[i][2] - block_boxes[i][0])
                * (block_boxes[i][3] - block_boxes[i][1]),
            )
            assigned[best_idx].append(line)
            continue

        best_iou = 0.0
        best_idx = -1
        for idx, blk in enumerate(block_boxes):
            overlap = _iou(blk, line)
            if overlap > best_iou:
                best_iou = overlap
                best_idx = idx
        if best_idx >= 0 and best_iou > 0.05:
            assigned[best_idx].append(line)

    trimmed: list[Bbox] = []
    for idx, (bx1, by1, bx2, by2) in enumerate(block_boxes):
        lines = assigned[idx]
        if not lines:
            trimmed.append((bx1, by1, bx2, by2))
            continue
        ux1 = min(l[0] for l in lines)
        uy1 = min(l[1] for l in lines)
        ux2 = max(l[2] for l in lines)
        uy2 = max(l[3] for l in lines)
        nx1 = round(0.5 * (bx1 + ux1))
        ny1 = round(0.5 * (by1 + uy1))
        nx2 = round(0.5 * (bx2 + ux2))
        ny2 = round(0.5 * (by2 + uy2))
        if nx2 <= nx1:
            nx2 = nx1 + 1
        if ny2 <= ny1:
            ny2 = ny1 + 1
        trimmed.append((nx1, ny1, nx2, ny2))
    return trimmed


def _extract_dbnet_line_boxes(prob_map: NDArray[np.float32], img_w: int, img_h: int) -> list[Bbox]:
    binary = (prob_map > 0.3).astype(np.uint8) * 255
    contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    ph, pw = prob_map.shape[:2]
    sx = img_w / float(max(1, pw))
    sy = img_h / float(max(1, ph))
    boxes: list[Bbox] = []
    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        if w < 2 or h < 2:
            continue
        x1 = max(0, min(img_w - 1, round(x * sx)))
        y1 = max(0, min(img_h - 1, round(y * sy)))
        x2 = max(x1 + 1, min(img_w, round((x + w) * sx)))
        y2 = max(y1 + 1, min(img_h, round((y + h) * sy)))
        boxes.append((x1, y1, x2, y2))
    return boxes


class SplitDetectorCpu(BaseDetector):
    key: ClassVar[str] = "split_detector_cpu"
    name: ClassVar[str] = "Split Detector CPU (Half-Width Trim)"

    def __init__(
        self,
        *,
        confidence_threshold: float | None = None,
        nms_threshold: float | None = None,
        providers: Sequence[OnnxProviderSpec] = ("CPUExecutionProvider",),
    ) -> None:
        del providers
        self._conf = 0.35 if confidence_threshold is None else confidence_threshold
        self._nms = 0.45 if nms_threshold is None else nms_threshold
        self._block_session: Any = None
        self._line_session: Any = None

    def _ensure_sessions(self) -> tuple[Any, Any]:
        if self._block_session is not None and self._line_session is not None:
            return self._block_session, self._line_session
        model_dir = resolve_detection_model_dir(self.key)
        block_path = None if model_dir is None else model_dir / "detector-v4-s_int8.onnx"
        line_path = None if model_dir is None else model_dir / "det" / "manga_det.onnx"
        if block_path is None or not block_path.is_file() or line_path is None or not line_path.is_file():
            raise ModelNotInstalledError(
                f"Detection model '{self.key}' weights are not installed."
            )
        cpu_providers: tuple[OnnxProviderSpec, ...] = ("CPUExecutionProvider",)
        self._block_session = create_session_with_trt_fallback(str(block_path), cpu_providers)
        self._line_session = create_session_with_trt_fallback(str(line_path), cpu_providers)
        return self._block_session, self._line_session

    def _run_block_detector(self, session: Any, image: Image.Image) -> list[tuple[Bbox, float]]:
        img_w, img_h = image.size
        inputs = session.get_inputs()
        input_names = [inp.name for inp in inputs]
        image_input = inputs[0]
        block_h, block_w = _BLOCK_INPUT_SIZE, _BLOCK_INPUT_SIZE
        if len(image_input.shape) >= 4:
            sh, sw = image_input.shape[2], image_input.shape[3]
            if isinstance(sh, int) and sh > 0 and isinstance(sw, int) and sw > 0:
                block_h, block_w = sh, sw

        resized = image.convert("RGB").resize((block_w, block_h), Image.Resampling.BILINEAR)
        arr = np.asarray(resized, dtype=np.float32) * np.float32(1.0 / 255.0)
        needs_orig_sizes = "orig_target_sizes" in input_names

        if needs_orig_sizes:
            tensor = np.ascontiguousarray(arr.transpose(2, 0, 1)[np.newaxis])
            feed: dict[str, Any] = {
                image_input.name: tensor,
                "orig_target_sizes": np.array([[img_w, img_h]], dtype=np.int64),
            }
        else:
            mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
            std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
            tensor = np.ascontiguousarray(((arr - mean) / std).transpose(2, 0, 1)[np.newaxis])
            feed = {image_input.name: tensor}

        outputs = session.run(None, feed)
        results: list[tuple[Bbox, float]] = []

        if len(outputs) >= 3:
            boxes = np.asarray(outputs[1], dtype=np.float32)
            scores = np.asarray(outputs[2], dtype=np.float32)
            if boxes.ndim == 3:
                boxes = boxes[0]
            if scores.ndim == 2:
                scores = scores[0]
            normalized = boxes.size > 0 and float(np.max(boxes)) <= 1.5
            for idx in range(min(boxes.shape[0], scores.shape[0])):
                score = float(scores[idx])
                if score < self._conf:
                    continue
                bx1, by1, bx2, by2 = (float(v) for v in boxes[idx])
                if normalized:
                    bx1 *= img_w
                    by1 *= img_h
                    bx2 *= img_w
                    by2 *= img_h
                x1 = max(0, min(img_w - 1, round(bx1)))
                y1 = max(0, min(img_h - 1, round(by1)))
                x2 = max(x1 + 1, min(img_w, round(bx2)))
                y2 = max(y1 + 1, min(img_h, round(by2)))
                results.append(((x1, y1, x2, y2), score))
            return results

        logits = np.asarray(outputs[0], dtype=np.float32)
        pred_boxes = np.asarray(outputs[1], dtype=np.float32)
        if logits.ndim == 3:
            logits = logits[0]
        if pred_boxes.ndim == 3:
            pred_boxes = pred_boxes[0]
        probs = 1.0 / (1.0 + np.exp(-np.clip(logits, -60.0, 60.0)))
        for idx in range(pred_boxes.shape[0]):
            score = float(np.max(probs[idx]))
            if score < self._conf:
                continue
            cx, cy, w, h = (float(v) for v in pred_boxes[idx])
            x1 = max(0, min(img_w - 1, round((cx - 0.5 * w) * img_w)))
            y1 = max(0, min(img_h - 1, round((cy - 0.5 * h) * img_h)))
            x2 = max(x1 + 1, min(img_w, round((cx + 0.5 * w) * img_w)))
            y2 = max(y1 + 1, min(img_h, round((cy + 0.5 * h) * img_h)))
            results.append(((x1, y1, x2, y2), score))
        return results

    def _run_line_detector(self, session: Any, image: Image.Image) -> list[Bbox]:
        img_w, img_h = image.size
        scale = min(1.0, _LINE_MAX_SIDE / float(max(1, img_w, img_h)))
        rw = max(32, (round(img_w * scale) // 32) * 32)
        rh = max(32, (round(img_h * scale) // 32) * 32)
        resized = image.convert("RGB").resize((rw, rh), Image.Resampling.BILINEAR)
        arr = np.asarray(resized, dtype=np.float32) * np.float32(1.0 / 255.0)
        mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
        std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
        tensor = np.ascontiguousarray(((arr - mean) / std).transpose(2, 0, 1)[np.newaxis])
        input_name = session.get_inputs()[0].name
        outputs = session.run(None, {input_name: tensor})
        prob = np.asarray(outputs[0], dtype=np.float32)
        while prob.ndim > 2:
            prob = prob[0]
        return _extract_dbnet_line_boxes(prob, img_w, img_h)

    def _detect(self, image: Image.Image) -> list[TextDetection]:
        raise_if_cancelled()
        block_sess, line_sess = self._ensure_sessions()
        raise_if_cancelled()
        block_scored = self._run_block_detector(block_sess, image)
        raise_if_cancelled()
        line_boxes = self._run_line_detector(line_sess, image)
        block_boxes = [b for b, _ in block_scored]
        trimmed = half_width_trim_boxes(block_boxes, line_boxes)
        if not trimmed:
            return []
        scores = [s for _, s in block_scored] if len(trimmed) == len(block_scored) else [0.85] * len(trimmed)
        keep = greedy_nms(
            np.asarray(trimmed, dtype=np.float64), np.asarray(scores, dtype=np.float64), self._nms
        )
        return [
            TextDetection(
                bbox=trimmed[index],
                score=scores[index],
                label="text",
                source="model",
                model_key=self.key,
            )
            for index in sorted(keep)
        ]
