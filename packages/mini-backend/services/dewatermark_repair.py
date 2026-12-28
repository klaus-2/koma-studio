from __future__ import annotations

from collections.abc import Sequence
from io import BytesIO

import cv2
import numpy as np
from PIL import Image, ImageDraw

from core.cancellation import raise_if_cancelled
from models.image_edit.qwen_turbo import edit_qwen_turbo
from schemas.dewatermark import DewatermarkRoiModel
from services.dewatermark import DewatermarkError
from utils.image_codec import RGBImage


def _context(original: Image.Image, bounds: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    left, top, right, bottom = bounds
    side = max(576, round(1.2 * max(right - left, bottom - top)))
    start_x = max(0, min(original.width - side, (left + right - side) // 2))
    start_y = max(0, min(original.height - side, (top + bottom - side) // 2))
    return start_x, start_y, min(original.width, start_x + side), min(original.height, start_y + side)


def _prompt(bounds: tuple[int, int, int, int], window: tuple[int, int, int, int]) -> str:
    center = ((bounds[1] + bounds[3]) / 2 - window[1]) / (window[3] - window[1])
    location = "upper part" if center < 1 / 3 else "lower part" if center > 2 / 3 else "center"
    return (
        f"Remove only the superimposed watermark in the {location} of this comic panel, including its logo, "
        "lettering, website banner and translucent border. Reconstruct the original drawing beneath it. "
        "Preserve the exact positions and appearance of faces, eyes, expressions, hands, hair, line work, "
        "colors, panel edges and background. Keep all original dialogue, speech bubbles and sound effects "
        "intact. Do not crop, reframe or restyle the image."
    )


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
    edited = edit_qwen_turbo(crop, _prompt(bounds, window), seed=seed)
    raise_if_cancelled()
    mask = Image.new("L", crop.size)
    brush = ImageDraw.Draw(mask)
    for box in boxes:
        left, top = box.x - window[0], box.y - window[1]
        brush.rectangle((left, top, left + box.width - 1, top + box.height - 1), fill=255)
    original.paste(_blend_selection(crop, edited, mask), window, mask)
    payload = BytesIO()
    original.save(payload, format="PNG")
    return payload.getvalue()
