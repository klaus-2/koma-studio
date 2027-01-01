from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, ClassVar, Final

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec
from models.detection.base_detector import BaseDetector, TextDetection
from models.detection.bubble.contour_extractor import compute_safe_bubble_interior_bbox
from models.detection.reading_order import panel_first_reading_order
from models.detection.storage import resolve_detection_model_dir
from models.errors import ModelNotInstalledError
from models.onnx_utils import create_session_with_trt_fallback

_INPUT_SIZE: Final[int] = 1152
_IMAGENET_MEAN: Final[NDArray[np.float32]] = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD: Final[NDArray[np.float32]] = np.array([0.229, 0.224, 0.225], dtype=np.float32)
_CLASS_NAMES: Final[tuple[str, ...]] = ("text", "onomatopoeia", "bubble", "panel")
_DEFAULT_THRESHOLDS: Final[dict[str, float]] = {
    "text": 0.25,
    "onomatopoeia": 0.20,
    "bubble": 0.50,
    "panel": 0.50,
}


@dataclass(frozen=True, slots=True)
class KoharuLayoutOutput:
    text_detections: list[TextDetection]
    bubble_bboxes: list[tuple[int, int, int, int]]
    bubble_masks: list[NDArray[np.uint8]]
    panel_bboxes: list[tuple[int, int, int, int]]


def _sigmoid(x: NDArray[np.float32]) -> NDArray[np.float32]:
    clipped = np.clip(x, -60.0, 60.0)
    return (1.0 / (1.0 + np.exp(-clipped))).astype(np.float32)


def _nms_boxes(
    boxes: list[tuple[int, int, int, int]],
    scores: list[float],
    iou_threshold: float,
) -> list[int]:
    if not boxes:
        return []
    arr = np.asarray(boxes, dtype=np.float32)
    x1, y1, x2, y2 = arr[:, 0], arr[:, 1], arr[:, 2], arr[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = np.argsort(np.asarray(scores, dtype=np.float32))[::-1]
    keep: list[int] = []
    while order.size > 0:
        idx = int(order[0])
        keep.append(idx)
        if order.size == 1:
            break
        rest = order[1:]
        xx1 = np.maximum(x1[idx], x1[rest])
        yy1 = np.maximum(y1[idx], y1[rest])
        xx2 = np.minimum(x2[idx], x2[rest])
        yy2 = np.minimum(y2[idx], y2[rest])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        union = np.maximum(1e-6, areas[idx] + areas[rest] - inter)
        iou = inter / union
        order = rest[iou <= iou_threshold]
    return keep


def decode_koharu_layout_outputs(
    dets: NDArray[np.float32],
    labels: NDArray[np.float32],
    masks: NDArray[np.float32] | None,
    *,
    img_w: int,
    img_h: int,
    confidence_threshold: float | None = None,
    nms_threshold: float = 0.5,
    model_key: str = "koharu_layout_highres",
) -> KoharuLayoutOutput:
    det_arr = np.asarray(dets, dtype=np.float32)
    if det_arr.ndim == 3:
        det_arr = det_arr[0]
    lbl_arr = np.asarray(labels, dtype=np.float32)
    if lbl_arr.ndim == 3:
        lbl_arr = lbl_arr[0]
    mask_arr = None if masks is None else np.asarray(masks, dtype=np.float32)
    if mask_arr is not None and mask_arr.ndim == 4:
        mask_arr = mask_arr[0]

    probs = _sigmoid(lbl_arr[:, :4])
    by_class_boxes: dict[str, list[tuple[int, int, int, int]]] = {c: [] for c in _CLASS_NAMES}
    by_class_scores: dict[str, list[float]] = {c: [] for c in _CLASS_NAMES}
    by_class_masks: dict[str, list[NDArray[np.uint8]]] = {c: [] for c in _CLASS_NAMES}

    for q_idx in range(det_arr.shape[0]):
        class_idx = int(np.argmax(probs[q_idx]))
        score = float(probs[q_idx, class_idx])
        cname = _CLASS_NAMES[class_idx]
        thresh = confidence_threshold if confidence_threshold is not None else _DEFAULT_THRESHOLDS[cname]
        if score < thresh:
            continue
        cx, cy, w, h = (float(v) for v in det_arr[q_idx])
        x1 = max(0, min(img_w - 1, round((cx - 0.5 * w) * img_w)))
        y1 = max(0, min(img_h - 1, round((cy - 0.5 * h) * img_h)))
        x2 = max(x1 + 1, min(img_w, round((cx + 0.5 * w) * img_w)))
        y2 = max(y1 + 1, min(img_h, round((cy + 0.5 * h) * img_h)))
        by_class_boxes[cname].append((x1, y1, x2, y2))
        by_class_scores[cname].append(score)
        if mask_arr is not None and q_idx < mask_arr.shape[0]:
            resized_mask = cv2.resize(
                mask_arr[q_idx],
                (img_w, img_h),
                interpolation=cv2.INTER_LINEAR,
            )
            by_class_masks[cname].append((resized_mask > 0.0).astype(np.uint8) * 255)
        else:
            empty_mask = np.zeros((img_h, img_w), dtype=np.uint8)
            empty_mask[y1:y2, x1:x2] = 255
            by_class_masks[cname].append(empty_mask)

    kept_text: list[TextDetection] = []
    for cname in ("text", "onomatopoeia"):
        boxes = by_class_boxes[cname]
        scores = by_class_scores[cname]
        for idx in _nms_boxes(boxes, scores, nms_threshold):
            is_sfx = cname == "onomatopoeia"
            kept_text.append(
                TextDetection(
                    bbox=boxes[idx],
                    score=scores[idx],
                    label="sfx" if is_sfx else "text",
                    source="model",
                    model_key=model_key,
                    structural_type="sfx" if is_sfx else None,
                    structural_confidence=scores[idx] if is_sfx else None,
                    structural_source=model_key if is_sfx else None,
                )
            )

    bubble_keep = _nms_boxes(by_class_boxes["bubble"], by_class_scores["bubble"], nms_threshold)
    bubble_bboxes = [by_class_boxes["bubble"][i] for i in bubble_keep]
    bubble_masks = [by_class_masks["bubble"][i] for i in bubble_keep]

    if kept_text and bubble_bboxes:
        all_text_boxes = [d.bbox for d in kept_text]
        enriched: list[TextDetection] = []
        for idx, det in enumerate(kept_text):
            tx1, ty1, tx2, ty2 = det.bbox
            best_bubble: tuple[int, int, int, int] | None = None
            best_mask: NDArray[np.uint8] | None = None
            best_iou = 0.0
            for b_box, b_mask in zip(bubble_bboxes, bubble_masks, strict=True):
                bx1, by1, bx2, by2 = b_box
                if tx1 >= bx1 and ty1 >= by1 and tx2 <= bx2 and ty2 <= by2:
                    best_bubble = b_box
                    best_mask = (
                        b_mask[by1:by2, bx1:bx2]
                        if b_mask.shape[0] >= by2 and b_mask.shape[1] >= bx2
                        else None
                    )
                    break
                inter = max(0, min(tx2, bx2) - max(tx1, bx1)) * max(
                    0, min(ty2, by2) - max(ty1, by1)
                )
                union = max(
                    1,
                    (tx2 - tx1) * (ty2 - ty1) + (bx2 - bx1) * (by2 - by1) - inter,
                )
                iou = inter / union
                if iou >= 0.2 and iou > best_iou:
                    best_iou = iou
                    best_bubble = b_box
                    best_mask = (
                        b_mask[by1:by2, bx1:bx2]
                        if b_mask.shape[0] >= by2 and b_mask.shape[1] >= bx2
                        else None
                    )
            if best_bubble is not None:
                peers = [box for j, box in enumerate(all_text_boxes) if j != idx]
                safe_bubble = compute_safe_bubble_interior_bbox(
                    best_bubble, det.bbox, best_mask, peer_text_boxes=peers
                )
                if safe_bubble is not None:
                    enriched.append(
                        TextDetection(
                            bbox=det.bbox,
                            score=det.score,
                            label="text_bubble" if det.label == "text" else det.label,
                            source=det.source,
                            model_key=det.model_key,
                            foreground_rgb=det.foreground_rgb,
                            structural_type=det.structural_type,
                            structural_confidence=det.structural_confidence,
                            structural_source=det.structural_source,
                            matched_reference_image=det.matched_reference_image,
                            bubble_bbox=safe_bubble,
                        )
                    )
                    continue
            enriched.append(det)
        kept_text = enriched

    panel_keep = _nms_boxes(by_class_boxes["panel"], by_class_scores["panel"], nms_threshold)
    panel_bboxes = [by_class_boxes["panel"][i] for i in panel_keep]

    if kept_text and panel_bboxes:
        order = panel_first_reading_order(
            [d.bbox for d in kept_text],
            panel_bboxes,
        )
        kept_text = [kept_text[i] for i in order]

    return KoharuLayoutOutput(
        text_detections=kept_text,
        bubble_bboxes=bubble_bboxes,
        bubble_masks=bubble_masks,
        panel_bboxes=panel_bboxes,
    )


class KoharuLayoutHighresDetector(BaseDetector):
    key: ClassVar[str] = "koharu_layout_highres"
    name: ClassVar[str] = "Koharu Layout HighRes (RF-DETR Seg)"

    def __init__(
        self,
        *,
        confidence_threshold: float | None = None,
        nms_threshold: float | None = None,
        providers: Sequence[OnnxProviderSpec] = ("CPUExecutionProvider",),
    ) -> None:
        self._conf = confidence_threshold
        self._nms = 0.5 if nms_threshold is None else nms_threshold
        self._providers = tuple(providers)
        self._session: Any = None
        self.last_layout: KoharuLayoutOutput | None = None

    def _ensure_session(self) -> Any:
        if self._session is not None:
            return self._session
        model_dir = resolve_detection_model_dir(self.key)
        model_path = None if model_dir is None else model_dir / "rfdetr-seg-2xlarge.onnx"
        if model_path is None or not model_path.is_file():
            raise ModelNotInstalledError(
                f"Detection model '{self.key}' weights are not installed."
            )
        self._session = create_session_with_trt_fallback(
            str(model_path),
            self._providers,
        )
        return self._session

    def detect_layout(self, image: Image.Image) -> KoharuLayoutOutput:
        raise_if_cancelled()
        session = self._ensure_session()
        img_w, img_h = image.size
        resized = image.convert("RGB").resize((_INPUT_SIZE, _INPUT_SIZE), Image.Resampling.BILINEAR)
        arr = np.asarray(resized, dtype=np.float32) * np.float32(1.0 / 255.0)
        arr = (arr - _IMAGENET_MEAN) / _IMAGENET_STD
        tensor = np.ascontiguousarray(arr.transpose(2, 0, 1)[np.newaxis])
        raise_if_cancelled()
        input_name = session.get_inputs()[0].name
        outputs = session.run(None, {input_name: tensor})
        dets = np.asarray(outputs[0], dtype=np.float32)
        labels = np.asarray(outputs[1], dtype=np.float32)
        masks = np.asarray(outputs[2], dtype=np.float32) if len(outputs) >= 3 else None
        layout = decode_koharu_layout_outputs(
            dets,
            labels,
            masks,
            img_w=img_w,
            img_h=img_h,
            confidence_threshold=self._conf,
            nms_threshold=self._nms,
            model_key=self.key,
        )
        self.last_layout = layout
        return layout

    def _detect(self, image: Image.Image) -> list[TextDetection]:
        return self.detect_layout(image).text_detections
