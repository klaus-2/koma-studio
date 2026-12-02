from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
import uuid

from PIL import Image


@dataclass(slots=True)
class StripPageInput:
    page_id: str
    image: Image.Image


@dataclass(slots=True)
class WindowPageSlice:
    page_index: int
    page_id: str
    window_y1: int
    window_y2: int
    page_y1: int
    page_y2: int


@dataclass(slots=True)
class VirtualWindow:
    window_index: int
    y_start: int
    y_end: int
    width: int
    height: int
    page_slices: list[WindowPageSlice]
    stitched_image: Image.Image


@dataclass(slots=True)
class SeamBalloon:
    region_id: str
    page_index: int
    bbox: tuple[int, int, int, int]
    text: str = ""
    score: float = 1.0
    seam_group_id: str | None = None


@dataclass(slots=True)
class MergedSeamBalloon:
    seam_group_id: str
    slices: list[SeamBalloon] = field(default_factory=list)
    text: str = ""
    score: float = 1.0


def build_virtual_windows(
    pages: Sequence[StripPageInput],
    *,
    window_height: int = 2400,
    overlap: int = 320,
) -> list[VirtualWindow]:
    if not pages:
        return []
    win_h = max(64, int(window_height))
    ov = max(0, min(win_h // 2, int(overlap)))
    step = max(1, win_h - ov)

    widths = [p.image.width for p in pages]
    target_width = max(1, max(widths))
    offsets: list[tuple[int, int]] = []
    cursor = 0
    for page in pages:
        offsets.append((cursor, cursor + page.image.height))
        cursor += page.image.height
    total_height = max(1, cursor)

    windows: list[VirtualWindow] = []
    win_idx = 0
    y_start = 0
    while y_start < total_height:
        y_end = min(total_height, y_start + win_h)
        canvas = Image.new("RGB", (target_width, y_end - y_start), (255, 255, 255))
        slices: list[WindowPageSlice] = []
        for page_idx, (p_top, p_bottom) in enumerate(offsets):
            inter_top = max(y_start, p_top)
            inter_bottom = min(y_end, p_bottom)
            if inter_bottom <= inter_top:
                continue
            page_y1 = inter_top - p_top
            page_y2 = inter_bottom - p_top
            win_y1 = inter_top - y_start
            win_y2 = inter_bottom - y_start
            crop = pages[page_idx].image.convert("RGB").crop(
                (0, page_y1, pages[page_idx].image.width, page_y2)
            )
            canvas.paste(crop, (0, win_y1))
            slices.append(
                WindowPageSlice(
                    page_index=page_idx,
                    page_id=pages[page_idx].page_id,
                    window_y1=win_y1,
                    window_y2=win_y2,
                    page_y1=page_y1,
                    page_y2=page_y2,
                )
            )
        windows.append(
            VirtualWindow(
                window_index=win_idx,
                y_start=y_start,
                y_end=y_end,
                width=target_width,
                height=y_end - y_start,
                page_slices=slices,
                stitched_image=canvas,
            )
        )
        if y_end >= total_height:
            break
        y_start += step
        win_idx += 1
    return windows


def map_window_bbox_to_pages(
    bbox: tuple[int, int, int, int],
    window: VirtualWindow,
    *,
    region_id: str = "r",
    text: str = "",
    score: float = 1.0,
) -> list[SeamBalloon]:
    x1, y1, x2, y2 = bbox
    mapped: list[SeamBalloon] = []
    touching: list[tuple[WindowPageSlice, int, int]] = []
    for sl in window.page_slices:
        iy1 = max(y1, sl.window_y1)
        iy2 = min(y2, sl.window_y2)
        if iy2 > iy1:
            touching.append((sl, iy1, iy2))

    group_id = f"seam-{uuid.uuid4().hex[:8]}" if len(touching) > 1 else None
    for idx, (sl, iy1, iy2) in enumerate(touching):
        local_y1 = sl.page_y1 + (iy1 - sl.window_y1)
        local_y2 = sl.page_y1 + (iy2 - sl.window_y1)
        rid = region_id if len(touching) == 1 else f"{region_id}-s{idx}"
        mapped.append(
            SeamBalloon(
                region_id=rid,
                page_index=sl.page_index,
                bbox=(x1, local_y1, x2, local_y2),
                text=text,
                score=score,
                seam_group_id=group_id,
            )
        )
    return mapped


def _x_iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    inter = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    if inter <= 0:
        return 0.0
    union = max(1, (a[2] - a[0]) + (b[2] - b[0]) - inter)
    return inter / float(union)


def stitch_seam_crossing_balloons(
    detections_by_page: Sequence[Sequence[SeamBalloon]],
    page_heights: Sequence[int],
    *,
    seam_tolerance_px: int = 24,
    x_iou_threshold: float = 0.35,
) -> list[MergedSeamBalloon]:
    merged: list[MergedSeamBalloon] = []
    consumed: set[tuple[int, str]] = set()

    for page_idx in range(len(detections_by_page) - 1):
        curr_h = page_heights[page_idx] if page_idx < len(page_heights) else 0
        curr_list = detections_by_page[page_idx]
        next_list = detections_by_page[page_idx + 1]
        for top_det in curr_list:
            if (page_idx, top_det.region_id) in consumed:
                continue
            if top_det.bbox[3] < curr_h - seam_tolerance_px:
                continue
            for bot_det in next_list:
                if (page_idx + 1, bot_det.region_id) in consumed:
                    continue
                if bot_det.bbox[1] > seam_tolerance_px:
                    continue
                if _x_iou(top_det.bbox, bot_det.bbox) >= x_iou_threshold:
                    group_id = f"seam-{page_idx}-{top_det.region_id}-{bot_det.region_id}"
                    top_copy = SeamBalloon(
                        region_id=top_det.region_id,
                        page_index=page_idx,
                        bbox=top_det.bbox,
                        text=top_det.text,
                        score=top_det.score,
                        seam_group_id=group_id,
                    )
                    bot_copy = SeamBalloon(
                        region_id=bot_det.region_id,
                        page_index=page_idx + 1,
                        bbox=bot_det.bbox,
                        text=bot_det.text,
                        score=bot_det.score,
                        seam_group_id=group_id,
                    )
                    merged.append(
                        MergedSeamBalloon(
                            seam_group_id=group_id,
                            slices=[top_copy, bot_copy],
                            text=" ".join(t for t in (top_det.text, bot_det.text) if t).strip(),
                            score=max(top_det.score, bot_det.score),
                        )
                    )
                    consumed.add((page_idx, top_det.region_id))
                    consumed.add((page_idx + 1, bot_det.region_id))
                    break
    return merged


def compute_virtual_viewport_window(
    page_heights: Sequence[int],
    scroll_y: int,
    viewport_height: int,
    *,
    overscan_px: int = 600,
) -> list[int]:
    vis_top = max(0, int(scroll_y) - max(0, int(overscan_px)))
    vis_bottom = int(scroll_y) + max(1, int(viewport_height)) + max(0, int(overscan_px))
    visible: list[int] = []
    cursor = 0
    for idx, h in enumerate(page_heights):
        p_top = cursor
        p_bottom = cursor + max(0, int(h))
        cursor = p_bottom
        if p_bottom >= vis_top and p_top <= vis_bottom:
            visible.append(idx)
    return visible
