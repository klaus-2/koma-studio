from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final

import cv2
import numpy as np

from core.cancellation import raise_if_cancelled
from schemas.dewatermark import DewatermarkEstimateAlignment, DewatermarkRoiModel

GRADIENT_CLIP: Final = 0.15
VERTICAL_BAND_MARGIN: Final = 20
ANCHOR_SNAP_MARGIN: Final = 12
MAX_OCCURRENCES_PER_PAGE: Final = 12
MIN_PEAK_Z: Final = 6.0
_MIN_DOMINANT_SCORE: Final = 0.30
_MIN_PEAK_MARGIN: Final = 0.15
_MIN_Z_POSITIONS: Final = 64
_INVALID_SCORE: Final = -1.0
_PYRAMID_MIN_AREA: Final = 1_200_000
_PYRAMID_MIN_TEMPLATE_DIM: Final = 32
_PYRAMID_MIN_AXIS_SLACK: Final = 32
_PYRAMID_FACTOR: Final = 2
_PYRAMID_REFINE_MARGIN: Final = 6
_PYRAMID_MAX_CANDIDATES: Final = 32
_BAND_GRAD_FLOOR: Final = 0.035
_MIN_PATCH_BAND_EDGE: Final = 0.020
_MAX_PHASE_PIXELS: Final = 4_000_000
_MIN_PHASE_RESPONSE: Final = 0.12
_MIN_SHARED_DETAIL_PIXELS: Final = 250
_MIN_CONSENSUS_PIXELS: Final = 150


@dataclass(frozen=True, slots=True)
class MatchTemplate:
    gx: np.ndarray
    gy: np.ndarray
    allow_contrast_flip: bool = False

    @property
    def width(self) -> int:
        return int(self.gx.shape[1])

    @property
    def height(self) -> int:
        return int(self.gx.shape[0])

    @property
    def is_flat(self) -> bool:
        return float(np.std(self.gx)) < 1e-6 and float(np.std(self.gy)) < 1e-6

    def crop(self, rows: slice, cols: slice) -> MatchTemplate:
        return MatchTemplate(self.gx[rows, cols], self.gy[rows, cols], self.allow_contrast_flip)


@dataclass(frozen=True, slots=True)
class Occurrence:
    x: int
    y: int
    score: float
    anchor: DewatermarkRoiModel | None = None


@dataclass(frozen=True, slots=True)
class SearchRegion:
    x1: int
    y1: int
    x2: int
    y2: int


def to_float_rgb(image: np.ndarray) -> np.ndarray:
    return np.asarray(image, dtype=np.float32) / 255.0


def clipped_gradients(float_rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    gray = cv2.cvtColor(float_rgb, cv2.COLOR_RGB2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3) / 4.0
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3) / 4.0
    return (
        np.clip(gx, -GRADIENT_CLIP, GRADIENT_CLIP),
        np.clip(gy, -GRADIENT_CLIP, GRADIENT_CLIP),
    )


def template_from_crops(crops: Sequence[np.ndarray]) -> MatchTemplate:
    gxs: list[np.ndarray] = []
    gys: list[np.ndarray] = []
    for crop in crops:
        raise_if_cancelled()
        gx, gy = clipped_gradients(crop)
        gxs.append(gx)
        gys.append(gy)
    return MatchTemplate(
        gx=np.median(np.stack(gxs, axis=0), axis=0).astype(np.float32),
        gy=np.median(np.stack(gys, axis=0), axis=0).astype(np.float32),
    )


def score_map(region_rgb: np.ndarray, template: MatchTemplate) -> np.ndarray:
    region_h, region_w = region_rgb.shape[:2]
    if region_h < template.height or region_w < template.width or template.is_flat:
        return np.full((1, 1), _INVALID_SCORE, dtype=np.float32)
    gx, gy = clipped_gradients(to_float_rgb(region_rgb))
    if float(np.std(gx)) < 1e-6 and float(np.std(gy)) < 1e-6:
        return np.full(
            (region_h - template.height + 1, region_w - template.width + 1),
            _INVALID_SCORE,
            dtype=np.float32,
        )
    combined = 0.5 * (
        cv2.matchTemplate(gx, template.gx, cv2.TM_CCOEFF_NORMED)
        + cv2.matchTemplate(gy, template.gy, cv2.TM_CCOEFF_NORMED)
    )
    magnitude = cv2.magnitude(gx, gy)
    if template.allow_contrast_flip:
        edges = cv2.matchTemplate(
            magnitude, cv2.magnitude(template.gx, template.gy), cv2.TM_CCOEFF_NORMED,
        )
        combined = np.where(edges >= 0.36, np.maximum(combined, edges * 0.7), combined)
    energy = cv2.boxFilter(magnitude, -1, (template.width, template.height), dst=magnitude, anchor=(0, 0))
    textured = energy[: combined.shape[0], : combined.shape[1]] > 1e-6
    return np.where(textured & np.isfinite(combined), combined, _INVALID_SCORE).astype(np.float32)


def search_region(
    alignment: DewatermarkEstimateAlignment,
    bbox: DewatermarkRoiModel,
    *,
    page_width: int,
    page_height: int,
    search_radius: int,
    offset_x: int = 0,
    offset_y: int = 0,
) -> SearchRegion | None:
    base_x = bbox.x + offset_x
    base_y = bbox.y + offset_y
    if alignment == "fixed":
        x1, y1 = base_x, base_y
        x2, y2 = base_x + bbox.width, base_y + bbox.height
    elif alignment == "nearby":
        x1, y1 = base_x - search_radius, base_y - search_radius
        x2, y2 = base_x + bbox.width + search_radius, base_y + bbox.height + search_radius
    elif alignment == "vertical":
        x1, y1 = base_x - VERTICAL_BAND_MARGIN, 0
        x2, y2 = base_x + bbox.width + VERTICAL_BAND_MARGIN, page_height
    elif alignment == "anywhere":
        x1, y1, x2, y2 = 0, 0, page_width, page_height
    else:
        return None
    x1, y1 = max(0, x1), max(0, y1)
    x2, y2 = min(page_width, x2), min(page_height, y2)
    if (x2 - x1) < bbox.width or (y2 - y1) < bbox.height:
        return None
    return SearchRegion(x1=x1, y1=y1, x2=x2, y2=y2)


def _phase_gradients(page: np.ndarray) -> MatchTemplate:
    gray = cv2.cvtColor(page, cv2.COLOR_RGB2GRAY)
    horizontal = cv2.Sobel(gray, cv2.CV_32F, 1, 0, scale=1.0 / 1020.0)
    vertical = cv2.Sobel(gray, cv2.CV_32F, 0, 1, scale=1.0 / 1020.0)
    return MatchTemplate(
        np.clip(horizontal, -GRADIENT_CLIP, GRADIENT_CLIP),
        np.clip(vertical, -GRADIENT_CLIP, GRADIENT_CLIP),
    )


def _pad_height(pixels: np.ndarray, height: int) -> np.ndarray:
    if pixels.shape[0] == height:
        return pixels
    return cv2.copyMakeBorder(pixels, 0, height - pixels.shape[0], 0, 0, cv2.BORDER_CONSTANT)


def _shared_detail(reference: MatchTemplate, candidate: MatchTemplate, shift: tuple[int, int]) -> np.ndarray:
    horizontal = np.roll(candidate.gx, shift, axis=(0, 1))
    vertical = np.roll(candidate.gy, shift, axis=(0, 1))
    window = (25, 25)
    shared_x = cv2.blur(reference.gx * horizontal, window)
    shared_y = cv2.blur(reference.gy * vertical, window)
    cross = cv2.blur(reference.gx * vertical + reference.gy * horizontal, window)
    weakest = shared_x + shared_y - cv2.magnitude(shared_x - shared_y, cross)
    return weakest > 0.12 * GRADIENT_CLIP**2


def _chroma_detail(page: np.ndarray) -> np.ndarray:
    opponent = page[:, :, 1].astype(np.float32) - 0.5 * page[:, :, 0] - 0.5 * page[:, :, 2]
    return opponent - cv2.GaussianBlur(opponent, (0, 0), 1.5)


def align_repeating_samples(pages: Sequence[np.ndarray]) -> tuple[int, list[np.ndarray]] | None:
    for reference_index in range(min(3, len(pages) - 2)):
        raise_if_cancelled()
        reference = pages[reference_index]
        height, width = reference.shape[:2]
        if height * width > _MAX_PHASE_PIXELS:
            continue
        gradient = _phase_gradients(reference)
        chroma: np.ndarray | None = None
        agreement = np.zeros((height, width), dtype=np.uint8)
        aligned = [reference]
        for page in pages[reference_index + 1 : reference_index + 9]:
            raise_if_cancelled()
            rows = cv2.getOptimalDFTSize(max(height, page.shape[0]))
            if page.shape[1] != width or rows * width > _MAX_PHASE_PIXELS:
                continue
            candidate = _phase_gradients(page)
            first = _pad_height(gradient.gx, rows)
            second = _pad_height(candidate.gx, rows)
            (shift_x, shift_y), response = cv2.phaseCorrelate(first, second)
            if not np.isfinite((shift_x, shift_y, response)).all() or response < _MIN_PHASE_RESPONSE:
                if chroma is None:
                    chroma = _chroma_detail(reference)
                if cv2.norm(chroma, cv2.NORM_INF) < 4:
                    continue
                raise_if_cancelled()
                (shift_x, shift_y), response = cv2.phaseCorrelate(
                    _pad_height(chroma, rows), _pad_height(_chroma_detail(page), rows),
                )
                if not np.isfinite((shift_x, shift_y, response)).all() or response < _MIN_PHASE_RESPONSE:
                    continue
            shift = (-round(shift_y - 0.5 * (rows % 2)), -round(shift_x - 0.5 * (cv2.getOptimalDFTSize(width) % 2)))
            shared = _shared_detail(
                MatchTemplate(first, _pad_height(gradient.gy, rows)),
                MatchTemplate(second, _pad_height(candidate.gy, rows)),
                shift,
            )[:height]
            if np.count_nonzero(shared) < _MIN_SHARED_DETAIL_PIXELS:
                continue
            agreement += shared
            aligned.append(np.roll(_pad_height(page, rows), shift, axis=(0, 1))[:height])
        if len(aligned) >= 3 and np.count_nonzero(agreement >= 2) >= _MIN_CONSENSUS_PIXELS:
            return reference_index, aligned
    return None


def _distinct_peak(scores: np.ndarray, peak: float, excluded: np.ndarray, min_z: float) -> bool:
    rest = scores[~excluded & (scores > _INVALID_SCORE)]
    if rest.size < _MIN_Z_POSITIONS:
        return True
    spread = float(np.std(rest))
    if spread >= 1e-6 and (peak - float(np.mean(rest))) / spread >= min_z:
        return True
    return peak >= _MIN_DOMINANT_SCORE and peak - float(rest.max()) >= _MIN_PEAK_MARGIN


def _template_band(template: MatchTemplate) -> np.ndarray | None:
    band = np.hypot(template.gx, template.gy) > _BAND_GRAD_FLOOR
    if int(band.sum()) < 16:
        return None
    return band


def _has_patch_edge_energy(
    region_rgb: np.ndarray,
    px: int,
    py: int,
    template: MatchTemplate,
    band: np.ndarray | None,
) -> bool:
    if band is None:
        return True
    patch = to_float_rgb(region_rgb[py : py + template.height, px : px + template.width])
    gray = cv2.cvtColor(patch, cv2.COLOR_RGB2GRAY)
    ux = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3) / 4.0
    uy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3) / 4.0
    return float(np.hypot(ux, uy)[band].mean()) >= _MIN_PATCH_BAND_EDGE


def _find_occurrences_pyramid(
    region_rgb: np.ndarray,
    region: SearchRegion,
    template: MatchTemplate,
    *,
    min_score: float,
    max_count: int,
    band: np.ndarray | None,
) -> list[Occurrence]:
    reg_h, reg_w = region_rgb.shape[:2]
    fx = _PYRAMID_FACTOR if (reg_w - template.width) >= _PYRAMID_MIN_AXIS_SLACK else 1
    fy = _PYRAMID_FACTOR if (reg_h - template.height) >= _PYRAMID_MIN_AXIS_SLACK else 1
    if fx == 1 and fy == 1:
        return _find_occurrences_direct(
            region_rgb, region, template, min_score=min_score, max_count=max_count, band=band
        )
    small_w, small_h = reg_w // fx, reg_h // fy
    tpl_w, tpl_h = template.width // fx, template.height // fy
    if small_w < tpl_w or small_h < tpl_h or tpl_w < 8 or tpl_h < 8:
        return _find_occurrences_direct(
            region_rgb, region, template, min_score=min_score, max_count=max_count, band=band
        )

    small_rgb = cv2.resize(region_rgb, (small_w, small_h), interpolation=cv2.INTER_AREA)
    small_template = MatchTemplate(
        allow_contrast_flip=template.allow_contrast_flip,
        gx=(
            template.gx
            if (fx == 1 and fy == 1)
            else cv2.resize(template.gx, (tpl_w, tpl_h), interpolation=cv2.INTER_AREA)
        ),
        gy=(
            template.gy
            if (fx == 1 and fy == 1)
            else cv2.resize(template.gy, (tpl_w, tpl_h), interpolation=cv2.INTER_AREA)
        ),
    )
    coarse_scores = score_map(small_rgb, small_template)
    coarse_excluded = np.zeros(coarse_scores.shape, dtype=bool)
    half_cw = max(1, tpl_w // 2)
    half_ch = max(1, tpl_h // 2)
    coarse_floor = max(0.05, min_score * 0.45) if min_score > 0 else _INVALID_SCORE + 1e-3
    max_candidates = min(_PYRAMID_MAX_CANDIDATES, max(12, max_count * 3))

    coarse_peaks: list[tuple[int, int]] = []
    while len(coarse_peaks) < max_candidates:
        raise_if_cancelled()
        working = np.where(coarse_excluded, _INVALID_SCORE, coarse_scores)
        _, c_peak, _, c_loc = cv2.minMaxLoc(working)
        if not np.isfinite(c_peak) or c_peak <= _INVALID_SCORE or c_peak < coarse_floor:
            break
        cx, cy = int(c_loc[0]), int(c_loc[1])
        c_win = np.zeros(coarse_scores.shape, dtype=bool)
        c_win[max(0, cy - half_ch) : cy + half_ch + 1, max(0, cx - half_cw) : cx + half_cw + 1] = True
        if not _distinct_peak(coarse_scores, float(c_peak), coarse_excluded | c_win, MIN_PEAK_Z * 0.82):
            break
        coarse_peaks.append((cx * fx, cy * fy))
        c_sup = np.zeros(coarse_scores.shape, dtype=bool)
        c_sup[max(0, cy - tpl_h + 1) : cy + tpl_h, max(0, cx - tpl_w + 1) : cx + tpl_w] = True
        coarse_excluded |= c_sup

    max_px = reg_w - template.width
    max_py = reg_h - template.height
    refined: list[Occurrence] = []
    for approx_x, approx_y in coarse_peaks:
        raise_if_cancelled()
        wx1 = max(0, approx_x - _PYRAMID_REFINE_MARGIN)
        wy1 = max(0, approx_y - _PYRAMID_REFINE_MARGIN)
        wx2 = min(max_px, approx_x + _PYRAMID_REFINE_MARGIN) + template.width
        wy2 = min(max_py, approx_y + _PYRAMID_REFINE_MARGIN) + template.height
        if (wx2 - wx1) < template.width or (wy2 - wy1) < template.height:
            continue
        local_scores = score_map(region_rgb[wy1:wy2, wx1:wx2], template)
        _, peak, _, loc = cv2.minMaxLoc(local_scores)
        if not np.isfinite(peak) or peak <= _INVALID_SCORE or peak < min_score:
            continue
        px = wx1 + int(loc[0])
        py = wy1 + int(loc[1])
        if not _has_patch_edge_energy(region_rgb, px, py, template, band):
            continue
        abs_x = region.x1 + px
        abs_y = region.y1 + py
        if any(
            abs(abs_x - kept.x) < template.width and abs(abs_y - kept.y) < template.height
            for kept in refined
        ):
            continue
        refined.append(Occurrence(x=abs_x, y=abs_y, score=float(peak)))

    refined.sort(key=lambda item: -item.score)
    return refined[:max_count]


def _find_occurrences_direct(
    region_rgb: np.ndarray,
    region: SearchRegion,
    template: MatchTemplate,
    *,
    min_score: float,
    max_count: int,
    band: np.ndarray | None,
) -> list[Occurrence]:
    scores = score_map(region_rgb, template)
    excluded = np.zeros(scores.shape, dtype=bool)
    half_w = max(1, template.width // 2)
    half_h = max(1, template.height // 2)
    found: list[Occurrence] = []
    while len(found) < max_count:
        raise_if_cancelled()
        working = np.where(excluded, _INVALID_SCORE, scores)
        _, peak, _, loc = cv2.minMaxLoc(working)
        if not np.isfinite(peak) or peak <= _INVALID_SCORE or peak < min_score:
            break
        px, py = int(loc[0]), int(loc[1])
        window = np.zeros(scores.shape, dtype=bool)
        window[max(0, py - half_h) : py + half_h + 1, max(0, px - half_w) : px + half_w + 1] = True
        if not _distinct_peak(scores, float(peak), excluded | window, MIN_PEAK_Z):
            break
        suppress = np.zeros(scores.shape, dtype=bool)
        suppress[
            max(0, py - template.height + 1) : py + template.height,
            max(0, px - template.width + 1) : px + template.width,
        ] = True
        excluded |= suppress
        if not _has_patch_edge_energy(region_rgb, px, py, template, band):
            continue
        found.append(Occurrence(x=region.x1 + px, y=region.y1 + py, score=float(peak)))
    return found


def find_occurrences(
    page: np.ndarray,
    template: MatchTemplate,
    region: SearchRegion,
    *,
    min_score: float,
    max_count: int,
) -> list[Occurrence]:
    raise_if_cancelled()
    region_rgb = page[region.y1 : region.y2, region.x1 : region.x2]
    band = _template_band(template)
    area = int(region.x2 - region.x1) * int(region.y2 - region.y1)
    if (
        area > _PYRAMID_MIN_AREA
        and template.width >= _PYRAMID_MIN_TEMPLATE_DIM
        and template.height >= _PYRAMID_MIN_TEMPLATE_DIM
    ):
        return _find_occurrences_pyramid(
            region_rgb,
            region,
            template,
            min_score=min_score,
            max_count=max_count,
            band=band,
        )
    return _find_occurrences_direct(
        region_rgb,
        region,
        template,
        min_score=min_score,
        max_count=max_count,
        band=band,
    )


def find_padded_sample(page: np.ndarray, template: MatchTemplate, *, min_score: float) -> Occurrence | None:
    height, width = page.shape[:2]
    margin_x = min(64, template.width // 5)
    margin_y = min(64, template.height // 3)
    if min(template.width, template.height) < 24 or width < template.width or height < template.height:
        return None
    padded = cv2.copyMakeBorder(page, margin_y, margin_y, margin_x, margin_x, cv2.BORDER_REPLICATE)
    region = SearchRegion(0, 0, padded.shape[1], padded.shape[0])
    found = find_occurrences(padded, template, region, min_score=max(min_score, 0.32), max_count=1)
    if not found:
        return None
    hit = found[0]
    left, top = hit.x - margin_x, hit.y - margin_y
    if 0 <= left <= width - template.width and 0 <= top <= height - template.height:
        return None
    return Occurrence(left, top, hit.score)


def find_edge_occurrences(
    page: np.ndarray,
    template: MatchTemplate,
    region: SearchRegion,
    *,
    min_score: float,
    horizontal: bool,
) -> list[Occurrence]:
    height, width = template.height, template.width
    if min(height, width) < 24 or template.is_flat:
        return []
    page_height, page_width = page.shape[:2]
    edges: list[tuple[SearchRegion, int, int, int, int]] = []
    for divisor in (2, 3):
        core_height, core_width = height // divisor, width // divisor
        strip_h = height - 1 if divisor == 2 else height // 2 - 1
        strip_w = width - 1 if divisor == 2 else width // 2 - 1
        edges.extend([
            (SearchRegion(region.x1, 0, region.x2, strip_h), 0, height - core_height, width, height),
            (SearchRegion(region.x1, page_height - strip_h, region.x2, page_height), 0, 0, width, core_height),
        ])
        if horizontal:
            edges.extend([
                (SearchRegion(0, 0, strip_w, page_height), width - core_width, 0, width, height),
                (SearchRegion(page_width - strip_w, 0, page_width, page_height), 0, 0, core_width, height),
            ])
    energy = template.gx ** 2 + template.gy ** 2
    required_energy = 0.35 * float(energy.sum())
    matches: list[Occurrence] = []
    for strip, left, top, right, bottom in edges:
        raise_if_cancelled()
        core = template.crop(slice(top, bottom), slice(left, right))
        if _template_band(core) is None:
            continue
        candidates = find_occurrences(page, core, strip, min_score=min_score * 0.8, max_count=3)
        for candidate in candidates:
            origin_x, origin_y = candidate.x - left, candidate.y - top
            rows = slice(max(0, -origin_y), min(height, page_height - origin_y))
            cols = slice(max(0, -origin_x), min(width, page_width - origin_x))
            if float(energy[rows, cols].sum()) < required_energy:
                continue
            visible = template.crop(rows, cols)
            patch = page[max(0, origin_y) : origin_y + height, max(0, origin_x) : origin_x + width]
            score = float(score_map(patch, visible)[0, 0])
            coverage = visible.height * visible.width / (height * width)
            threshold = max(min_score, _MIN_DOMINANT_SCORE) if coverage < 0.75 else min_score
            if score >= threshold:
                matches.append(Occurrence(origin_x, origin_y, score))
    return matches


def snap_anchor(
    page: np.ndarray,
    template: MatchTemplate,
    anchor: DewatermarkRoiModel,
) -> Occurrence | None:
    page_h, page_w = page.shape[:2]
    if page_h < template.height or page_w < template.width:
        return None
    center_x = anchor.x + anchor.width // 2
    center_y = anchor.y + anchor.height // 2
    margin_x = ANCHOR_SNAP_MARGIN + max(0, (anchor.width - template.width) // 2)
    margin_y = ANCHOR_SNAP_MARGIN + max(0, (anchor.height - template.height) // 2)
    x1 = max(0, center_x - template.width // 2 - margin_x)
    y1 = max(0, center_y - template.height // 2 - margin_y)
    x2 = min(page_w, center_x + (template.width + 1) // 2 + margin_x)
    y2 = min(page_h, center_y + (template.height + 1) // 2 + margin_y)
    if (x2 - x1) < template.width:
        x1 = max(0, min(x1, page_w - template.width))
        x2 = min(page_w, x1 + template.width)
    if (y2 - y1) < template.height:
        y1 = max(0, min(y1, page_h - template.height))
        y2 = min(page_h, y1 + template.height)
    scores = score_map(page[y1:y2, x1:x2], template)
    _, peak, _, loc = cv2.minMaxLoc(scores)
    if not np.isfinite(peak) or peak <= _INVALID_SCORE:
        return None
    return Occurrence(x=x1 + int(loc[0]), y=y1 + int(loc[1]), score=float(peak), anchor=anchor)


def merge_occurrences(
    anchored: Sequence[Occurrence],
    searched: Sequence[Occurrence],
    *,
    width: int,
    height: int,
) -> list[Occurrence]:
    merged: list[Occurrence] = []
    for candidate in (*anchored, *searched):
        overlaps = any(
            abs(candidate.x - kept.x) < width // 2 and abs(candidate.y - kept.y) < height // 2
            for kept in merged
        )
        if not overlaps:
            merged.append(candidate)
    return merged
