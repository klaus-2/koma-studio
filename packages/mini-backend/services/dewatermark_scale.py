from __future__ import annotations

import cv2
import numpy as np

from core.cancellation import raise_if_cancelled
from schemas.dewatermark import DewatermarkRoiModel
from services.dewatermark_matching import (
    MatchTemplate,
    clipped_gradients,
    score_map,
    to_float_rgb,
)


def _candidates(energy: np.ndarray, pattern: np.ndarray) -> list[DewatermarkRoiModel]:
    height, width = energy.shape
    factor = max(3, round(max(pattern.shape) / 55), round(np.sqrt(energy.size / 36_000)))
    rows, columns = height // factor, width // factor
    if min(rows, columns) < 8:
        return []
    reduced = cv2.resize(energy, (columns, rows), interpolation=cv2.INTER_AREA)
    ranked: list[tuple[float, DewatermarkRoiModel]] = []
    for level in range(-4, 5):
        raise_if_cancelled()
        for stretch in (-2, 0, 2):
            if level == stretch == 0:
                continue
            span = round(pattern.shape[1] * 2 ** (level / 3) / factor)
            depth = round(pattern.shape[0] * 2 ** ((level + stretch) / 3) / factor)
            if min(span, depth) < 8 or span * depth < 135 or span > columns or depth > rows:
                continue
            size = (span, depth)
            small = cv2.resize(pattern, size, interpolation=cv2.INTER_AREA)
            scores = cv2.matchTemplate(reduced, small, cv2.TM_CCOEFF_NORMED)
            mean = cv2.blur(reduced, size, anchor=(0, 0))[: scores.shape[0], : scores.shape[1]]
            scores[mean < 0.008] = -1
            _, peak, _, location = cv2.minMaxLoc(scores)
            if not np.isfinite(peak) or peak < 0.32:
                continue
            area = DewatermarkRoiModel(
                x=round(location[0] * width / columns), y=round(location[1] * height / rows),
                width=round(span * width / columns), height=round(depth * height / rows),
            )
            ranked.append((peak * min(1000, span * depth) ** 0.15, area))
    ranked.sort(key=lambda item: item[0], reverse=True)
    return [area for _, area in ranked[:5]]


def _refine_area(
    energy: np.ndarray, pattern: np.ndarray, area: DewatermarkRoiModel,
) -> DewatermarkRoiModel | None:
    scale = min(1.0, 230 / max(pattern.shape))
    size = (round(pattern.shape[1] * scale), round(pattern.shape[0] * scale))
    if min(size) < 8:
        return None
    reference = cv2.resize(pattern, size, interpolation=cv2.INTER_AREA)
    step_x, step_y = area.width / size[0], area.height / size[1]
    sample = cv2.warpAffine(
        energy, np.asarray([[step_x, 0, area.x], [0, step_y, area.y]], dtype=np.float32), size,
        flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE,
    )
    transform = np.eye(2, 3, dtype=np.float32)
    input_mask = np.ones(sample.shape[:2], dtype=np.uint8)
    criteria = (cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 18, 0.001)
    score = 0.0
    try:
        for kernel in (15, 7, 3):
            raise_if_cancelled()
            score, transform = cv2.findTransformECC(
                reference, sample, transform, cv2.MOTION_AFFINE, criteria, input_mask, kernel,
            )
            if not np.isfinite(transform).all() or max(abs(transform[0, 1]), abs(transform[1, 0])) > 0.1:
                return None
            if max(abs(1 - transform[0, 0]), abs(1 - transform[1, 1])) > 0.2:
                return None
            transform[0, 1] = transform[1, 0] = 0
    except cv2.error as error:
        if error.code != cv2.Error.StsNoConv:
            raise
        return None
    if not np.isfinite(score) or score < 0.5:
        return None
    left = round(area.x + transform[0, 2] * step_x)
    top = round(area.y + transform[1, 2] * step_y)
    right = min(energy.shape[1], left + round(area.width * transform[0, 0]))
    bottom = min(energy.shape[0], top + round(area.height * transform[1, 1]))
    left, top = max(0, left), max(0, top)
    if min(right - left, bottom - top) < 16:
        return None
    return DewatermarkRoiModel(x=left, y=top, width=right - left, height=bottom - top)


def locate_resized_area(
    page: np.ndarray, template: MatchTemplate, min_score: float,
) -> DewatermarkRoiModel | None:
    if min(template.gx.shape) < 32 or template.gx.size > 500_000 or template.is_flat:
        return None
    margin_x, margin_y = round(template.width * 0.07), round(template.height * 0.07)
    core = template.crop(slice(margin_y, -margin_y), slice(margin_x, -margin_x))
    if core.is_flat:
        return None
    energy = cv2.magnitude(*clipped_gradients(to_float_rgb(page)))
    pattern = cv2.magnitude(core.gx, core.gy)
    best: DewatermarkRoiModel | None = None
    best_score = max(0.32, min_score)
    for candidate in _candidates(energy, pattern):
        area = _refine_area(energy, pattern, candidate)
        if area is None:
            continue
        patch = page[area.y : area.y + area.height, area.x : area.x + area.width]
        resized = cv2.resize(patch, (core.width, core.height), interpolation=cv2.INTER_LINEAR)
        padded = cv2.copyMakeBorder(resized, 3, 3, 3, 3, cv2.BORDER_REPLICATE)
        score = float(score_map(padded, core).max())
        if score >= best_score:
            best, best_score = area, score
    if best is None:
        return None
    pad_x = round(margin_x * best.width / core.width) + 2
    pad_y = round(margin_y * best.height / core.height) + 2
    left, top = max(0, best.x - pad_x), max(0, best.y - pad_y)
    right = min(page.shape[1], best.x + best.width + pad_x)
    bottom = min(page.shape[0], best.y + best.height + pad_y)
    return DewatermarkRoiModel(x=left, y=top, width=right - left, height=bottom - top)
