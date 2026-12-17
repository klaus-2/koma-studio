from __future__ import annotations

from collections.abc import Sequence
import math
import statistics
from typing import Final
import unicodedata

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


def text_script_counts(text: str) -> dict[str, int]:
    """Count characters by broad Unicode script family without guessing language."""
    counts = {
        "kana": 0,
        "han": 0,
        "hangul": 0,
        "latin": 0,
        "cyrillic": 0,
        "arabic": 0,
        "thai": 0,
        "digits": 0,
        "other": 0,
    }
    for ch in text:
        if ch.isspace():
            continue
        code = ord(ch)
        if 0x3040 <= code <= 0x30FF or 0x31F0 <= code <= 0x31FF:
            counts["kana"] += 1
        elif 0x4E00 <= code <= 0x9FFF or 0x3400 <= code <= 0x4DBF:
            counts["han"] += 1
        elif 0xAC00 <= code <= 0xD7AF or 0x1100 <= code <= 0x11FF or 0x3130 <= code <= 0x318F:
            counts["hangul"] += 1
        elif 0x0400 <= code <= 0x052F:
            counts["cyrillic"] += 1
        elif 0x0600 <= code <= 0x06FF or 0x0750 <= code <= 0x077F:
            counts["arabic"] += 1
        elif 0x0E00 <= code <= 0x0E7F:
            counts["thai"] += 1
        elif ch.isdigit():
            counts["digits"] += 1
        elif ch.isalpha():
            name = unicodedata.name(ch, "")
            if "LATIN" in name:
                counts["latin"] += 1
            else:
                counts["other"] += 1
        else:
            counts["other"] += 1
    return counts


def _expected_script_from_language(language: str | None) -> str | None:
    if not language:
        return None
    norm = language.strip().lower().replace("_", "-")
    if norm in {"", "auto"}:
        return None
    if norm == "ja":
        return "japanese"
    if norm == "ko":
        return "hangul"
    if norm in {"zh", "zh-cn"}:
        return "hans"
    if norm == "zh-tw":
        return "hant"
    if norm in {"ru", "uk", "bg", "be", "sr", "mk", "kk", "mn"}:
        return "cyrillic"
    if norm in {"ar", "fa", "ur", "ps", "sd", "ug"}:
        return "arabic"
    if norm == "th":
        return "thai"
    if norm in {
        "en", "pt", "pt-br", "es", "fr", "de", "it", "nl", "id", "ms",
        "vi", "tr", "pl", "hu", "fi", "sv", "da", "no", "cs", "sk", "ro",
        "hr", "sl", "et", "lv", "lt", "ca", "gl", "tl", "af", "sw",
    }:
        return "latin"
    return None


def text_matches_expected_script(
    text: str,
    *,
    expected_script: str | None = None,
    expected_language: str | None = None,
) -> bool:
    """Return True when ``text`` contains characters compatible with expected script."""
    cleaned = text.strip()
    if not cleaned:
        return False
    target_script = expected_script or _expected_script_from_language(expected_language)
    if not target_script or target_script == "unknown":
        return True
    counts = text_script_counts(cleaned)
    letters = (
        counts["kana"]
        + counts["han"]
        + counts["hangul"]
        + counts["latin"]
        + counts["cyrillic"]
        + counts["arabic"]
        + counts["thai"]
        + counts["other"]
    )
    if letters == 0:
        # Pure digits / symbols are script-neutral across languages.
        return True
    if target_script == "japanese":
        return (counts["kana"] + counts["han"]) > 0
    if target_script == "hangul":
        return counts["hangul"] > 0
    if target_script in {"hans", "hant"}:
        return counts["han"] > 0
    if target_script == "cyrillic":
        return counts["cyrillic"] > 0
    if target_script == "arabic":
        return counts["arabic"] > 0
    if target_script == "thai":
        return counts["thai"] > 0
    if target_script == "latin":
        return counts["latin"] > 0
    return True


def _readable_quality_rank(
    text: str,
    *,
    expected_script: str | None = None,
    expected_language: str | None = None,
) -> tuple[int, int, int, int]:
    """Scale-independent quality rank for comparing different OCR providers."""
    cleaned = text.strip()
    if not cleaned:
        return (0, 0, 0, 0)
    has_replacement = "\ufffd" in cleaned
    alnum_count = sum(1 for ch in cleaned if ch.isalnum())
    compatible = text_matches_expected_script(
        cleaned, expected_script=expected_script, expected_language=expected_language
    )
    return (
        1,
        1 if compatible else 0,
        0 if has_replacement else 1,
        alnum_count,
    )


def is_better_cross_engine_result(
    candidate_text: str,
    candidate_score: float | None,
    *,
    current_text: str,
    current_score: float | None,
    expected_script: str | None = None,
    expected_language: str | None = None,
    same_engine: bool = False,
) -> bool:
    """Compare OCR outputs without comparing raw scores across incompatible scales."""
    cand_rank = _readable_quality_rank(
        candidate_text,
        expected_script=expected_script,
        expected_language=expected_language,
    )
    curr_rank = _readable_quality_rank(
        current_text,
        expected_script=expected_script,
        expected_language=expected_language,
    )
    if cand_rank[:3] != curr_rank[:3]:
        return cand_rank[:3] > curr_rank[:3]
    if same_engine:
        if (
            candidate_score is not None
            and current_score is not None
            and math.isfinite(candidate_score)
            and math.isfinite(current_score)
            and candidate_score != current_score
        ):
            return candidate_score > current_score
    return cand_rank[3] > curr_rank[3]
