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
    if not regions:
        return
    detector = get_font_style_detector()
    classifier_8head = get_style_classifier_8head()
    if detector is None and classifier_8head is None:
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
    if detector is not None:
        try:
            predictions = detector.detect(
                crops, original_widths=[page_w] * len(crops), top_k=1
            )
            for region, prediction in zip(targets, predictions, strict=True):
                region["font_style"] = dict(prediction.to_dict())
        except Exception:  # noqa: BLE001 — optional enrichment; never fail detection.
            logger.warning("font style enrichment failed", exc_info=True)

    if classifier_8head is not None:
        try:
            style_preds = classifier_8head.classify_crops(crops)
            for region, style_pred in zip(targets, style_preds, strict=True):
                existing = dict(region.get("font_style") or {})
                style_dict = style_pred.to_dict()
                existing["style_8head"] = style_dict
                # Populate standard font_style fields when YuzuMarker was absent.
                existing.setdefault("bold", bool(style_dict.get("is_bold", False)))
                existing.setdefault("italic", bool(style_dict.get("is_italic", False)))
                existing.setdefault("has_stroke", bool(style_dict.get("has_stroke", False)))
                existing.setdefault("has_shadow", bool(style_dict.get("has_shadow", False)))
                existing.setdefault("has_glow", bool(style_dict.get("has_glow", False)))
                existing.setdefault("bg_type", style_dict.get("bg_type"))
                if "text_color" not in existing and style_dict.get("text_color") is not None:
                    existing["text_color"] = style_dict["text_color"]
                if "stroke_color" not in existing and style_dict.get("effect_color") is not None:
                    existing["stroke_color"] = style_dict["effect_color"]
                region["font_style"] = existing
        except Exception:  # noqa: BLE001 — optional 8-head enrichment
            logger.warning("8-head style classification failed", exc_info=True)
