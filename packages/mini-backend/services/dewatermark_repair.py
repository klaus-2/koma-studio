from __future__ import annotations

from collections.abc import Sequence
from io import BytesIO

import cv2
import numpy as np
import numpy.typing as npt
from PIL import Image, ImageDraw

from core.cancellation import raise_if_cancelled
from models.image_edit.qwen_turbo import edit_qwen_turbo, qwen_edit_session
from schemas.dewatermark import DewatermarkRoiModel
from services.dewatermark import DewatermarkError
from services.dewatermark_paper import reconstruct_isolated_paper_mark
from utils.image_codec import RGBImage

type GrayImage = npt.NDArray[np.uint8]
type BoolMask = npt.NDArray[np.bool_]
type LabelImage = npt.NDArray[np.int32]
type StatsTable = npt.NDArray[np.int32]


def _context(original: Image.Image, bounds: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    left, top, right, bottom = bounds
    side = max(576, round(1.2 * max(right - left, bottom - top)))
    start_x = max(0, min(original.width - side, (left + right - side) // 2))
    start_y = max(0, min(original.height - side, (top + bottom - side) // 2))
    return start_x, start_y, min(original.width, start_x + side), min(original.height, start_y + side)


def _prompt(
    bounds: tuple[int, int, int, int], window: tuple[int, int, int, int], background: int | None,
) -> str:
    if background is not None:
        color = "white" if background == 255 else "black"
        return (
            f"Erase the colored watermark logo, its lettering, website banner and border from the {color} speech bubble. "
            "Keep the original text and the bubble outline exactly as they are. "
            f"The cleared area must be blank {color} like the surrounding paper. "
            "Do not add drawings, objects, people or letters."
        )
    center = ((bounds[1] + bounds[3]) / 2 - window[1]) / (window[3] - window[1])
    location = "upper part" if center < 1 / 3 else "lower part" if center > 2 / 3 else "center"
    return (
        f"Remove only the superimposed watermark in the {location} of this comic panel, including its logo, "
        "lettering, website banner and translucent border. Reconstruct the original drawing beneath it. "
        "Preserve the exact positions and appearance of faces, eyes, expressions, hands, hair, line work, "
        "colors, panel edges and background. Keep all original dialogue, speech bubbles and sound effects "
        "intact. Do not crop, reframe or restyle the image."
    )


def _line_ink(gray: GrayImage, selection: BoolMask) -> BoolMask:
    core = (gray <= 100).astype(np.uint8)
    _component_count, raw_labels, raw_stats, _centroids = cv2.connectedComponentsWithStats(core)
    labels: LabelImage = np.asarray(raw_labels, dtype=np.int32)
    stats: StatsTable = np.asarray(raw_stats, dtype=np.int32)
    candidates = (
        (stats[:, cv2.CC_STAT_AREA] >= 5)
        & (stats[:, cv2.CC_STAT_WIDTH] <= 88)
        & (stats[:, cv2.CC_STAT_HEIGHT] <= 88)
    )
    candidates[0] = False
    if int(np.count_nonzero(candidates)) < 4:
        return np.zeros_like(selection)
    strokes = candidates[labels]
    line_mask = cv2.dilate(strokes.astype(np.uint8), np.ones((5, 23), np.uint8))
    _line_count, _line_labels, raw_bounds, _line_centroids = cv2.connectedComponentsWithStats(line_mask)
    bounds: StatsTable = np.asarray(raw_bounds, dtype=np.int32)
    keep = np.zeros_like(selection)
    heights = bounds[:, cv2.CC_STAT_HEIGHT]
    rows = (heights >= 11) & (heights <= 96) & (bounds[:, cv2.CC_STAT_WIDTH] >= 2.8 * heights)
    rows[0] = False
    for left, top, width, height, _area in bounds[rows]:
        area = np.s_[top : top + height, left : left + width]
        selected = selection[area]
        if not selected.any():
            continue
        ink = strokes[area]
        if int((ink & selected).sum()) < 8 or int((ink & ~selected).sum()) < 18:
            continue
        if not 0.04 < float(ink.mean()) < 0.40 or float((gray[area] >= 194).mean()) < 0.5:
            continue
        if np.unique(labels[area][ink]).size < 4:
            continue
        outline = cv2.dilate((gray[area] < 145).astype(np.uint8), np.ones((3, 3), np.uint8))
        keep[area] |= (outline > 0) & (gray[area] < 212)
    return keep


def _protect_ink(crop: Image.Image, mask: Image.Image) -> Image.Image:
    gray = np.asarray(crop.convert("L"))
    selection = np.asarray(mask) > 0
    ink = np.zeros_like(selection)
    for layer in (gray, 255 - gray):
        raise_if_cancelled()
        ink |= _line_ink(layer, selection)
        ink |= _line_ink(layer.T, selection.T).T
    return Image.fromarray((selection & ~ink).astype(np.uint8) * 255)


def _dialogue_background(crop: Image.Image, mask: Image.Image, writable: Image.Image) -> int | None:
    selected = np.asarray(mask) > 0
    if np.count_nonzero(selected & (np.asarray(writable) == 0)) < 20:
        return None
    pixels = np.asarray(crop)[selected]
    if (pixels.min(axis=1) > 218).mean() > 0.45:
        return 255
    if (pixels.max(axis=1) < 37).mean() > 0.45:
        return 0
    return None


def _check_dialogue_background(
    crop: Image.Image, edited: Image.Image, writable: Image.Image, background: int,
) -> None:
    selected = np.asarray(writable) > 0
    if not selected.any():
        return
    before = np.asarray(crop.convert("L"))[selected].astype(np.int16)
    after = np.asarray(edited.convert("L"))[selected].astype(np.int16)
    paper = np.abs(before - background) < 37
    if paper.any() and (np.abs(after[paper] - background) > 85).mean() > 0.12:
        raise DewatermarkError("Qwen changed the text area too much. Try a smaller box or use the watermark estimate.")


def _blend_selection(original: Image.Image, edited: Image.Image, mask: Image.Image) -> Image.Image:
    selected = np.asarray(mask) > 0
    distance = cv2.distanceTransform(selected.astype(np.uint8), cv2.DIST_L2, 5)
    border = selected & (distance <= 4)
    if not border.any():
        return edited
    source = np.asarray(original)
    generated = np.asarray(edited)
    shift = np.median(source[border].astype(np.float32) - generated[border], axis=0).astype(np.float32)
    if np.max(np.abs(shift)) > 12:
        return edited
    mix = np.minimum(distance / 6, 1)
    mix = (mix * mix * (3 - 2 * mix))[..., None]
    adjusted = generated.astype(np.float32) + shift
    blended = np.clip(np.rint(source + mix * (adjusted - source)), 0, 255).astype(np.uint8)
    return Image.fromarray(blended)


def repair_with_qwen(page: RGBImage, boxes: Sequence[DewatermarkRoiModel], *, seed: int = 42) -> bytes:
    height, width = page.shape[:2]
    if not boxes or any(box.x + box.width > width or box.y + box.height > height for box in boxes):
        raise DewatermarkError("Select a watermark area inside the page.")
    bounds = (
        min(box.x for box in boxes), min(box.y for box in boxes),
        max(box.x + box.width for box in boxes), max(box.y + box.height for box in boxes),
    )
    original = Image.fromarray(page)
    window = _context(original, bounds)
    crop_width, crop_height = window[2] - window[0], window[3] - window[1]
    if max(crop_width, crop_height) > 3 * min(crop_width, crop_height) or crop_width * crop_height > 4_000_000:
        raise DewatermarkError("Select nearby watermark areas in the same panel for each Qwen edit.")
    crop = original.crop(window)
    mask = Image.new("L", crop.size)
    brush = ImageDraw.Draw(mask)
    for box in boxes:
        left, top = box.x - window[0], box.y - window[1]
        brush.rectangle((left, top, left + box.width - 1, top + box.height - 1), fill=255)
    writable = _protect_ink(crop, mask)
    background = _dialogue_background(crop, mask, writable)
    paper_pixels: RGBImage | None = None
    if background is None:
        paper_pixels = reconstruct_isolated_paper_mark(
            np.asarray(crop, dtype=np.uint8),
            np.asarray(mask) > 0,
            np.asarray(writable) > 0,
            len(boxes),
        )
    if paper_pixels is not None:
        with qwen_edit_session():
            raise_if_cancelled()
            original.paste(Image.fromarray(paper_pixels), window, writable)
    else:
        edited = edit_qwen_turbo(crop, _prompt(bounds, window, background), seed=seed)
        raise_if_cancelled()
        if background is not None:
            _check_dialogue_background(crop, edited, writable, background)
        blended = _blend_selection(crop, edited, mask)
        original.paste(blended, window, writable)
    payload = BytesIO()
    original.save(payload, format="PNG")
    return payload.getvalue()
