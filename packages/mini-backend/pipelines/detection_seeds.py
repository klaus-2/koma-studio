"""Text-detection seeding shared by POST /ocr and the batch Recognize Text
stage. Owns the detector lifecycle and the detection-to-seed adaptation."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass

from PIL import Image

from core.device import release_gpu_memory
from models.detection.base_detector import TextDetection
from models.detection.factory import get_detector
from models.errors import InvalidModelOutputError
from pipelines.batch.records import (
    DetectionRecord,
    OCRSeed,
    StageSource,
    normalize_bbox,
    normalize_stage_source,
)
from services.device_fallback import should_skip_gpu_release


@dataclass(frozen=True, slots=True)
class DetectorFields:
    bbox: list[int]
    source: StageSource
    model_key: str


def normalize_detector_fields(
    det: object, fallback_model: str
) -> DetectorFields | None:
    bbox = normalize_bbox(getattr(det, "bbox", None))
    if bbox is None:
        return None
    return DetectorFields(
        bbox=list(bbox),
        source=normalize_stage_source(getattr(det, "source", "model")),
        model_key=str(getattr(det, "model_key", "") or fallback_model),
    )


async def run_text_detector(
    image: Image.Image, *, has_gpu: bool, model_key: str
) -> Sequence[TextDetection]:
    detector = await asyncio.to_thread(
        get_detector, task="text", has_gpu=has_gpu, model_key=model_key
    )
    try:
        return await detector.detect(image)
    finally:
        if not should_skip_gpu_release():
            release_gpu_memory()


async def detect_text_seeds(
    image: Image.Image, *, has_gpu: bool, model_key: str
) -> list[OCRSeed]:
    """Resolve the text detector, run one detection pass, and map the
    detections onto OCR seeds — the shared empty-seeds path of POST /ocr
    and the batch Recognize Text stage."""
    detections = await run_text_detector(image, has_gpu=has_gpu, model_key=model_key)
    seeds: list[OCRSeed] = []
    rejected = 0
    for index, det in enumerate(detections, start=1):
        fields = normalize_detector_fields(det, model_key)
        if fields is None:
            rejected += 1
            continue
        seeds.append(
            OCRSeed(
                id=f"det-{index}",
                bbox=fields.bbox,
                source=fields.source,
                detector_model_key=fields.model_key,
            )
        )
    if detections and not seeds:
        raise InvalidModelOutputError(
            f"Text detector returned {rejected} detection(s) with no usable bbox"
        )
    return seeds


def hibi_bubble_seeds(image: Image.Image, *, rtl: bool = False) -> list[OCRSeed]:
    """Discover page crops only for the opt-in Hibi OCR path."""
    from models.ocr.hibi_geometry import detect_hibi_bubbles

    return [
        OCRSeed(
            id=f"hibi-bubble-{x1}-{y1}-{x2}-{y2}",
            bbox=[x1, y1, x2, y2],
            source="model",
            detector_model_key="hibi_global",
        )
        for x1, y1, x2, y2 in detect_hibi_bubbles(image, rtl=rtl)
    ]


def ocr_seeds_from_detections(
    detections: Sequence[DetectionRecord], default_model: str
) -> list[OCRSeed]:
    return [
        OCRSeed(
            id=det["id"],
            bbox=list(det["bbox"]),
            source=det["source"],
            detector_model_key=det["model_key"] or default_model,
        )
        for det in detections
    ]
