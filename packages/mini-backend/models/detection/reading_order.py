from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Final, Literal

import numpy as np
from numpy.typing import NDArray

from models.detection.base_detector import Bbox, TextDetection

type Orientation = Literal["horizontal", "vertical"]
type ReadingDirection = Literal["hor_ltr", "hor_rtl", "ver_ltr", "ver_rtl"]
type _FloatArray = NDArray[np.float64]

_LINE_BAND_RATIO: Final[float] = 0.5
_FLOW_BLOCK_SIZE: Final[int] = 256
_HORIZONTAL: Final[frozenset[ReadingDirection]] = frozenset(
    {"hor_ltr", "hor_rtl"}
)


def _geometry(
    boxes: Sequence[Bbox],
) -> tuple[_FloatArray, _FloatArray, _FloatArray]:
    if not boxes:
        return (
            np.empty((0, 2), dtype=np.float64),
            np.empty(0, dtype=np.float64),
            np.empty(0, dtype=np.float64),
        )

    array = np.asarray(boxes, dtype=np.float64)
    if array.shape != (len(boxes), 4) or not np.isfinite(array).all():
        raise ValueError("Boxes must contain four finite coordinates")
    if np.any(array[:, 2:] <= array[:, :2]):
        raise ValueError("Boxes must have positive width and height")

    centers = array[:, :2] * 0.5 + array[:, 2:] * 0.5
    widths = array[:, 2] - array[:, 0]
    heights = array[:, 3] - array[:, 1]
    return centers, widths, heights


def _flow_votes(
    centers: _FloatArray,
    widths: _FloatArray,
    heights: _FloatArray,
) -> tuple[int, int]:
    """Exact directional-neighbour votes with bounded temporary memory."""
    count = centers.shape[0]
    if count == 0:
        return 0, 0

    right_limit = float(np.median(widths)) * 3.0
    below_limit = float(np.median(heights)) * 3.0
    horizontal = vertical = 0

    for start in range(0, count, _FLOW_BLOCK_SIZE):
        stop = min(start + _FLOW_BLOCK_SIZE, count)
        source = centers[start:stop]
        has_right = np.zeros(stop - start, dtype=np.bool_)
        has_below = np.zeros(stop - start, dtype=np.bool_)

        for other_start in range(0, count, _FLOW_BLOCK_SIZE):
            other = centers[other_start : other_start + _FLOW_BLOCK_SIZE]
            dx = other[None, :, 0] - source[:, None, 0]
            dy = other[None, :, 1] - source[:, None, 1]
            distance = np.hypot(dx, dy)

            has_right |= np.any(
                (dx > 0)
                & (np.abs(dy) < dx * 0.5)
                & (distance < right_limit),
                axis=1,
            )
            has_below |= np.any(
                (dy > 0)
                & (np.abs(dx) < dy * 0.5)
                & (distance < below_limit),
                axis=1,
            )

            if has_right.all() and has_below.all():
                break

        horizontal += int(np.count_nonzero(has_right))
        vertical += int(np.count_nonzero(has_below))

    return horizontal, vertical


def _orientation_votes(boxes: Sequence[Bbox]) -> tuple[int, int]:
    centers, widths, heights = _geometry(boxes)
    if len(boxes) < 2:
        return 1, 0

    xs, ys = centers[:, 0], centers[:, 1]
    horizontal = vertical = 0
    range_x = float(np.ptp(xs)) + 1e-6
    range_y = float(np.ptp(ys)) + 1e-6

    if range_y / range_x > 1.5:
        vertical += 1
    else:
        horizontal += 1

    if float(np.median(heights / widths)) > 1.2:
        vertical += 1
    else:
        horizontal += 1

    if len(boxes) >= 3:
        y_jitter = float(np.var(ys)) / range_y
        x_jitter = float(np.var(xs)) / range_x
        if y_jitter < x_jitter * 0.6:
            horizontal += 1
        elif x_jitter < y_jitter * 0.6:
            vertical += 1

    horizontal_flow, vertical_flow = _flow_votes(centers, widths, heights)
    if horizontal_flow > vertical_flow * 1.2:
        horizontal += 1
    elif vertical_flow > horizontal_flow * 1.2:
        vertical += 1

    return horizontal, vertical


def infer_orientation(boxes: Sequence[Bbox]) -> Orientation:
    horizontal, vertical = _orientation_votes(boxes)
    return "vertical" if vertical > horizontal else "horizontal"


def _connected_groups(cross_axis: _FloatArray, band: float) -> list[list[int]]:
    """Connected components of a one-dimensional proximity graph in O(N log N)."""
    if cross_axis.ndim != 1 or not np.isfinite(cross_axis).all():
        raise ValueError("cross_axis must be a finite one-dimensional array")
    if not np.isfinite(band) or band < 0:
        raise ValueError("band must be finite and non-negative")
    if cross_axis.size == 0:
        return []

    order = np.argsort(cross_axis, kind="stable")
    first = int(order[0])
    groups: list[list[int]] = []
    current = [first]
    previous = first

    for raw_index in order[1:]:
        index = int(raw_index)
        if float(cross_axis[index] - cross_axis[previous]) > band:
            groups.append(sorted(current))
            current = []
        current.append(index)
        previous = index

    groups.append(sorted(current))
    groups.sort(key=lambda group: group[0])
    return groups


def _within_line_key(
    boxes: Sequence[Bbox],
    direction: ReadingDirection,
) -> Callable[[int], tuple[int, int, int]]:
    if direction == "hor_ltr":
        return lambda index: (boxes[index][0], boxes[index][1], index)
    if direction == "hor_rtl":
        return lambda index: (-boxes[index][0], boxes[index][1], index)
    return lambda index: (boxes[index][1], boxes[index][0], index)


def _group_into_lines(
    boxes: Sequence[Bbox],
    direction: ReadingDirection,
) -> list[list[int]]:
    if not boxes:
        return []

    centers, widths, heights = _geometry(boxes)
    horizontal = direction in _HORIZONTAL
    band = _LINE_BAND_RATIO * float(
        np.median(heights if horizontal else widths)
    )
    cross_axis = centers[:, 1] if horizontal else centers[:, 0]
    within_line = _within_line_key(boxes, direction)
    lines = [
        sorted(group, key=within_line)
        for group in _connected_groups(cross_axis, band)
    ]

    if horizontal:
        lines.sort(
            key=lambda line: (
                min(boxes[index][1] for index in line),
                min(line),
            )
        )
    elif direction == "ver_rtl":
        lines.sort(
            key=lambda line: (
                -min(boxes[index][0] for index in line),
                min(line),
            )
        )
    else:
        lines.sort(
            key=lambda line: (
                min(boxes[index][0] for index in line),
                min(line),
            )
        )

    return lines


def reading_order_permutation(boxes: Sequence[Bbox]) -> list[int]:
    if not boxes:
        return []
    if len(boxes) == 1:
        _geometry(boxes)
        return [0]

    direction: ReadingDirection = (
        "hor_ltr" if infer_orientation(boxes) == "horizontal" else "ver_rtl"
    )
    return [
        index
        for line in _group_into_lines(boxes, direction)
        for index in line
    ]


def sort_bboxes_in_reading_order(boxes: Sequence[Bbox]) -> list[Bbox]:
    return [boxes[index] for index in reading_order_permutation(boxes)]


def sort_detections_in_reading_order(
    detections: Sequence[TextDetection],
) -> list[TextDetection]:
    order = reading_order_permutation(
        [detection.bbox for detection in detections]
    )
    return [detections[index] for index in order]


_PAGE_NUMBER_RE: Final[tuple[str, ...]] = (
    r"^\s*(?:page|p\.?|pg\.?)\s*\d+\s*$",
    r"^\s*[-–—·•]\s*\d+\s*[-–—·•]\s*$",
    r"^\s*\d{1,4}\s*$",
)


def _is_page_number_text(text: str) -> bool:
    import re

    cleaned = text.strip()
    if not cleaned:
        return False
    return any(re.match(pattern, cleaned, re.IGNORECASE) for pattern in _PAGE_NUMBER_RE)


def filter_margin_page_numbers(
    boxes: Sequence[Bbox],
    *,
    texts: Sequence[str] | None = None,
    image_size: tuple[int, int] | None = None,
    margin_ratio: float = 0.06,
) -> list[int]:
    if not boxes:
        return []
    if image_size is not None:
        img_w, img_h = max(1, image_size[0]), max(1, image_size[1])
    else:
        img_w = max(box[2] for box in boxes)
        img_h = max(box[3] for box in boxes)

    top_band = img_h * margin_ratio
    bottom_band = img_h * (1.0 - margin_ratio)
    page_area = float(max(1, img_w * img_h))
    keep: list[int] = []
    for idx, (x1, y1, x2, y2) in enumerate(boxes):
        cy = 0.5 * (y1 + y2)
        in_margin = cy <= top_band or cy >= bottom_band
        area_ratio = ((x2 - x1) * (y2 - y1)) / page_area
        if in_margin and area_ratio <= 0.015:
            if texts is None or idx >= len(texts):
                continue
            if _is_page_number_text(texts[idx]):
                continue
        keep.append(idx)
    return keep


def _erode_boxes(boxes: list[tuple[float, float, float, float]], ratio: float) -> list[tuple[float, float, float, float]]:
    eroded: list[tuple[float, float, float, float]] = []
    for x1, y1, x2, y2 in boxes:
        w = max(1.0, x2 - x1)
        h = max(1.0, y2 - y1)
        dx = 0.5 * w * ratio
        dy = 0.5 * h * ratio
        nx1 = min(x1 + dx, 0.5 * (x1 + x2) - 0.5)
        nx2 = max(x2 - dx, 0.5 * (x1 + x2) + 0.5)
        ny1 = min(y1 + dy, 0.5 * (y1 + y2) - 0.5)
        ny2 = max(y2 - dy, 0.5 * (y1 + y2) + 0.5)
        eroded.append((nx1, ny1, nx2, ny2))
    return eroded


def _find_clean_cut(
    indices: list[int],
    coords: list[tuple[float, float, float, float]],
    *,
    axis: int,
) -> tuple[list[int], list[int]] | None:
    if len(indices) <= 1:
        return None
    low_idx = 1 if axis == 1 else 0
    high_idx = 3 if axis == 1 else 2
    sorted_indices = sorted(indices, key=lambda i: (coords[i][low_idx], coords[i][high_idx]))
    prefix_max_high = coords[sorted_indices[0]][high_idx]
    for split_pos in range(1, len(sorted_indices)):
        candidate = sorted_indices[split_pos]
        if coords[candidate][low_idx] >= prefix_max_high:
            return sorted_indices[:split_pos], sorted_indices[split_pos:]
        prefix_max_high = max(prefix_max_high, coords[candidate][high_idx])
    return None


def _dual_veto_panel_sort(
    indices: list[int],
    coords: list[tuple[float, float, float, float]],
    *,
    direction: Literal["rtl", "ltr"],
) -> list[int]:
    remaining = list(indices)
    ordered: list[int] = []
    while remaining:
        best_idx = remaining[0]
        for candidate in remaining:
            cx1, cy1, cx2, _ = coords[candidate]
            vetoed = False
            for other in remaining:
                if other == candidate:
                    continue
                ox1, oy1, ox2, oy2 = coords[other]
                horiz_overlap = min(cx2, ox2) > max(cx1, ox1)
                if horiz_overlap and oy2 <= cy1 + 4.0:
                    vetoed = True
                    break
                vert_overlap = min(coords[candidate][3], oy2) > max(cy1, oy1)
                if vert_overlap:
                    if direction == "rtl" and ox1 >= cx2 - 4.0:
                        vetoed = True
                        break
                    if direction == "ltr" and ox2 <= cx1 + 4.0:
                        vetoed = True
                        break
            if not vetoed:
                best_idx = candidate
                break
        else:
            best_idx = min(
                remaining,
                key=lambda i: (
                    coords[i][1],
                    -coords[i][2] if direction == "rtl" else coords[i][0],
                    i,
                ),
            )
        ordered.append(best_idx)
        remaining.remove(best_idx)
    return ordered


def order_panels_magi(
    panels: Sequence[Bbox],
    *,
    direction: Literal["rtl", "ltr"] = "rtl",
    erosion_step: float = 0.05,
    max_erosion_iters: int = 8,
) -> list[int]:
    if not panels:
        return []
    if len(panels) == 1:
        return [0]

    coords: list[tuple[float, float, float, float]] = [
        (float(x1), float(y1), float(x2), float(y2)) for x1, y1, x2, y2 in panels
    ]

    def _recurse(group: list[int], current_coords: list[tuple[float, float, float, float]]) -> list[int]:
        if len(group) <= 1:
            return group

        working = current_coords
        cut_h = _find_clean_cut(group, working, axis=1)
        if cut_h is not None:
            top_group, bottom_group = cut_h
            return _recurse(top_group, working) + _recurse(bottom_group, working)

        cut_v = _find_clean_cut(group, working, axis=0)
        if cut_v is not None:
            left_group, right_group = cut_v
            if direction == "rtl":
                return _recurse(right_group, working) + _recurse(left_group, working)
            return _recurse(left_group, working) + _recurse(right_group, working)

        eroded = working
        for _ in range(max_erosion_iters):
            eroded = _erode_boxes(eroded, erosion_step)
            cut_h = _find_clean_cut(group, eroded, axis=1)
            if cut_h is not None:
                top_group, bottom_group = cut_h
                return _recurse(top_group, eroded) + _recurse(bottom_group, eroded)
            cut_v = _find_clean_cut(group, eroded, axis=0)
            if cut_v is not None:
                left_group, right_group = cut_v
                if direction == "rtl":
                    return _recurse(right_group, eroded) + _recurse(left_group, eroded)
                return _recurse(left_group, eroded) + _recurse(right_group, eroded)

        return _dual_veto_panel_sort(group, working, direction=direction)

    return _recurse(list(range(len(panels))), coords)


def _intersection_area(a: Bbox, b: Bbox) -> int:
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0
    return (ix2 - ix1) * (iy2 - iy1)


def panel_first_reading_order(
    boxes: Sequence[Bbox],
    panels: Sequence[Bbox],
    *,
    direction: Literal["rtl", "ltr"] = "rtl",
) -> list[int]:
    if not boxes:
        return []
    if not panels:
        return reading_order_permutation(boxes)

    panel_order = order_panels_magi(panels, direction=direction)
    panel_buckets: dict[int, list[int]] = {p_idx: [] for p_idx in range(len(panels))}

    for box_idx, box in enumerate(boxes):
        best_panel = 0
        best_inter = -1
        for p_idx, p_box in enumerate(panels):
            inter = _intersection_area(box, p_box)
            if inter > best_inter:
                best_inter = inter
                best_panel = p_idx
        if best_inter <= 0:
            bx = 0.5 * (box[0] + box[2])
            by = 0.5 * (box[1] + box[3])
            best_panel = min(
                range(len(panels)),
                key=lambda p_idx: (
                    (0.5 * (panels[p_idx][0] + panels[p_idx][2]) - bx) ** 2
                    + (0.5 * (panels[p_idx][1] + panels[p_idx][3]) - by) ** 2
                ),
            )
        panel_buckets[best_panel].append(box_idx)

    line_dir: ReadingDirection = "ver_rtl" if direction == "rtl" else "hor_ltr"
    ordered: list[int] = []
    for p_idx in panel_order:
        bucket = panel_buckets[p_idx]
        if not bucket:
            continue
        if len(bucket) == 1:
            ordered.append(bucket[0])
            continue
        sub_boxes = [boxes[i] for i in bucket]
        sub_orient = infer_orientation(sub_boxes)
        if sub_orient == "horizontal":
            sub_dir: ReadingDirection = "hor_rtl" if direction == "rtl" else "hor_ltr"
        else:
            sub_dir = line_dir
        for line in _group_into_lines(sub_boxes, sub_dir):
            for local_idx in line:
                ordered.append(bucket[local_idx])
    return ordered
