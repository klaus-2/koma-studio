"""Hibi page geometry. All pixel boxes have exclusive right and bottom edges.

Adapted from Hibi src/lib/ocr/mangaOverlayEngine.ts.
MIT License

Copyright (c) 2026 Hibi Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from functools import cmp_to_key
import re
from typing import Literal

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from models.detection.slicing import SliceBounds, SliceParams, iter_slice_bounds
from models.geometry import BBox, clip_bbox, iou
from models.ocr.base_ocr import OCRInputRegion

_SLICE_PARAMS = SliceParams(
    height_to_width_ratio_threshold=2.0,
    target_slice_ratio=1.5,
    overlap_height_ratio=0.5,
)
_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")
_CJK_BOUNDARY = re.compile(r"[\u3000-\u303f\uff00-\uffef]|" + _CJK.pattern)
_VERTICAL_PUNCTUATION = str.maketrans(
    "︰︱︲︵︶︷︸︹︺︽︾︿﹀﹁﹂﹃﹄︐︑︒︓︔︕︖︙",
    "‥—–（）｛｝〔〕《》〈〉「」『』，、。：；！？…",
)


@dataclass(frozen=True, slots=True)
class HibiLine:
    text: str
    bbox: BBox


@dataclass(frozen=True, slots=True)
class HibiBlock:
    region: OCRInputRegion
    text: str


def project_line(
    text: str,
    xywh: tuple[float, float, float, float],
    *,
    crop: BBox,
    image_size: tuple[int, int],
    geometry_source: Literal["real", "estimated", "synthetic"],
) -> HibiLine | None:
    """Map normalized content coordinates directly to the original crop once."""
    if geometry_source != "real" or not text.strip():
        return None
    left, top, right, bottom = crop
    width, height = right - left, bottom - top
    x, y, w, h = xywh
    local = clip_bbox(x * width, y * height, (x + w) * width, (y + h) * height, width, height)
    if local is None:
        return None
    x1, y1, x2, y2 = local
    bbox = clip_bbox(left + x1, top + y1, left + x2, top + y2, *image_size)
    return HibiLine(text.strip(), bbox) if bbox else None


def _area(box: BBox) -> int:
    return (box[2] - box[0]) * (box[3] - box[1])


def _contains_center(outer: BBox, inner: BBox, pad: float = 0.0) -> bool:
    x1, y1, x2, y2 = outer
    dx, dy = (x2 - x1) * pad, (y2 - y1) * pad
    cx, cy = (inner[0] + inner[2]) / 2, (inner[1] + inner[3]) / 2
    return x1 - dx <= cx <= x2 + dx and y1 - dy <= cy <= y2 + dy


def _rim_contrast(luma: NDArray[np.uint8], box: BBox) -> float:
    x1, y1, x2, y2 = box
    rim = luma[max(0, y1 - 2):y2 + 2, max(0, x1 - 2):x2 + 2]
    samples = np.concatenate((rim[0, ::2], rim[-1, ::2], rim[::2, 0], rim[::2, -1]))
    return float(np.mean(samples < 185))


def _components(
    luma: NDArray[np.uint8], *, dark: bool, start: int, end: int, image_height: int,
    seam: SliceBounds | None,
) -> Iterator[tuple[float, BBox]]:
    height, width = luma.shape
    mask = luma <= 72 if dark else luma >= 234
    _, _, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=4)
    for row in stats[1:]:
        x, y, w, h, pixels = map(int, row)
        if w < max(14, width * 0.05) or h < max(14, height * 0.04):
            continue
        ratio = w * h / (width * height)
        if not 0.006 <= ratio <= (0.52 if dark else 0.34) or max(w / h, h / w) > 7.5:
            continue
        # Only a window that sees the full component can supply its crop.
        if (y == 0 and start > 0) or (y + h == height and end < image_height):
            continue
        if seam is not None:
            step = (end - start) / height
            if start + y * step > seam[0] or start + (y + h) * step < seam[1]:
                continue
        edge = x == 0 or y == 0 or x + w == width or y + h == height
        if edge and (not dark or ratio > 0.42):
            continue
        dx, dy = max(2, int(w * 0.12)), max(2, int(h * 0.12))
        core = luma[y + dy:y + h - dy, x + dx:x + w - dx]
        if dark:
            ink = np.count_nonzero(core > 158)
        else:
            yy, xx = np.ogrid[dy:h - dy, dx:w - dx]
            ellipse = ((2 * xx + 1 - w) / w) ** 2 + ((2 * yy + 1 - h) / h) ** 2
            core = core[ellipse <= 0.68]
            ink = np.count_nonzero(core < 145)
        density = ink / core.size
        fill = (pixels + ink) / (w * h)
        if not 0.014 <= density <= 0.56 or fill < (0.62 if dark else 0.46):
            continue
        box = (x, y, x + w, y + h)
        if not dark and _rim_contrast(luma, box) < 0.16:
            continue
        score = 0.55 + min(0.25, density * 1.4) + min(0.18, fill * 0.2)
        yield round(score, 2), box


def _suppress(candidates: list[tuple[float, BBox]]) -> list[tuple[float, BBox]]:
    kept: list[tuple[float, BBox]] = []
    for score, box in sorted(candidates, key=lambda item: -item[0]):
        if any(
            iou(box, other) > 0.55
            or (_area(box) <= _area(other) * 0.92 and _contains_center(other, box))
            for _, other in kept
        ):
            continue
        kept.append((score, box))
    return kept


def _reading_order(boxes: Sequence[BBox], width: int, height: int, rtl: bool) -> list[int]:
    def compare(i: int, j: int) -> int:
        a, b = boxes[i], boxes[j]
        dx = a[0] + a[2] - b[0] - b[2]
        if abs(dx) < 2 * width * 0.055:
            return a[1] + a[3] - b[1] - b[3]
        return -dx if rtl else dx

    tiers: list[tuple[int, int, list[int]]] = []
    for index in sorted(range(len(boxes)), key=lambda i: boxes[i][1]):
        _, top, _, bottom = boxes[index]
        best = None
        best_ratio = 0.0
        for i, (low, high, _) in enumerate(tiers):
            overlap = min(bottom, high) - max(top, low)
            min_height = min(bottom - top, high - low)
            ratio = overlap / min_height if min_height > 0 else 0.0
            close = abs(top + bottom - low - high) <= 2 * height * 0.085
            if (ratio >= 0.28 or close) and ratio >= best_ratio:
                best = i
                best_ratio = max(ratio, 0.01)
        if best is None:
            tiers.append((top, bottom, [index]))
        else:
            low, high, members = tiers[best]
            members.append(index)
            tiers[best] = (low, max(high, bottom), members)
    return [i for _, _, tier in tiers for i in sorted(tier, key=cmp_to_key(compare))]


def _analysis_windows(height: int, width: int) -> Iterator[tuple[int, int, SliceBounds | None]]:
    previous: SliceBounds | None = None
    for start, end in iter_slice_bounds(height, width, _SLICE_PARAMS):
        yield start, end, None
        if previous is not None:
            # A component spanning the entire overlap is clipped in both bands.
            yield previous[0], end, (start, previous[1])
        previous = start, end


def detect_hibi_bubbles(image: Image.Image, *, rtl: bool = False) -> list[BBox]:
    width, height = image.size
    if min(width, height) < 32:
        return []
    candidates: list[tuple[float, BBox]] = []
    for start, end, seam in _analysis_windows(height, width):
        scale = min(1.0, 340 / max(width, end - start))
        aw, ah = max(16, round(width * scale)), max(16, round((end - start) * scale))
        band = image.crop((0, start, width, end)).convert("L")
        rows = np.arange(ah) * (end - start) // ah
        columns = np.arange(aw) * width // aw
        luma = np.asarray(band, dtype=np.uint8)[np.ix_(rows, columns)]
        local = [
            candidate
            for dark in (False, True)
            for candidate in _components(
                luma, dark=dark, start=start, end=end, image_height=height, seam=seam
            )
        ]
        for score, (x1, y1, x2, y2) in _suppress(local)[:32]:
            box = clip_bbox(
                x1 * width / aw, start + y1 * (end - start) / ah,
                x2 * width / aw, start + y2 * (end - start) / ah, width, height,
            )
            if box:
                candidates.append((score, box))
    boxes = [box for _, box in _suppress(candidates)]
    return [boxes[i] for i in _reading_order(boxes, width, min(height, 2 * width), rtl)]


def _join_lines(lines: list[HibiLine], box: BBox, width: int, height: int) -> str:
    chars = "".join("".join(line.text.split()) for line in lines)
    if not chars:
        return ""
    cjk = bool(_CJK.search(chars)) and len(_CJK_BOUNDARY.findall(chars)) >= len(chars) * 0.35
    tall = sum(
        line.bbox[3] - line.bbox[1] > (line.bbox[2] - line.bbox[0]) * 1.15
        for line in lines
    )
    vertical = cjk and (
        box[3] - box[1] >= (box[2] - box[0]) * 1.05
        or (len(lines) >= 2 and tall * 2 >= len(lines))
    )

    def compare(first: HibiLine, second: HibiLine) -> int:
        a, b = first.bbox, second.bbox
        if vertical:
            dx = b[0] + b[2] - a[0] - a[2]
            return dx if abs(dx) > 2 * width * 0.015 else a[1] - b[1]
        dy = a[1] - b[1]
        return dy if abs(dy) > height * 0.012 else a[0] - b[0]

    raw = "\n".join(line.text.strip() for line in sorted(lines, key=cmp_to_key(compare)))
    if not cjk:
        return " ".join(raw.split())
    result = ""
    for part in raw.translate(_VERTICAL_PUNCTUATION).splitlines():
        part = part.strip()
        if not part:
            continue
        if result and not _CJK_BOUNDARY.search(result[-1] + part[0]):
            result += " "
        result += part
    pattern = rf"({_CJK_BOUNDARY.pattern})[ \t]+(?={_CJK_BOUNDARY.pattern})"
    return re.sub(r"[ \t]{2,}", " ", re.sub(pattern, r"\1", result)).strip()


def _near(a: BBox, b: BBox, width: int, height: int) -> bool:
    dx = max(a[0] - b[2], b[0] - a[2])
    dy = max(a[1] - b[3], b[1] - a[3])
    line_height = max(a[3] - a[1], b[3] - b[1])
    return dx <= width * 0.045 and dy <= max(height * 0.035, line_height * 1.15)


def _unique_lines(lines: Sequence[HibiLine], width: int, height: int) -> Iterator[HibiLine]:
    seen: dict[str, list[BBox]] = {}
    for line in sorted(lines, key=lambda item: -_area(item.bbox)):
        box = clip_bbox(*line.bbox, width, height)
        text = line.text.strip()
        if not box or not text:
            continue
        matches = seen.setdefault(text, [])
        if any(iou(box, other) > 0.55 or _contains_center(other, box) for other in matches):
            continue
        matches.append(box)
        yield HibiLine(text, box)


def merge_hibi_lines(
    regions: Sequence[OCRInputRegion],
    lines: Sequence[HibiLine],
    image_size: tuple[int, int],
    *,
    discover: bool = False,
    rtl: bool = False,
) -> list[HibiBlock]:
    """Only page discovery can add regions or change their order."""
    width, height = image_size
    # Keep proximity thresholds local on long strips.
    band_height = min(height, 2 * width)
    assigned: list[list[HibiLine]] = [[] for _ in regions]
    clusters: list[list[HibiLine]] = []
    for line in _unique_lines(lines, width, height):
        best = None
        best_score = 0.0
        for i, region in enumerate(regions):
            box = region.bbox
            if not _contains_center(box, line.bbox, 0.08):
                continue
            score = iou(box, line.bbox) + 0.0001 / max(0.001, _area(box) / (width * band_height))
            if score > best_score:
                best, best_score = i, score
        if best is not None:
            assigned[best].append(line)
        elif discover:
            for cluster in clusters:
                if any(_near(member.bbox, line.bbox, width, band_height) for member in cluster):
                    cluster.append(line)
                    break
            else:
                clusters.append([line])

    blocks = [
        HibiBlock(region, _join_lines(group, region.bbox, width, band_height))
        for region, group in zip(regions, assigned, strict=True)
    ]
    if not discover:
        return blocks
    for group in clusters:
        x1 = min(line.bbox[0] for line in group)
        y1 = min(line.bbox[1] for line in group)
        x2 = max(line.bbox[2] for line in group)
        y2 = max(line.bbox[3] for line in group)
        dx = max(width * 0.01, (x2 - x1) * 0.12)
        dy = max(band_height * 0.01, (y2 - y1) * 0.15)
        bbox = clip_bbox(x1 - dx, y1 - dy, x2 + dx, y2 + dy, width, height)
        if bbox:
            region = OCRInputRegion(
                f"hibi-text-{x1}-{y1}-{x2}-{y2}", bbox, detector_model_key="hibi_global"
            )
            blocks.append(HibiBlock(region, _join_lines(group, bbox, width, band_height)))
    boxes = [block.region.bbox for block in blocks]
    return [blocks[i] for i in _reading_order(boxes, width, band_height, rtl)]
