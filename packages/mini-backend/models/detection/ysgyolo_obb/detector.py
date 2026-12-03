from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any, ClassVar, Final

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec
from models.detection.base_detector import BaseDetector, Bbox, TextDetection
from models.detection.storage import resolve_detection_model_dir
from models.errors import ModelNotInstalledError
from models.onnx_utils import create_session_with_trt_fallback

_INPUT_SIZE: Final[int] = 1024


def _nms_aabb(
    boxes: list[Bbox],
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
        order = rest[inter / union <= iou_threshold]
    return keep


def _resolve_input_hw(session: Any, default_size: int = 1600) -> tuple[int, int]:
    try:
        inputs = session.get_inputs()
        if inputs and len(inputs[0].shape) >= 4:
            h, w = inputs[0].shape[2], inputs[0].shape[3]
            if isinstance(h, int) and h > 0 and isinstance(w, int) and w > 0:
                return h, w
    except Exception:  # noqa: BLE001
        pass
    return default_size, default_size


def _is_end2end_session(session: Any) -> bool | None:
    try:
        meta = session.get_modelmeta().custom_metadata_map or {}
        raw = str(meta.get("end2end", "")).strip().lower()
        if raw == "true":
            return True
        if raw == "false":
            return False
    except Exception:  # noqa: BLE001
        pass
    return None


def decode_obb_predictions(
    raw_output: NDArray[np.float32],
    *,
    img_w: int,
    img_h: int,
    input_size: int = _INPUT_SIZE,
    input_w: int | None = None,
    input_h: int | None = None,
    end2end: bool | None = None,
    conf_threshold: float = 0.25,
    nms_threshold: float = 0.45,
    model_key: str = "ysgyolo_obb",
) -> list[TextDetection]:
    arr = np.asarray(raw_output, dtype=np.float32)
    if arr.ndim == 3:
        arr = arr[0]
    if arr.ndim != 2 or arr.shape[0] == 0:
        return []
    if (not end2end) and (
        (arr.shape[0] < arr.shape[1] and arr.shape[0] <= 32 and arr.shape[1] > 32)
        or (arr.shape[1] < 6 and arr.shape[0] >= 6)
    ):
        arr = arr.T
    if arr.shape[1] < 6:
        return []

    eff_w = input_w if input_w is not None and input_w > 0 else input_size
    eff_h = input_h if input_h is not None and input_h > 0 else input_size
    sx = img_w / float(max(1, eff_w))
    sy = img_h / float(max(1, eff_h))

    is_e2e = end2end
    if is_e2e is None and arr.shape[1] == 7:
        col4 = arr[:, 4]
        col5 = arr[:, 5]
        if bool(np.all((col4 >= -1e-3) & (col4 <= 1.0 + 1e-3))) and bool(
            np.all(np.abs(col5 - np.rint(col5)) < 1e-3) and np.any(col5 >= 1.0)
        ):
            is_e2e = True

    num_classes = arr.shape[1] - 5
    candidates: list[Bbox] = []
    scores: list[float] = []

    for row in arr:
        cx, cy, w, h = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        if w <= 0.0 or h <= 0.0:
            continue
        if is_e2e and arr.shape[1] == 7:
            score = float(row[4])
            angle = float(row[6])
        else:
            cls_scores = row[4 : 4 + num_classes]
            score = float(np.max(cls_scores))
            angle = float(row[4 + num_classes])
        if score < conf_threshold:
            continue
        cos_a = abs(math.cos(angle))
        sin_a = abs(math.sin(angle))
        bw = (w * cos_a + h * sin_a) * sx
        bh = (w * sin_a + h * cos_a) * sy
        rcx = cx * sx
        rcy = cy * sy
        x1 = max(0, min(img_w - 1, round(rcx - 0.5 * bw)))
        y1 = max(0, min(img_h - 1, round(rcy - 0.5 * bh)))
        x2 = max(x1 + 1, min(img_w, round(rcx + 0.5 * bw)))
        y2 = max(y1 + 1, min(img_h, round(rcy + 0.5 * bh)))
        candidates.append((x1, y1, x2, y2))
        scores.append(score)

    return [
        TextDetection(
            bbox=candidates[i],
            score=scores[i],
            label="text",
            source="model",
            model_key=model_key,
        )
        for i in _nms_aabb(candidates, scores, nms_threshold)
    ]


class YsgYoloObbDetector(BaseDetector):
    key: ClassVar[str] = "ysgyolo_obb"
    name: ClassVar[str] = "YSGYolo OBB (Rotated + Color CG)"

    def __init__(
        self,
        *,
        confidence_threshold: float | None = None,
        nms_threshold: float | None = None,
        providers: Sequence[OnnxProviderSpec] = ("CPUExecutionProvider",),
    ) -> None:
        self._conf = 0.25 if confidence_threshold is None else confidence_threshold
        self._nms = 0.45 if nms_threshold is None else nms_threshold
        self._providers = tuple(providers)
        self._session: Any = None

    def _ensure_session(self) -> Any:
        if self._session is not None:
            return self._session
        model_dir = resolve_detection_model_dir(self.key)
        model_path = None if model_dir is None else model_dir / "yolo26obb.onnx"
        if model_path is None or not model_path.is_file():
            raise ModelNotInstalledError(
                f"Detection model '{self.key}' weights are not installed."
            )
        self._session = create_session_with_trt_fallback(str(model_path), self._providers)
        return self._session

    def _detect(self, image: Image.Image) -> list[TextDetection]:
        raise_if_cancelled()
        session = self._ensure_session()
        img_w, img_h = image.size
        input_h, input_w = _resolve_input_hw(session)
        resized = image.convert("RGB").resize((input_w, input_h), Image.Resampling.BILINEAR)
        arr = np.asarray(resized, dtype=np.float32) * np.float32(1.0 / 255.0)
        tensor = np.ascontiguousarray(arr.transpose(2, 0, 1)[np.newaxis])
        raise_if_cancelled()
        input_name = session.get_inputs()[0].name
        outputs = session.run(None, {input_name: tensor})
        return decode_obb_predictions(
            np.asarray(outputs[0], dtype=np.float32),
            img_w=img_w,
            img_h=img_h,
            input_w=input_w,
            input_h=input_h,
            end2end=_is_end2end_session(session),
            conf_threshold=self._conf,
            nms_threshold=self._nms,
            model_key=self.key,
        )
