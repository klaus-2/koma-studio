from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import ClassVar, Final

import cv2
import numpy as np

from core.device import OnnxProviderSpec
from models.inpainting.base_inpainter import Box, ImageU8, InpaintConfig, MaskU8
from models.inpainting.lama.inpainter import LaMaInpainter
from models.onnx_f32_patch import ensure_float32_cast_onnx
from models.onnx_utils import OutputRange

MAX_WINDOW_PIXELS: Final[int] = 1_048_576


def adaptive_reflect_pad_radius(border_sigma: float) -> int:
    if border_sigma <= 0.0:
        return 7
    return min(7 + int(border_sigma * 0.2), 20)


def joint_reflect_pad(
    image: ImageU8,
    mask: MaskU8,
    pad_px: int,
) -> tuple[ImageU8, MaskU8]:
    if pad_px <= 0:
        return image, mask
    padded_img = np.asarray(
        cv2.copyMakeBorder(image, pad_px, pad_px, pad_px, pad_px, cv2.BORDER_REFLECT_101),
        dtype=np.uint8,
    )
    padded_mask = np.asarray(
        cv2.copyMakeBorder(mask, pad_px, pad_px, pad_px, pad_px, cv2.BORDER_REFLECT_101),
        dtype=np.uint8,
    )
    return padded_img, padded_mask


def unpad_reflect(image: ImageU8, pad_px: int) -> ImageU8:
    if pad_px <= 0:
        return image
    h, w = image.shape[:2]
    if h <= 2 * pad_px or w <= 2 * pad_px:
        return image
    return image[pad_px : h - pad_px, pad_px : w - pad_px].copy()


def clamp_crop_to_panel(
    crop_box: Box,
    panel_boxes: Sequence[Box],
    image_size: tuple[int, int],
    *,
    max_pixels: int = MAX_WINDOW_PIXELS,
) -> Box:
    img_w, img_h = image_size
    x1, y1, x2, y2 = crop_box
    x1 = max(0, min(img_w - 1, x1))
    y1 = max(0, min(img_h - 1, y1))
    x2 = max(x1 + 1, min(img_w, x2))
    y2 = max(y1 + 1, min(img_h, y2))

    if panel_boxes:
        best_panel: Box | None = None
        best_area = 0
        for px1, py1, px2, py2 in panel_boxes:
            ix1 = max(x1, px1)
            iy1 = max(y1, py1)
            ix2 = min(x2, px2)
            iy2 = min(y2, py2)
            if ix2 > ix1 and iy2 > iy1:
                area = (ix2 - ix1) * (iy2 - iy1)
                if area > best_area:
                    best_area = area
                    best_panel = (px1, py1, px2, py2)
        if best_panel is not None:
            px1, py1, px2, py2 = best_panel
            x1 = max(x1, px1)
            y1 = max(y1, py1)
            x2 = min(x2, px2)
            y2 = min(y2, py2)
            if x2 <= x1 or y2 <= y1:
                x1, y1, x2, y2 = crop_box

    cw = x2 - x1
    ch = y2 - y1
    if cw * ch > max_pixels:
        scale = (max_pixels / float(cw * ch)) ** 0.5
        nw = max(1, int(cw * scale))
        nh = max(1, int(ch * scale))
        cx = (x1 + x2) // 2
        cy = (y1 + y2) // 2
        x1 = max(0, min(img_w - nw, cx - nw // 2))
        y1 = max(0, min(img_h - nh, cy - nh // 2))
        x2 = x1 + nw
        y2 = y1 + nh
    return x1, y1, x2, y2


class LaMaLargeOnnxInpainter(LaMaInpainter):
    key: str = "lama_large_onnx"
    name: str = "LaMa Large Dynamic (ONNX)"
    max_crop_edge: ClassVar[int | None] = 1024
    max_batch_edge: ClassVar[int | None] = 1024

    def __init__(
        self,
        model_path: Path | str,
        providers: Sequence[OnnxProviderSpec],
        *,
        key: str | None = None,
        name: str | None = None,
        output_range: OutputRange = OutputRange.ZERO_ONE,
    ) -> None:
        resolved_path = Path(model_path)
        if resolved_path.is_file():
            resolved_path = ensure_float32_cast_onnx(resolved_path)
        super().__init__(
            model_path=resolved_path,
            providers=providers,
            key=key or self.key,
            name=name or self.name,
            output_range=output_range,
        )

    def forward(
        self,
        image: ImageU8,
        mask: MaskU8,
        config: InpaintConfig,
    ) -> ImageU8:
        orig_h, orig_w = image.shape[:2]
        binary = (mask >= 128).astype(np.uint8) * 255
        k_ring = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        ring = (cv2.dilate(binary, k_ring) > 0) & (binary == 0)
        border_sigma = (
            float(np.std(cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)[ring]))
            if np.any(ring)
            else 0.0
        )
        pad_px = adaptive_reflect_pad_radius(border_sigma)
        padded_img, padded_mask = joint_reflect_pad(image, mask, pad_px)
        rem_h = (-padded_img.shape[0]) % self.pad_mod
        rem_w = (-padded_img.shape[1]) % self.pad_mod
        if rem_h or rem_w:
            padded_img = np.asarray(
                cv2.copyMakeBorder(padded_img, 0, rem_h, 0, rem_w, cv2.BORDER_REFLECT_101),
                dtype=np.uint8,
            )
            padded_mask = np.asarray(
                cv2.copyMakeBorder(padded_mask, 0, rem_h, 0, rem_w, cv2.BORDER_REFLECT_101),
                dtype=np.uint8,
            )
        pred_padded = super().forward(padded_img, padded_mask, config)
        return pred_padded[pad_px : pad_px + orig_h, pad_px : pad_px + orig_w].copy()
