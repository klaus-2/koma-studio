from __future__ import annotations

from typing import Final

import cv2
import numpy as np
import numpy.typing as npt

from core.cancellation import raise_if_cancelled

type RgbArray = npt.NDArray[np.uint8]
type BoolMask = npt.NDArray[np.bool_]
type FloatArray = npt.NDArray[np.float32]
type LabelArray = npt.NDArray[np.int32]
type StatsArray = npt.NDArray[np.int32]

_MIN_SELECTION_PIXELS: Final = 64
_MIN_MARK_AREA: Final = 80
_MIN_SIDE_PIXELS: Final = 2
_SIDE_THICKNESS: Final = 12
_HALO_GAP: Final = 2
_NEIGHBORHOOD_PAD: Final = 28
_MIN_PAPER_LUMA: Final = 208.0
_MAX_PAPER_CHROMA: Final = 6.0
_MIN_GRAIN_STD: Final = 1.05
_MAX_GRAIN_STD: Final = 7.5
_MIN_SIDE_PAPER: Final = 0.93
_MAX_SIDE_MEAN_DELTA: Final = 7.5
_MAX_SIDE_CHROMA: Final = 3.5
_MARK_LUMA_DELTA: Final = 16.0
_MARK_CHROMA: Final = 12.0
_MIN_MARK_FILL: Final = 0.84
_MIN_MARK_CHROMA_FRACTION: Final = 0.22
_MIN_MARK_ASPECT: Final = 0.52
_MAX_MARK_ASPECT: Final = 1.92
_MAX_SECONDARY_MARK: Final = 0.12
_MIN_EDGE_OCCUPANCY: Final = 0.45
_FRAME_HALO: Final = 2
_MAX_CONTINUATION_PIXELS: Final = 8
_MAX_OUTER_CONTINUATION: Final = 1
_CONTINUATION_LUMA_DELTA: Final = 18.0
_HOLE_PAD: Final = 2
_DONOR_SPAN: Final = 48
_MAX_DONOR_LUMA_DELTA: Final = 18.0
_MAX_FILL_SHIFT: Final = 10.0
_GRAIN_BLUR: Final = 1.2


def _luminance(pixels: RgbArray) -> FloatArray:
    return pixels.astype(np.float32).mean(axis=2)


def _chroma(pixels: RgbArray) -> FloatArray:
    return (pixels.max(axis=2).astype(np.int16) - pixels.min(axis=2).astype(np.int16)).astype(np.float32)


def _paper_mask(pixels: RgbArray, paper_luma: float) -> BoolMask:
    luma = _luminance(pixels)
    chroma = _chroma(pixels)
    return (np.abs(luma - paper_luma) <= 18.0) & (chroma <= 8.0) & (luma >= _MIN_PAPER_LUMA - 8.0)


def _selection_bounds(selection: BoolMask) -> tuple[int, int, int, int] | None:
    rows, columns = np.nonzero(selection)
    if rows.size < _MIN_SELECTION_PIXELS:
        return None
    return int(columns.min()), int(rows.min()), int(columns.max()) + 1, int(rows.max()) + 1


def _side_strip(
    pixels: RgbArray, left: int, top: int, right: int, bottom: int, side: str,
) -> RgbArray | None:
    height, width = pixels.shape[:2]
    if side == "above":
        available = top
        gap = _HALO_GAP if available >= _HALO_GAP + _MIN_SIDE_PIXELS else 0
        start = top - gap - min(_SIDE_THICKNESS, max(0, available - gap))
        stop = top - gap
        if stop - start < _MIN_SIDE_PIXELS:
            return None
        return pixels[start:stop, left:right]
    if side == "below":
        available = height - bottom
        gap = _HALO_GAP if available >= _HALO_GAP + _MIN_SIDE_PIXELS else 0
        start = bottom + gap
        stop = start + min(_SIDE_THICKNESS, max(0, available - gap))
        if stop - start < _MIN_SIDE_PIXELS:
            return None
        return pixels[start:stop, left:right]
    if side == "left":
        available = left
        gap = _HALO_GAP if available >= _HALO_GAP + _MIN_SIDE_PIXELS else 0
        start = left - gap - min(_SIDE_THICKNESS, max(0, available - gap))
        stop = left - gap
        if stop - start < _MIN_SIDE_PIXELS:
            return None
        return pixels[top:bottom, start:stop]
    available = width - right
    gap = _HALO_GAP if available >= _HALO_GAP + _MIN_SIDE_PIXELS else 0
    start = right + gap
    stop = start + min(_SIDE_THICKNESS, max(0, available - gap))
    if stop - start < _MIN_SIDE_PIXELS:
        return None
    return pixels[top:bottom, start:stop]


def _sides_are_uniform_paper(
    pixels: RgbArray, bounds: tuple[int, int, int, int], paper_luma: float, paper_std: float,
) -> bool:
    left, top, right, bottom = bounds
    means: list[float] = []
    for side in ("above", "below", "left", "right"):
        raise_if_cancelled()
        strip = _side_strip(pixels, left, top, right, bottom, side)
        if strip is None or strip.size == 0:
            return False
        luma = _luminance(strip)
        chroma = _chroma(strip)
        paper = _paper_mask(strip, paper_luma)
        if float(paper.mean()) < _MIN_SIDE_PAPER:
            return False
        if float(chroma.mean()) > _MAX_SIDE_CHROMA:
            return False
        if float((luma < paper_luma - 48.0).mean()) > 0.01:
            return False
        strip_std = float(luma.std())
        if strip_std < _MIN_GRAIN_STD * 0.55 or strip_std > max(_MAX_GRAIN_STD, paper_std * 2.4):
            return False
        means.append(float(luma.mean()))
    return max(means) - min(means) <= _MAX_SIDE_MEAN_DELTA


def _neighborhood_paper(
    pixels: RgbArray, selection: BoolMask, bounds: tuple[int, int, int, int],
) -> tuple[float, float, RgbArray] | None:
    height, width = pixels.shape[:2]
    left, top, right, bottom = bounds
    pad_left = max(0, left - _NEIGHBORHOOD_PAD)
    pad_top = max(0, top - _NEIGHBORHOOD_PAD)
    pad_right = min(width, right + _NEIGHBORHOOD_PAD)
    pad_bottom = min(height, bottom + _NEIGHBORHOOD_PAD)
    region = pixels[pad_top:pad_bottom, pad_left:pad_right]
    local_selection = selection[pad_top:pad_bottom, pad_left:pad_right]
    luma = _luminance(region)
    chroma = _chroma(region)
    candidates = (~local_selection) & (luma >= _MIN_PAPER_LUMA) & (chroma <= _MAX_PAPER_CHROMA)
    if int(np.count_nonzero(candidates)) < 80:
        return None
    paper_luma = float(np.median(luma[candidates]))
    paper_std = float(luma[candidates].std())
    if paper_luma < _MIN_PAPER_LUMA or float(np.median(chroma[candidates])) > _MAX_PAPER_CHROMA:
        return None
    if paper_std < _MIN_GRAIN_STD or paper_std > _MAX_GRAIN_STD:
        return None
    return paper_luma, paper_std, region[candidates]


def _component_tables(mask: BoolMask) -> tuple[int, LabelArray, StatsArray]:
    component_count, raw_labels, raw_stats, _centroids = cv2.connectedComponentsWithStats(mask.astype(np.uint8))
    labels: LabelArray = np.asarray(raw_labels, dtype=np.int32)
    stats: StatsArray = np.asarray(raw_stats, dtype=np.int32)
    return int(component_count), labels, stats


def _edge_occupancy(component: BoolMask, left: int, top: int, right: int, bottom: int) -> tuple[float, float, float, float]:
    return (
        float(component[top:bottom, left].mean()),
        float(component[top:bottom, right - 1].mean()),
        float(component[top, left:right].mean()),
        float(component[bottom - 1, left:right].mean()),
    )


def _tighten_rectangle(component: BoolMask) -> tuple[int, int, int, int] | None:
    rows, columns = np.nonzero(component)
    if rows.size < _MIN_MARK_AREA:
        return None
    left = int(columns.min())
    top = int(rows.min())
    right = int(columns.max()) + 1
    bottom = int(rows.max()) + 1
    while right - left >= 8 and bottom - top >= 8:
        raise_if_cancelled()
        left_occ, right_occ, top_occ, bottom_occ = _edge_occupancy(component, left, top, right, bottom)
        if (
            left_occ >= _MIN_EDGE_OCCUPANCY
            and right_occ >= _MIN_EDGE_OCCUPANCY
            and top_occ >= _MIN_EDGE_OCCUPANCY
            and bottom_occ >= _MIN_EDGE_OCCUPANCY
        ):
            break
        if left_occ < _MIN_EDGE_OCCUPANCY:
            left += 1
        if right_occ < _MIN_EDGE_OCCUPANCY:
            right -= 1
        if top_occ < _MIN_EDGE_OCCUPANCY:
            top += 1
        if bottom_occ < _MIN_EDGE_OCCUPANCY:
            bottom -= 1
    if right - left < 8 or bottom - top < 8:
        return None
    left_occ, right_occ, top_occ, bottom_occ = _edge_occupancy(component, left, top, right, bottom)
    if min(left_occ, right_occ, top_occ, bottom_occ) < _MIN_EDGE_OCCUPANCY:
        return None
    fill = float(component[top:bottom, left:right].mean())
    aspect = (right - left) / float(bottom - top)
    if fill < _MIN_MARK_FILL or aspect < _MIN_MARK_ASPECT or aspect > _MAX_MARK_ASPECT:
        return None
    return left, top, right, bottom


def _has_continuing_marks(
    pixels: RgbArray,
    selection: BoolMask,
    component: BoolMask,
    rectangle: tuple[int, int, int, int],
    paper_luma: float,
) -> bool:
    height, width = selection.shape
    left, top, right, bottom = rectangle
    halo = np.zeros_like(selection)
    halo[
        max(0, top - _FRAME_HALO) : min(height, bottom + _FRAME_HALO),
        max(0, left - _FRAME_HALO) : min(width, right + _FRAME_HALO),
    ] = True
    luma = _luminance(pixels)
    chroma = _chroma(pixels)
    ink = (luma <= paper_luma - _CONTINUATION_LUMA_DELTA) | (chroma >= _MARK_CHROMA)
    continuation = selection & ~halo & (component | ink)
    if int(np.count_nonzero(continuation)) > _MAX_CONTINUATION_PIXELS:
        return True
    neighborhood = np.zeros_like(selection)
    reach = _FRAME_HALO + _FRAME_HALO
    neighborhood[
        max(0, top - reach) : min(height, bottom + reach),
        max(0, left - reach) : min(width, right + reach),
    ] = True
    return int(np.count_nonzero(neighborhood & ~halo & ink)) > _MAX_OUTER_CONTINUATION


def _rectangular_mark(
    pixels: RgbArray, selection: BoolMask, paper_luma: float,
) -> tuple[int, int, int, int] | None:
    luma = _luminance(pixels)
    chroma = _chroma(pixels)
    mark = ((luma <= paper_luma - _MARK_LUMA_DELTA) | (chroma >= _MARK_CHROMA)) & selection
    if int(np.count_nonzero(mark)) < _MIN_MARK_AREA:
        return None
    component_count, labels, stats = _component_tables(mark)
    if component_count <= 1:
        return None
    areas = stats[1:, cv2.CC_STAT_AREA]
    dominant = 1 + int(np.argmax(areas))
    dominant_area = int(stats[dominant, cv2.CC_STAT_AREA])
    if dominant_area < _MIN_MARK_AREA:
        return None
    for component_index in range(1, component_count):
        raise_if_cancelled()
        if component_index == dominant:
            continue
        if int(stats[component_index, cv2.CC_STAT_AREA]) > max(24, int(dominant_area * _MAX_SECONDARY_MARK)):
            return None
    component = labels == dominant
    rectangle = _tighten_rectangle(component)
    if rectangle is None:
        return None
    left, top, right, bottom = rectangle
    local_component = component[top:bottom, left:right]
    local_chroma = chroma[top:bottom, left:right]
    if float((local_chroma[local_component] >= _MARK_CHROMA).mean()) < _MIN_MARK_CHROMA_FRACTION:
        return None
    if _has_continuing_marks(pixels, selection, component, rectangle, paper_luma):
        return None
    return left, top, right - left, bottom - top


def _nearby_art_or_writing(
    pixels: RgbArray, selection: BoolMask, hole: BoolMask, paper_luma: float,
) -> bool:
    luma = _luminance(pixels)
    chroma = _chroma(pixels)
    ring = cv2.dilate(selection.astype(np.uint8), np.ones((21, 21), np.uint8)).astype(bool) & ~hole
    if not ring.any():
        return True
    if float((luma[ring] < paper_luma - 52.0).mean()) > 0.012:
        return True
    if float((chroma[ring] >= 14.0).mean()) > 0.01:
        return True
    edges = cv2.Canny(np.clip(luma, 0, 255).astype(np.uint8), 48, 120)
    paper_ring = ring & _paper_mask(pixels, paper_luma)
    if paper_ring.any() and float((edges[paper_ring] > 0).mean()) > 0.045:
        return True
    ink = (luma <= 100).astype(np.uint8)
    return int(np.count_nonzero(ink[ring])) >= 12


def _hole_mask(
    selection: BoolMask, mark_box: tuple[int, int, int, int], shape: tuple[int, int],
) -> BoolMask:
    height, width = shape
    mark_left, mark_top, mark_width, mark_height = mark_box
    left = max(0, mark_left - _HOLE_PAD)
    top = max(0, mark_top - _HOLE_PAD)
    right = min(width, mark_left + mark_width + _HOLE_PAD)
    bottom = min(height, mark_top + mark_height + _HOLE_PAD)
    hole = np.zeros((height, width), dtype=bool)
    hole[top:bottom, left:right] = True
    return hole & selection


def _donor_patch_is_clean(patch: RgbArray, paper_luma: float) -> bool:
    luma = _luminance(patch)
    if float(luma.min()) < paper_luma - _MAX_DONOR_LUMA_DELTA:
        return False
    if float(_chroma(patch).max()) >= _MARK_CHROMA:
        return False
    return float(_paper_mask(patch, paper_luma).mean()) >= 0.96


def _donor_residual(
    pixels: RgbArray, hole: BoolMask, paper_luma: float, bounds: tuple[int, int, int, int],
) -> FloatArray | None:
    height, width = pixels.shape[:2]
    left, top, right, bottom = bounds
    blur = cv2.GaussianBlur(pixels.astype(np.float32), (0, 0), _GRAIN_BLUR)
    residual = pixels.astype(np.float32) - blur
    candidates = (
        (max(0, top - _DONOR_SPAN), max(0, top - 4), left, right),
        (min(height, bottom + 4), min(height, bottom + _DONOR_SPAN), left, right),
        (top, bottom, max(0, left - _DONOR_SPAN), max(0, left - 4)),
        (top, bottom, min(width, right + 4), min(width, right + _DONOR_SPAN)),
    )
    for start_row, stop_row, start_column, stop_column in candidates:
        raise_if_cancelled()
        if stop_row - start_row < 8 or stop_column - start_column < 8:
            continue
        if hole[start_row:stop_row, start_column:stop_column].any():
            continue
        patch = pixels[start_row:stop_row, start_column:stop_column]
        if not _donor_patch_is_clean(patch, paper_luma):
            continue
        return residual[start_row:stop_row, start_column:stop_column]
    return None


def _fill_hole(
    pixels: RgbArray,
    hole: BoolMask,
    paper_pixels: RgbArray,
    residual: FloatArray,
    hole_origin: tuple[int, int],
) -> RgbArray | None:
    paper_median = np.median(paper_pixels.astype(np.float32), axis=0)
    guide = pixels.copy()
    halo = cv2.dilate(hole.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool) & ~hole
    halo_luma = _luminance(pixels)
    guide[halo & (halo_luma < float(paper_median.mean()) - 8.0)] = np.clip(np.rint(paper_median), 0, 255).astype(np.uint8)
    restored = cv2.inpaint(guide, hole.astype(np.uint8) * 255, 5, cv2.INPAINT_TELEA).astype(np.float32)
    hole_rows, hole_columns = np.nonzero(hole)
    patch_height, patch_width = residual.shape[:2]
    origin_top, origin_left = hole_origin
    restored[hole_rows, hole_columns] += residual[
        (hole_rows - origin_top) % patch_height,
        (hole_columns - origin_left) % patch_width,
    ]
    hole_median = np.median(restored[hole], axis=0)
    shift = paper_median - hole_median
    if float(np.max(np.abs(shift))) > _MAX_FILL_SHIFT:
        return None
    restored[hole] += shift
    filled = pixels.copy()
    filled[hole] = np.clip(np.rint(restored[hole]), 0, 255).astype(np.uint8)
    filled_luma = _luminance(filled)
    paper_std = float(_luminance(paper_pixels.reshape(-1, 1, 3)).std())
    hole_std = float(filled_luma[hole].std())
    if hole_std < _MIN_GRAIN_STD * 0.7 or hole_std > _MAX_GRAIN_STD * 1.35:
        return None
    if abs(float(filled_luma[hole].mean()) - float(paper_median.mean())) > 6.0:
        return None
    if paper_std > 0 and hole_std > paper_std * 2.8:
        return None
    return filled


def reconstruct_isolated_paper_mark(
    pixels: RgbArray,
    selection: BoolMask,
    writable: BoolMask,
    box_count: int,
) -> RgbArray | None:
    raise_if_cancelled()
    if box_count != 1 or pixels.ndim != 3 or pixels.shape[2] != 3:
        return None
    if selection.shape != pixels.shape[:2] or writable.shape != selection.shape:
        return None
    if int(np.count_nonzero(selection & ~writable)) > 0:
        return None
    bounds = _selection_bounds(selection)
    if bounds is None:
        return None
    paper = _neighborhood_paper(pixels, selection, bounds)
    if paper is None:
        return None
    paper_luma, paper_std, paper_pixels = paper
    if not _sides_are_uniform_paper(pixels, bounds, paper_luma, paper_std):
        return None
    mark_box = _rectangular_mark(pixels, selection, paper_luma)
    if mark_box is None:
        return None
    hole = _hole_mask(selection, mark_box, pixels.shape[:2])
    if int(np.count_nonzero(hole)) < _MIN_MARK_AREA:
        return None
    if _nearby_art_or_writing(pixels, selection, hole, paper_luma):
        return None
    residual = _donor_residual(pixels, hole, paper_luma, bounds)
    if residual is None:
        return None
    hole_rows, hole_columns = np.nonzero(hole)
    origin = (int(hole_rows.min()), int(hole_columns.min()))
    raise_if_cancelled()
    return _fill_hole(pixels, hole, paper_pixels, residual, origin)
