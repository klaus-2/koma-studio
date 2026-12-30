from __future__ import annotations

from collections.abc import Sequence

import cv2
import numpy as np
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import DeviceInfo
from models.image_edit.qwen_turbo import edit_qwen_turbo
from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS, QWEN_TURBO_ID
from models.inpainting.base_inpainter import (
    BaseInpainter,
    Box,
    ImageU8,
    InpaintConfig,
    MaskU8,
)


class QwenInpainter(BaseInpainter):
    key = QWEN_TURBO_ID
    name = LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].name
    max_crop_edge = LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].max_edge_px
    pad_mod = 1
    enable_border_drift_fix = True

    def __init__(self, device: DeviceInfo, *, prefer_cpu: bool) -> None:
        self._device = device
        self._prefer_cpu = prefer_cpu

    def _inpaint_crops_batched(
        self, image: ImageU8, mask: MaskU8, boxes: Sequence[Box], config: InpaintConfig,
    ) -> ImageU8:
        return self._inpaint_crops(image, mask, boxes, config)

    def forward(self, image: ImageU8, mask: MaskU8, config: InpaintConfig) -> ImageU8:
        raise_if_cancelled()
        left, top, width, height = cv2.boundingRect(mask)
        if not width or not height:
            return image.copy()
        center_x = (left + width / 2) / image.shape[1]
        center_y = (top + height / 2) / image.shape[0]
        horizontal = "left" if center_x < 1 / 3 else "right" if center_x > 2 / 3 else "center"
        vertical = "upper" if center_y < 1 / 3 else "lower" if center_y > 2 / 3 else "middle"
        prompt = (
            f"Remove printed text, lettering and overlaid graphics in the {vertical} {horizontal} of this comic panel. "
            "Restore the background behind the lettering. Leave speech bubbles empty, keeping their original "
            "color, borders and tails. Preserve the drawing, line work, colors, faces, textures and framing. "
            "Do not add new letters, objects or symbols."
        )
        edited = edit_qwen_turbo(
            Image.fromarray(image), prompt, device_info=self._device, prefer_cpu=self._prefer_cpu,
        )
        raise_if_cancelled()
        return np.asarray(edited, dtype=np.uint8)
