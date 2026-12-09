from __future__ import annotations

import asyncio
import math
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from io import BytesIO
from typing import Any, Final

import numpy as np
from PIL import Image

from schemas.image_edit import ImageEditModelConfig
from services.image_edit_engine import (
    SegmentWindow,
    letterbox_pad_image,
    letterbox_unpad_image,
    validate_output_image_bytes,
)


class CloudCleanError(RuntimeError):
    pass


class CloudCleanConfigError(CloudCleanError):
    pass


class CloudCleanProviderError(CloudCleanError):
    pass


_MAX_DIRECT_EDGE = 1800
_MAX_DIRECT_PIXELS = 2_800_000
_SEGMENT_HEIGHT = 1400
_SEGMENT_OVERLAP = 160
_CUT_SEARCH_RADIUS = 220
_CUT_SEARCH_STEP = 12
_MAX_CONCURRENT_SEGMENT_CALLS: Final = 2


@dataclass(frozen=True)
class CleanRegion:
    id: str
    bbox: tuple[int, int, int, int]
    source: str
    detector_model_key: str
    score: float
    structural_type: str | None = None
    structural_confidence: float | None = None
    structural_source: str | None = None
    matched_reference_image: str | None = None
    detected_render_mode: str | None = None


def _parse_regions(raw_regions: list[dict[str, Any]] | None) -> list[CleanRegion]:
    parsed: list[CleanRegion] = []
    for item in raw_regions or []:
        if not isinstance(item, dict):
            continue
        raw_bbox = item.get("bbox")
        if not isinstance(raw_bbox, list) or len(raw_bbox) < 4:
            continue
        x1, y1, x2, y2 = (
            int(raw_bbox[0]),
            int(raw_bbox[1]),
            int(raw_bbox[2]),
            int(raw_bbox[3]),
        )
        parsed.append(
            CleanRegion(
                id=str(item.get("id") or f"region-{len(parsed) + 1}"),
                bbox=(x1, y1, x2, y2),
                source=str(item.get("source") or "model"),
                detector_model_key=str(item.get("detector_model_key") or ""),
                score=float(item.get("score") or 0.0),
                structural_type=str(item.get("structural_type") or "").strip() or None,
                structural_confidence=float(item.get("structural_confidence"))
                if item.get("structural_confidence") is not None
                else None,
                structural_source=str(item.get("structural_source") or "").strip()
                or None,
                matched_reference_image=str(
                    item.get("matched_reference_image") or ""
                ).strip()
                or None,
                detected_render_mode=str(item.get("detected_render_mode") or "").strip()
                or None,
            )
        )
    return parsed


def _clip_bbox(
    bbox: tuple[int, int, int, int], width: int, height: int
) -> tuple[int, int, int, int]:
    x1, y1, x2, y2 = bbox
    left = max(0, min(x1, x2))
    top = max(0, min(y1, y2))
    right = min(width, max(x1, x2))
    bottom = min(height, max(y1, y2))
    return left, top, right, bottom


def _region_crosses_cut(region: CleanRegion, cut_y: int) -> bool:
    _, top, _, bottom = region.bbox
    return top < cut_y < bottom


def _should_split_image(image: Image.Image) -> bool:
    width, height = image.size
    return (
        height > _MAX_DIRECT_EDGE
        or width > _MAX_DIRECT_EDGE
        or (width * height) > _MAX_DIRECT_PIXELS
    )


def _score_cut(cut_y: int, target_y: int, regions: list[CleanRegion]) -> float:
    crossings = sum(1 for region in regions if _region_crosses_cut(region, cut_y))
    distance_penalty = abs(cut_y - target_y) / max(1, _CUT_SEARCH_RADIUS)
    return (crossings * 10.0) + distance_penalty


def _choose_cut(
    start_y: int, target_end_y: int, image_height: int, regions: list[CleanRegion]
) -> int:
    min_cut = max(start_y + (_SEGMENT_HEIGHT // 2), target_end_y - _CUT_SEARCH_RADIUS)
    max_cut = min(
        image_height - (_SEGMENT_HEIGHT // 4), target_end_y + _CUT_SEARCH_RADIUS
    )
    if min_cut >= max_cut:
        return target_end_y

    best_cut = target_end_y
    best_score = math.inf
    for candidate in range(min_cut, max_cut + 1, _CUT_SEARCH_STEP):
        score = _score_cut(candidate, target_end_y, regions)
        if score < best_score:
            best_score = score
            best_cut = candidate
    return best_cut


def _plan_segments(
    image: Image.Image, regions: list[CleanRegion]
) -> list[SegmentWindow]:
    _, height = image.size
    if not _should_split_image(image):
        return [SegmentWindow(0, height)]

    windows: list[SegmentWindow] = []
    start_y = 0
    while start_y < height:
        target_end_y = min(height, start_y + _SEGMENT_HEIGHT)
        if target_end_y >= height:
            windows.append(SegmentWindow(start_y, height))
            break

        chosen_end = _choose_cut(start_y, target_end_y, height, regions)
        chosen_end = max(start_y + (_SEGMENT_HEIGHT // 2), min(height, chosen_end))
        windows.append(SegmentWindow(start_y, chosen_end))
        if chosen_end >= height:
            break
        next_start = max(0, chosen_end - _SEGMENT_OVERLAP)
        if next_start <= start_y:
            next_start = chosen_end
        start_y = next_start

    return windows


def _project_regions_to_window(
    regions: list[CleanRegion], window: SegmentWindow, image_width: int
) -> list[dict[str, Any]]:
    projected: list[dict[str, Any]] = []
    for region in regions:
        left, top, right, bottom = _clip_bbox(region.bbox, image_width, window.end_y)
        if bottom <= window.start_y or top >= window.end_y:
            continue
        projected.append(
            {
                "id": region.id,
                "bbox": [
                    left,
                    max(0, top - window.start_y),
                    right,
                    min(window.height, bottom - window.start_y),
                ],
                "source": region.source,
                "detector_model_key": region.detector_model_key,
                "score": region.score,
                "structural_type": region.structural_type,
                "structural_confidence": region.structural_confidence,
                "structural_source": region.structural_source,
                "matched_reference_image": region.matched_reference_image,
                "detected_render_mode": region.detected_render_mode,
            }
        )
    return projected


def _image_to_png_bytes(image: Image.Image) -> bytes:
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _ensure_image_size(
    image: Image.Image, target_width: int, target_height: int
) -> Image.Image:
    if image.size == (target_width, target_height):
        return image
    return image.resize((target_width, target_height), Image.Resampling.LANCZOS)


def _build_segment_alpha(
    width: int, height: int, *, fade_in: int, fade_out: int
) -> Image.Image:
    alpha = np.full(height, 255.0, dtype=np.float32)
    if fade_in > 0:
        rows = min(fade_in, height)
        alpha[:rows] = np.minimum(
            alpha[:rows], np.arange(rows, dtype=np.float32) / fade_in * 255.0
        )
    if fade_out > 0:
        rows = min(fade_out, height)
        tail = np.arange(rows, dtype=np.float32)[::-1] / fade_out * 255.0
        alpha[height - rows :] = np.minimum(alpha[height - rows :], tail)
    column = alpha.astype(np.uint8)
    return Image.fromarray(
        np.repeat(column[:, np.newaxis], width, axis=1), mode="L"
    )


def _compose_segments(
    *,
    original: Image.Image,
    windows: list[SegmentWindow],
    cleaned_segments: list[Image.Image],
) -> bytes:
    composed = original.convert("RGBA").copy()
    width, _ = composed.size

    for index, window in enumerate(windows):
        segment = _ensure_image_size(
            cleaned_segments[index].convert("RGBA"), width, window.height
        )
        fade_in = 0 if index == 0 else min(_SEGMENT_OVERLAP, window.height // 2)
        fade_out = (
            0
            if index == len(windows) - 1
            else min(_SEGMENT_OVERLAP, window.height // 2)
        )
        alpha = _build_segment_alpha(
            width, window.height, fade_in=fade_in, fade_out=fade_out
        )
        composed.paste(segment, (0, window.start_y), alpha)

    buffer = BytesIO()
    composed.convert("RGB").save(buffer, format="PNG")
    return buffer.getvalue()


def _crop_to_png(image: Image.Image, window: SegmentWindow, width: int) -> bytes:
    return _image_to_png_bytes(image.crop((0, window.start_y, width, window.end_y)))


ExecuteCleanCall = Callable[..., Awaitable[bytes]]
BuildUserPrompt = Callable[..., str]


async def _clean_segments(
    *,
    image: Image.Image,
    windows: Sequence[SegmentWindow],
    regions: Sequence[CleanRegion],
    provider: str,
    api_base: str,
    api_key: str | None,
    model_name: str,
    system_prompt: str,
    additional_instructions: str,
    protocol: str | None = None,
    model_config: ImageEditModelConfig | None = None,
    execute_clean_call: ExecuteCleanCall,
    build_user_prompt: BuildUserPrompt,
) -> list[Image.Image]:
    width, _ = image.size
    concurrency = (
        model_config.max_concurrent_segments
        if model_config is not None
        else _MAX_CONCURRENT_SEGMENT_CALLS
    )
    semaphore = asyncio.Semaphore(concurrency)
    use_pad_unpad = (
        model_config is not None and model_config.aspect_ratio_strategy == "pad_unpad"
    )

    async def clean_one(window: SegmentWindow) -> Image.Image:
        async with semaphore:
            seg_crop = await asyncio.to_thread(
                lambda: image.crop((0, window.start_y, width, window.end_y))
            )
            seg_size = seg_crop.size
            crop_box = (0.0, 0.0, 1.0, 1.0)
            send_image = seg_crop
            if use_pad_unpad:
                send_image, crop_box = await asyncio.to_thread(
                    letterbox_pad_image, seg_crop
                )
            crop_bytes = await asyncio.to_thread(_image_to_png_bytes, send_image)
            user_prompt = build_user_prompt(
                regions=_project_regions_to_window(regions, window, width),
                additional_instructions=additional_instructions,
                window=None if len(windows) == 1 else window,
            )
            cleaned_bytes = await execute_clean_call(
                provider=provider,
                api_base=api_base,
                api_key=api_key,
                model_name=model_name,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                image_bytes=crop_bytes,
                protocol=protocol,
                model_config=model_config,
                image_size=send_image.size,
            )

            def _decode_and_restore() -> Image.Image:
                decoded = validate_output_image_bytes(cleaned_bytes)
                return letterbox_unpad_image(decoded, crop_box, seg_size)

            return await asyncio.to_thread(_decode_and_restore)

    return list(await asyncio.gather(*(clean_one(window) for window in windows)))
