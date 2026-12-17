"""Text-detection seeding shared by POST /ocr and the batch Recognize Text
stage. Owns the detector lifecycle and the detection-to-seed adaptation."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
import logging

from PIL import Image

from core.cancellation import (
    ExecutionCancelledError,
    is_current_execution_cancelled,
)
from core.device import release_gpu_memory
from core.languages import normalize_language_code
from models.detection.base_detector import TextDetection
from models.detection.factory import get_detector
from models.detection.slicing import SliceParams, iter_slice_bounds
from models.errors import InvalidModelOutputError
from models.ocr.hibi_geometry import HibiLine, detect_hibi_bubbles, merge_hibi_lines
from models.ocr.hibi_native import (
    WINRT_MAX_DIMENSION,
    NativeOcrInputLimitError,
    NativeOcrLanguageUnavailableError,
    NativeOcrUnavailableError,
    TesseractOcrAdapter,
    WinRTOcrAdapter,
    recognize_local_with_fallback,
)
from models.ocr.script_router import HIBI_GLOBAL_MODEL_ID
from pipelines.batch.records import (
    DetectionRecord,
    OCRSeed,
    StageSource,
    normalize_bbox,
    normalize_stage_source,
)
from services.device_fallback import should_skip_gpu_release

logger = logging.getLogger(__name__)

_STRUCTURED_SLICE_PARAMS = SliceParams(
    height_to_width_ratio_threshold=2.0,
    target_slice_ratio=1.5,
    overlap_height_ratio=0.5,
)
_RTL_LANGUAGES = frozenset({"ja", "zh", "zh-cn", "zh-tw"})
_BLANK_EXTREMA_DELTA = 4

type DetectSeedsFn = Callable[..., Awaitable[list[OCRSeed]]]


def is_hibi_global_model(model_key: str | None) -> bool:
    """Return True strictly for the opt-in ``hibi_global`` composite OCR mode."""
    return (model_key or "").strip().lower() == HIBI_GLOBAL_MODEL_ID


def _raise_if_seed_cancelled(cancellation_event: asyncio.Event | None) -> None:
    if is_current_execution_cancelled() or (
        cancellation_event is not None and cancellation_event.is_set()
    ):
        raise ExecutionCancelledError("Execution cancelled by client.")


def _is_blank_image(image: Image.Image) -> bool:
    """Return True when the page has no meaningful tonal contrast (blank/uniform)."""
    if image.width <= 0 or image.height <= 0:
        return True
    gray = image.convert("L")
    extrema = gray.getextrema()
    if (
        isinstance(extrema, tuple)
        and len(extrema) == 2
        and isinstance(extrema[0], (int, float))
        and isinstance(extrema[1], (int, float))
    ):
        return (extrema[1] - extrema[0]) < _BLANK_EXTREMA_DELTA
    return False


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
    return [
        OCRSeed(
            id=f"hibi-bubble-{x1}-{y1}-{x2}-{y2}",
            bbox=[x1, y1, x2, y2],
            source="model",
            detector_model_key=HIBI_GLOBAL_MODEL_ID,
        )
        for x1, y1, x2, y2 in detect_hibi_bubbles(image, rtl=rtl)
    ]


def hibi_structured_text_seeds(
    image: Image.Image,
    lines: Sequence[HibiLine],
    *,
    rtl: bool = False,
) -> list[OCRSeed]:
    """Group real structured page lines into stable orphan text seeds."""
    if not lines:
        return []
    blocks = merge_hibi_lines([], lines, image.size, discover=True, rtl=rtl)
    seeds: list[OCRSeed] = []
    for block in blocks:
        if not block.text.strip():
            continue
        seeds.append(
            OCRSeed(
                id=block.region.id,
                bbox=list(block.region.bbox),
                source="model",
                detector_model_key=HIBI_GLOBAL_MODEL_ID,
            )
        )
    return seeds


async def discover_structured_page_lines(
    image: Image.Image,
    *,
    language: str = "auto",
    cancellation_event: asyncio.Event | None = None,
) -> list[HibiLine]:
    """Obtain real local structured page lines without calling any remote service.

    Returns an empty list on blank pages or when no local structured adapter is
    available for the requested language — never fabricating synthetic boxes.
    """
    _raise_if_seed_cancelled(cancellation_event)
    if await asyncio.to_thread(_is_blank_image, image):
        return []

    winrt = WinRTOcrAdapter()
    tesseract = TesseractOcrAdapter()
    if not winrt.is_available() and not tesseract.is_available():
        return []

    width, height = image.size
    use_slices = height > WINRT_MAX_DIMENSION or (
        height > 4_000 and height / max(1, width) > 2.0
    )
    bands = (
        list(iter_slice_bounds(height, width, _STRUCTURED_SLICE_PARAMS))
        if use_slices
        else [(0, height)]
    )

    lines: list[HibiLine] = []
    try:
        for start, end in bands:
            _raise_if_seed_cancelled(cancellation_event)
            if end - start > WINRT_MAX_DIMENSION or width > WINRT_MAX_DIMENSION:
                continue
            band = image if (start == 0 and end == height) else image.crop((0, start, width, end))
            try:
                structured = await recognize_local_with_fallback(
                    band,
                    language=language,
                    winrt_adapter=winrt,
                    tesseract_adapter=tesseract,
                )
            except (ExecutionCancelledError, asyncio.CancelledError):
                raise
            except (
                NativeOcrUnavailableError,
                NativeOcrLanguageUnavailableError,
                NativeOcrInputLimitError,
                TimeoutError,
                OSError,
            ) as exc:
                logger.debug(
                    "hibi_global.structured_page_unavailable",
                    extra={"language": language, "error": str(exc)},
                )
                return []
            finally:
                if band is not image:
                    band.close()
            _raise_if_seed_cancelled(cancellation_event)
            lines.extend(
                structured.to_hibi_lines(
                    crop=(0, start, width, end),
                    image_size=(width, height),
                )
            )
    finally:
        tesseract.release()
    return lines


async def resolve_ocr_seeds(
    image: Image.Image,
    *,
    model_key: str | None,
    language: str,
    has_gpu: bool,
    default_detection_model: str,
    explicit_seeds: Sequence[OCRSeed] | None = None,
    detector_already_ran: bool = False,
    cancellation_event: asyncio.Event | None = None,
    detect_fn: DetectSeedsFn | None = None,
) -> list[OCRSeed]:
    """Shared OCR seed resolution for POST /ocr and /pipeline/batch.

    1. Explicit non-empty seeds are always preserved verbatim (protects manual
       selection and user-edited regions).
    2. When seeds are empty, runs the existing text detector at most once
       (unless ``detector_already_ran`` is True) and propagates detector errors.
    3. Only ``hibi_global`` may recover empty detector output via Hibi bubble
       geometry and then real structured page lines (never fabricating boxes
       on blank pages).
    """
    if explicit_seeds:
        return list(explicit_seeds)

    _raise_if_seed_cancelled(cancellation_event)
    active_detect = detect_fn if detect_fn is not None else detect_text_seeds
    if not detector_already_ran:
        detected = await active_detect(
            image, has_gpu=has_gpu, model_key=default_detection_model
        )
        if detected:
            return list(detected)

    if not is_hibi_global_model(model_key):
        return []

    _raise_if_seed_cancelled(cancellation_event)
    normalized_lang = normalize_language_code(language, default="auto", allow_auto=True).lower()
    rtl = normalized_lang in _RTL_LANGUAGES

    bubbles = await asyncio.to_thread(hibi_bubble_seeds, image, rtl=rtl)
    if bubbles:
        return bubbles

    _raise_if_seed_cancelled(cancellation_event)
    lines = await discover_structured_page_lines(
        image,
        language=normalized_lang,
        cancellation_event=cancellation_event,
    )
    _raise_if_seed_cancelled(cancellation_event)
    if not lines:
        return []
    return await asyncio.to_thread(hibi_structured_text_seeds, image, lines, rtl=rtl)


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
