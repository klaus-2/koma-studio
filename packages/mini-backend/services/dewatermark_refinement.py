from __future__ import annotations

from collections.abc import Sequence

import cv2
import numpy as np

from core.cancellation import raise_if_cancelled

_TILE_SIZE = 384
_TILE_MARGIN = 46


def _repeat_interval(signal: np.ndarray) -> int | None:
    reference = signal[:-19]
    energy = float(np.sum(reference * reference))
    if energy < reference.size * 0.0005:
        return None
    scores: list[float] = []
    for offset in range(1, 20):
        shifted = signal[offset : offset + len(reference)]
        correlation = 2 * float(np.sum(reference * shifted)) / (energy + float(np.sum(shifted * shifted)))
        scores.append(correlation)
        if len(scores) >= 3 and scores[-2] >= 0.62 and scores[-2] - max(scores[-3], scores[-1]) >= 0.18:
            return offset - 1
    return None


def _screentone(image: np.ndarray, excluded: np.ndarray | None = None) -> np.ndarray | None:
    height, width = image.shape[:2]
    if min(height, width) < 48 or height * width > 500_000:
        return None
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    detail = np.clip(gray - cv2.GaussianBlur(gray, (0, 0), 1.2), -0.12, 0.12)
    horizontal = _repeat_interval(detail.T)
    if horizontal is None:
        return None
    vertical = _repeat_interval(detail)
    if vertical is None:
        return None
    rows, columns = np.ogrid[:height, :width]
    phase = (rows % vertical) * horizontal + columns % horizontal
    eligible = np.ones_like(gray, dtype=bool) if excluded is None else ~excluded
    weights = eligible.astype(np.float32)
    for iteration in range(4):
        raise_if_cancelled()
        totals = np.bincount(phase.ravel(), weights=weights.ravel())
        if totals.min() < 3:
            return None
        colors = np.column_stack([
            np.bincount(phase.ravel(), weights=(weights * channel).ravel()) / totals
            for channel in cv2.split(image)
        ])
        pattern = colors.astype(np.float32)[phase]
        error = np.abs(pattern - image).mean(axis=2)
        if iteration == 3:
            if np.std(pattern.mean(axis=2)) < 0.022 or np.mean(error[eligible] < 0.055) < 0.55:
                return None
            return pattern
        weights = np.minimum(1.0, 0.025 / np.maximum(0.0001, error)) * eligible
    return None


def _agreement(crops: Sequence[np.ndarray]) -> np.ndarray:
    total = np.zeros(crops[0].shape[:2], dtype=np.float32)
    power = np.zeros_like(total)
    for crop in crops:
        raise_if_cancelled()
        pattern = _screentone(crop)
        gray = cv2.cvtColor(crop if pattern is None else crop - pattern, cv2.COLOR_RGB2GRAY)
        detail = gray - cv2.GaussianBlur(gray, (0, 0), 2.25)
        rms = np.sqrt(np.maximum(cv2.blur(detail * detail, (9, 9)), 0))
        signal = np.clip(detail / np.maximum(rms, 0.008), -2.0, 2.0)
        total += signal
        power += signal * signal
    count = len(crops)
    return cv2.blur((total * total - power) / (count * (count - 1)), (13, 9))


def _repeated_rows(agreement: np.ndarray) -> np.ndarray:
    repeated = (agreement > 0.135).mean(axis=1) > 0.12
    rows = (repeated & (agreement.mean(axis=1) > 0.027)).astype(np.uint8)[:, None]
    kernel = np.ones((5, 1), dtype=np.uint8)
    closed = cv2.morphologyEx(rows, cv2.MORPH_CLOSE, kernel)
    return cv2.morphologyEx(closed, cv2.MORPH_OPEN, kernel).ravel() > 0


def include_faint_lines(
    pages: Sequence[np.ndarray], left: int, top: int, right: int, bottom: int, page_height: int, pixel_limit: int
) -> tuple[int, int]:
    if len(pages) < 3 or right - left < 48:
        return top, bottom
    margin = min(96, bottom - top)
    upper, lower = max(0, top - margin), min(page_height, bottom + margin)
    if (lower - upper) * (right - left) * len(pages) > pixel_limit:
        return top, bottom
    crops = [page[upper:lower, left:right].astype(np.float32) / 255.0 for page in pages]
    rows = np.flatnonzero(_repeated_rows(_agreement(crops))) + upper
    if not rows.size:
        return top, bottom
    return min(top, max(upper, int(rows[0]) - 5)), max(bottom, min(lower, int(rows[-1]) + 6))


def repeated_detail_mask(crops: Sequence[np.ndarray]) -> np.ndarray | None:
    if len(crops) < 3:
        return None
    agreement = _agreement(crops)
    rows = _repeated_rows(agreement)
    repeated = (agreement > 0.135) & rows[:, None]
    mask = cv2.morphologyEx(repeated.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    for line in np.split(np.arange(len(rows)), np.flatnonzero(np.diff(rows)) + 1):
        if not rows[line[0]] or len(line) > 25:
            continue
        if np.median((agreement[line] > 0.21).mean(axis=1)) > 0.48:
            continue
        columns = np.flatnonzero(repeated[line].mean(axis=0) > 0.045)
        if len(columns) < 0.15 * mask.shape[1]:
            continue
        upper, lower = max(0, line[0] - 4), line[-1] + 5
        mask[upper:lower, max(0, columns[0] - 6) : columns[-1] + 7] = 1
    return mask > 0


def refine_faint_matte(
    crops: Sequence[np.ndarray], alpha: np.ndarray, color: np.ndarray, details: np.ndarray, cap: float,
) -> None:
    if len(crops) < 5 or alpha.size * len(crops) > 1_000_000 or details.mean() < 0.1:
        return
    if (alpha > 0.03).mean() > 0.25 * details.mean():
        return
    samples = np.stack([cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY) for crop in crops])
    base = np.stack([cv2.GaussianBlur(gray, (0, 0), 23) for gray in samples])
    transmission = np.ones_like(alpha)
    ink = np.zeros_like(alpha)
    for radius in (11.0, 5.0, 2.5, 1.25, 0.65, 0.0):
        raise_if_cancelled()
        layer = np.stack([cv2.GaussianBlur(gray, (0, 0), radius) for gray in samples]) if radius else samples
        difference = layer - base
        weights = 1 / (1 + (difference / 0.10) ** 2)
        for iteration in range(5):
            total = np.maximum(weights.sum(axis=0), 1e-6)
            mean = (base * weights).sum(axis=0) / total
            shift = (difference * weights).sum(axis=0) / total
            centered = base - mean
            variance = (centered * centered * weights).sum(axis=0)
            covariance = (centered * (difference - shift) * weights).sum(axis=0)
            slope = np.clip(covariance / (variance + 0.0007), -cap, 2.0)
            bias = shift - slope * mean
            if iteration == 4:
                ink = ink * (1 + slope) + bias
                transmission *= 1 + slope
                break
            error = difference - (slope * base + bias)
            weights = 1 / (1 + (error / (0.035 if iteration < 2 else 0.012)) ** 2)
        base = layer
    proposed = np.clip(1 - transmission, 0, cap)
    accepted = details & (proposed > 0.03)
    alpha[accepted] = proposed[accepted]
    color[accepted] = np.clip(ink[accepted], 0, proposed[accepted])[:, None]


def _refine_color_residue(
    crops: Sequence[np.ndarray], alpha: np.ndarray, color: np.ndarray, cap: float,
) -> None:
    active = alpha > 0.03
    if not active.any():
        return
    samples = np.stack(crops)
    slope = 1 / (1 - alpha)
    offset = -color * slope[..., None]
    clean = samples * slope[..., None] + offset
    detail_sum = np.zeros_like(color)
    power = np.zeros_like(color)
    for image in clean:
        raise_if_cancelled()
        clipped = np.clip(image, 0, 1)
        detail = clipped - cv2.GaussianBlur(clipped, (0, 0), 2)
        detail_sum += detail
        power += detail * detail
    shared = (detail_sum * detail_sum - power).mean(axis=2) / (len(crops) * (len(crops) - 1))
    if (shared[active] > 0.003).mean() < 0.10:
        return
    spread = np.zeros_like(alpha)
    for radius in (4.0, 2.0, 1.5, 1.0, 0.8):
        raise_if_cancelled()
        target = np.clip(np.stack([cv2.GaussianBlur(page, (0, 0), radius) for page in clean]), 0, 1)
        for _ in range(3):
            residual = ((clean - target) ** 2).sum(axis=-1)
            weights = 1 / (1 + residual / (0.07 * min(2.0, radius)) ** 2)
            total = np.maximum(weights.sum(axis=0), 1e-6)[..., None]
            center = (samples * weights[..., None]).sum(axis=0) / total
            dest = (target * weights[..., None]).sum(axis=0) / total
            centered = samples - center
            covariance = (centered * (target - dest) * weights[..., None]).sum(axis=(0, 3))
            np.sum(centered ** 2 * weights[..., None], axis=(0, 3), out=spread)
            scale = (covariance + 0.006 * slope) / (spread + 0.006)
            lower = np.maximum(dest / np.maximum(center, 0.2), (1 - dest) / np.maximum(1 - center, 0.2)).max(axis=2)
            slope = np.clip(np.maximum(lower, scale), 1, 1 / (1 - cap))
            offset = np.clip(dest - center * slope[..., None], 1 - slope[..., None], 0)
            clean = samples * slope[..., None] + offset
    supported = cv2.dilate(active.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    trust = np.clip((spread - 0.013) / 0.035, 0, 1) * supported
    alpha += (1 - 1 / slope - alpha) * trust
    color += (-offset / slope[..., None] - color) * trust[..., None]


def refine_color_matte(
    crops: Sequence[np.ndarray], alpha: np.ndarray, color: np.ndarray, max_alpha: float,
) -> None:
    side = min(alpha.shape)
    if side < 16:
        return
    kernel = min(121, int(side * 1.6) | 1)
    backgrounds: list[np.ndarray] = []
    for crop in crops:
        raise_if_cancelled()
        pixels = np.rint(crop * 255).astype(np.uint8)
        backgrounds.append(cv2.medianBlur(pixels, kernel))
    rows_per_tile = max(1, 400_000 // (len(crops) * alpha.shape[1]))
    for start in range(0, alpha.shape[0], rows_per_tile):
        rows = slice(start, start + rows_per_tile)
        background = np.stack([image[rows] for image in backgrounds]).astype(np.float32) / 255
        change = np.stack([crop[rows] for crop in crops]) - background
        weights = np.ones(change.shape[:3], np.float32)
        for iteration in range(5):
            raise_if_cancelled()
            total = np.maximum(weights.sum(axis=0), 1e-7)[..., None]
            mean = (background * weights[..., None]).sum(axis=0) / total
            shift = (change * weights[..., None]).sum(axis=0) / total
            centered = background - mean
            spread = (weights * (centered**2).sum(axis=-1)).sum(axis=0)
            covariance = (weights * ((change - shift) * centered).sum(axis=-1)).sum(axis=0)
            opacity = np.clip(-covariance / (spread + 0.00045), 0, max_alpha)
            ink = np.clip(shift + opacity[..., None] * mean, 0, opacity[..., None])
            error = np.linalg.norm(change + opacity[None, ..., None] * background - ink, axis=-1)
            if iteration == 4:
                agreement = (error < np.minimum(np.linalg.norm(change, axis=-1) * 0.48, 0.085)).mean(axis=0)
                accepted = (agreement >= 0.6) & (opacity > 0.03) & (spread > 0.04)
                alpha[rows][accepted] = opacity[accepted]
                color[rows][accepted] = ink[accepted]
                break
            weights = 1 / (1 + (error / 0.05) ** 2)
    if alpha.size * len(crops) <= 1_000_000:
        _refine_color_residue(crops, alpha, color, max_alpha)


def _interpolate_flat_areas(image: np.ndarray, radius: int, gate: np.ndarray) -> None:
    raise_if_cancelled()
    smoothed = cv2.blur(image, (3, 3))
    variance = cv2.blur(image * image, (3, 3)) - smoothed * smoothed
    deviation = np.sqrt(np.maximum(variance.mean(axis=2), 0))
    border = (radius, radius, radius, radius)
    values = cv2.copyMakeBorder(smoothed, *border, cv2.BORDER_REFLECT)
    noise = cv2.copyMakeBorder(deviation, *border, cv2.BORDER_CONSTANT, value=1.0)
    height, width = gate.shape
    numerator = np.zeros_like(image)
    total = np.zeros_like(deviation)
    peak = np.zeros_like(deviation)
    for angle in np.arange(8) * (np.pi / 8):
        dy, dx = round(radius * np.sin(angle)), round(radius * np.cos(angle))
        plus = np.s_[radius + dy : radius + dy + height, radius + dx : radius + dx + width]
        minus = np.s_[radius - dy : radius - dy + height, radius - dx : radius - dx + width]
        mean = (values[plus] + values[minus]) * 0.5
        gap = ((values[plus] - values[minus]) ** 2).mean(axis=2) / (7.5 / 255) ** 2
        contrast = (noise[plus] + noise[minus]) / (10 / 255)
        delta = ((mean - image) ** 2).mean(axis=2) / (28 / 255) ** 2
        weight = 1.0 / (1.0 + gap**2 + contrast**4 + delta**2)
        np.maximum(peak, weight, out=peak)
        numerator += weight[..., None] * mean
        total += weight
    trust = np.minimum(1.0, total / 3.0) * np.minimum(1.0, 1.8 * peak) * gate
    image += (numerator / np.maximum(total[..., None], 1e-9) - image) * trust[..., None]


def _refine_tile(
    page: np.ndarray,
    source: np.ndarray,
    active: np.ndarray,
    selection: np.ndarray,
    sigma: float,
) -> np.ndarray:
    pixels = np.rint(source * 255).astype(np.uint8)
    bgr = cv2.cvtColor(pixels, cv2.COLOR_RGB2BGR)
    denoised = cv2.fastNlMeansDenoisingColored(bgr, None, sigma, sigma, 3, 19)
    proposed = cv2.cvtColor(denoised, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    proposed[~selection] = source[~selection]
    for radius in (17, 10, 6):
        _interpolate_flat_areas(proposed, radius, selection)

    variance = cv2.blur(proposed * proposed, (3, 3)) - cv2.blur(proposed, (3, 3)) ** 2
    weight = 1.0 / (1.0 + np.maximum(variance.mean(axis=2), 0) / (16 / 255) ** 2)
    detail = cv2.bilateralFilter(bgr, 5, 26, 26)
    filtered = cv2.fastNlMeansDenoisingColored(detail, None, 6, 6, 3, 13)
    gentle = cv2.cvtColor(filtered, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    baseline = source + 0.6 * (gentle - source) * active[..., None]
    repaired = baseline + (proposed - baseline) * weight[..., None]
    neighborhood = cv2.medianBlur(repaired, 3)
    impulse = np.abs(repaired - neighborhood).mean(axis=2)
    prior = np.abs(page - cv2.medianBlur(page, 3)).mean(axis=2)
    excess = np.clip(((impulse - prior) * 255 - 10) / 14, 0, 1) * active
    repaired += (neighborhood - repaired) * excess[..., None]

    pattern = _screentone(page, selection)
    if pattern is not None:
        distance = np.abs(source - pattern).max(axis=2) * 255
        trust = np.clip((100 - distance) / 40, 0, 1) * selection
        repaired += (pattern - repaired) * trust[..., None]
    return repaired


def refine_dehalo(
    page: np.ndarray,
    restored: np.ndarray,
    active: np.ndarray,
    details: np.ndarray | None,
    dehalo: float,
    strength: float,
) -> np.ndarray:
    gate = active if details is None else active | details
    left, top, width, height = cv2.boundingRect(gate.astype(np.uint8))
    amount = min(1.0, 4.0 * dehalo) * min(strength, 1.0)
    sigma = 7.0 + 8.0 * dehalo
    source = restored.copy() if max(width, height) > _TILE_SIZE else restored
    for row in range(top, top + height, _TILE_SIZE):
        for column in range(left, left + width, _TILE_SIZE):
            raise_if_cancelled()
            upper, lower = max(0, row - _TILE_MARGIN), row + _TILE_SIZE + _TILE_MARGIN
            start, end = max(0, column - _TILE_MARGIN), column + _TILE_SIZE + _TILE_MARGIN
            tile = np.s_[upper:lower, start:end]
            inner = np.s_[row - upper : row - upper + _TILE_SIZE, column - start : column - start + _TILE_SIZE]
            if not gate[tile][inner].any():
                continue
            repaired = _refine_tile(page[tile], source[tile], active[tile], gate[tile], sigma)
            target = restored[tile][inner]
            target += (repaired[inner] - target) * amount
    return gate
