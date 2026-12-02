"""Lazily-initialised, thread-safe YuzuMarker font style detector."""

from __future__ import annotations

import logging
import threading

from PIL import Image

from core.device import register_gpu_cache_releaser
from core.models_store import model_is_installed
from models.detection.font_style import YuzuFontStyleDetector
from models.detection.font_style.storage import font_style_runtime_ready
from models.detection.storage import detection_runtime_ready
from models.detection.style_classifier import StyleClassifier8Head
from pipelines.batch.records import DetectionRecord, normalize_bbox

logger = logging.getLogger(__name__)

_detector_lock = threading.Lock()
_detector: YuzuFontStyleDetector | None = None
_style_8head: StyleClassifier8Head | None = None


def get_style_classifier_8head() -> StyleClassifier8Head | None:
    global _style_8head
    if not (
        model_is_installed("style_classifier_8head")
        and detection_runtime_ready("style_classifier_8head")
    ):
        return None
    if _style_8head is None:
        with _detector_lock:
            if _style_8head is None:
                _style_8head = StyleClassifier8Head()
    return _style_8head


def get_font_style_detector() -> YuzuFontStyleDetector | None:
    """Return the shared detector, or None when the model is not bundled."""
    global _detector
    if not font_style_runtime_ready():
        return None
    if _detector is None:
        with _detector_lock:
            if _detector is None:
                _detector = YuzuFontStyleDetector()
    return _detector


@register_gpu_cache_releaser
def clear_font_style_detector() -> None:
    """Drop the shared detector so its ONNX session can be garbage-collected."""
    global _detector, _style_8head
    with _detector_lock:
        _detector = None
        _style_8head = None


def enrich_regions_with_font_style(
    image: Image.Image,
    regions: list[DetectionRecord],
) -> None:
    """Attach ``font_style`` to each region in-place. CPU-bound: call via a thread."""
    detector = get_font_style_detector()
    if detector is None or not regions:
        return
    page_w, page_h = image.size
    crops: list[Image.Image] = []
    targets: list[DetectionRecord] = []
    for region in regions:
        bbox = normalize_bbox(region["bbox"])
        if bbox is None:
            continue
        x1, y1 = max(0, bbox[0]), max(0, bbox[1])
        x2, y2 = min(page_w, bbox[2]), min(page_h, bbox[3])
        if x2 <= x1 or y2 <= y1:
            continue
        crops.append(image.crop((x1, y1, x2, y2)))
        targets.append(region)
    if not crops:
        return
    try:
        predictions = detector.detect(
            crops, original_widths=[page_w] * len(crops), top_k=1
        )
    except Exception:  # noqa: BLE001 — optional enrichment; never fail detection.
        logger.warning("font style enrichment failed", exc_info=True)
        return
    for region, prediction in zip(targets, predictions, strict=True):
        region["font_style"] = dict(prediction.to_dict())

    classifier_8head = get_style_classifier_8head()
    if classifier_8head is not None:
        try:
            style_preds = classifier_8head.classify_crops(crops)
            for region, style_pred in zip(targets, style_preds, strict=True):
                existing = dict(region.get("font_style") or {})
                existing["style_8head"] = style_pred.to_dict()
                region["font_style"] = existing
        except Exception:  # noqa: BLE001 — optional 8-head enrichment
            logger.warning("8-head style classification failed", exc_info=True)
