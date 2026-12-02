from __future__ import annotations

from collections.abc import Sequence
import statistics
from typing import Final

import cv2
import numpy as np
import numpy.typing as npt

type BBox = tuple[int, int, int, int]
type RgbArray = npt.NDArray[np.uint8]

_FURIGANA_THICKNESS_RATIO: Final = 0.70
_FURIGANA_AREA_RATIO: Final = 0.75
_MAX_VERTICAL_ASPECT: Final = 16.0
_MAX_HORIZONTAL_ASPECT: Final = 8.0
_TAIL_SHORT_SIDE_RATIO: Final = 0.45
_TAIL_MIN_PX: Final = 3
_TAIL_MAX_PX: Final = 24
_TAIL_MAX_AREA_FACTOR: Final = 1.5
_DEFAULT_CONFIDENCE_THRESHOLD: Final = 0.20


def bucket_crops_by_width(
    crops: Sequence[np.ndarray],
    *,
    target_height: int = 48,
    max_batch_size: int = 8,
) -> list[list[int]]:
    if not crops:
        return []
    safe_batch = max(1, max_batch_size)
    indexed: list[tuple[float, int]] = []
    for idx, crop in enumerate(crops):
        h, w = crop.shape[:2]
        norm_w = (w / float(max(1, h))) * float(target_height)
        indexed.append((norm_w, idx))
    indexed.sort(key=lambda item: item[0])

    batches: list[list[int]] = []
    current: list[int] = []
    bucket_anchor = indexed[0][0]
    for norm_w, idx in indexed:
        if current and (len(current) >= safe_batch or norm_w > max(bucket_anchor * 1.6, bucket_anchor + 64.0)):
            batches.append(current)
            current = []
            bucket_anchor = norm_w
        current.append(idx)
    if current:
        batches.append(current)
    return batches


def filter_japanese_furigana(
    line_boxes: Sequence[BBox],
    *,
    vertical: bool,
) -> list[BBox]:
    if len(line_boxes) < 2:
        return list(line_boxes)

    thicknesses: list[float] = []
    areas: list[float] = []
    for x1, y1, x2, y2 in line_boxes:
        w = float(max(1, x2 - x1))
        h = float(max(1, y2 - y1))
        thicknesses.append(w if vertical else h)
        areas.append(w * h)

    med_thick = statistics.median(thicknesses)
    med_area = statistics.median(areas)
    kept: list[BBox] = []
    for box, thick, area in zip(line_boxes, thicknesses, areas, strict=True):
        if thick < _FURIGANA_THICKNESS_RATIO * med_thick and area < _FURIGANA_AREA_RATIO * med_area:
            continue
        kept.append(box)
    return kept or [max(line_boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))]


def split_long_line_gaussian(
    crop_rgb: RgbArray,
    *,
    vertical: bool,
    depth: int = 0,
) -> list[RgbArray]:
    if crop_rgb.size == 0 or depth >= 4:
        return [crop_rgb]
    h, w = crop_rgb.shape[:2]
    aspect = (h / float(max(1, w))) if vertical else (w / float(max(1, h)))
    limit = _MAX_VERTICAL_ASPECT if vertical else _MAX_HORIZONTAL_ASPECT
    main_len = h if vertical else w
    if aspect <= limit or main_len < 32:
        return [crop_rgb]

    gray = cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2GRAY) if crop_rgb.ndim == 3 else crop_rgb
    border = np.concatenate([gray[0, :], gray[-1, :], gray[:, 0], gray[:, -1]])
    ink = (255.0 - gray.astype(np.float32)) if float(np.mean(border)) >= 128.0 else gray.astype(np.float32)
    profile = ink.mean(axis=1 if vertical else 0)
    smoothed = cv2.GaussianBlur(profile.reshape(-1, 1), (1, 11), 0).ravel()

    margin = max(4, int(round(main_len * 0.15)))
    if main_len <= margin * 2 + 2:
        return [crop_rgb]
    split_idx = margin + int(np.argmin(smoothed[margin : main_len - margin]))

    if vertical:
        first, second = crop_rgb[:split_idx, :], crop_rgb[split_idx:, :]
    else:
        first, second = crop_rgb[:, :split_idx], crop_rgb[:, split_idx:]
    return split_long_line_gaussian(first, vertical=vertical, depth=depth + 1) + split_long_line_gaussian(
        second, vertical=vertical, depth=depth + 1
    )


def collect_reading_tail_bbox(
    bbox: BBox,
    image_size: tuple[int, int],
    *,
    vertical: bool,
) -> BBox:
    img_w, img_h = image_size
    x1, y1, x2, y2 = bbox
    w = max(1, x2 - x1)
    h = max(1, y2 - y1)
    short_side = min(w, h)
    ext = max(_TAIL_MIN_PX, min(_TAIL_MAX_PX, int(round(_TAIL_SHORT_SIDE_RATIO * short_side))))

    orig_area = w * h
    if vertical:
        max_new_h = int(orig_area * _TAIL_MAX_AREA_FACTOR // w)
        ny2 = min(img_h, y2 + min(ext, max(0, max_new_h - h)))
        return (x1, y1, x2, max(y2, ny2))
    max_new_w = int(orig_area * _TAIL_MAX_AREA_FACTOR // h)
    nx2 = min(img_w, x2 + min(ext, max(0, max_new_w - w)))
    return (x1, y1, max(x2, nx2), y2)


def should_trigger_confidence_fallback(
    text: str,
    score: float,
    threshold: float = _DEFAULT_CONFIDENCE_THRESHOLD,
) -> bool:
    return (not text.strip()) or float(score) < threshold
