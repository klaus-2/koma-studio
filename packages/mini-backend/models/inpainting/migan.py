from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Any, ClassVar

import cv2
import numpy as np

from core.device import OnnxProviderSpec
from models.inpainting.base_inpainter import BaseInpainter, ImageU8, InpaintConfig, MaskU8
from models.onnx_utils import create_session_with_trt_fallback


class MiGanInpainter(BaseInpainter):
    key: ClassVar[str] = "migan_onnx"
    name: ClassVar[str] = "MI-GAN (ONNX)"
    pad_mod: ClassVar[int] = 8
    max_crop_edge: ClassVar[int | None] = 512
    max_batch_edge: ClassVar[int | None] = 512

    def __init__(
        self,
        model_path: Path | str,
        providers: Sequence[OnnxProviderSpec],
    ) -> None:
        self._model_path = Path(model_path)
        self._providers = tuple(providers)
        self._session: Any = None

    def _ensure_session(self) -> Any:
        if self._session is None:
            self._session = create_session_with_trt_fallback(
                str(self._model_path), self._providers
            )
        return self._session

    def forward(
        self,
        image: ImageU8,
        mask: MaskU8,
        config: InpaintConfig,
    ) -> ImageU8:
        del config
        session = self._ensure_session()
        height, width = image.shape[:2]
        inputs = session.get_inputs()
        target_h, target_w = height, width
        if len(inputs) > 0 and len(inputs[0].shape) == 4:
            sh, sw = inputs[0].shape[2], inputs[0].shape[3]
            if isinstance(sh, int) and isinstance(sw, int) and sh > 0 and sw > 0:
                target_h, target_w = sh, sw

        if (target_h, target_w) != (height, width):
            run_img = cv2.resize(image, (target_w, target_h), interpolation=cv2.INTER_LINEAR)
            run_mask = cv2.resize(mask, (target_w, target_h), interpolation=cv2.INTER_NEAREST)
        else:
            run_img = image
            run_mask = mask

        img_tensor = np.ascontiguousarray(run_img.transpose(2, 0, 1)[np.newaxis], dtype=np.uint8)
        inv_mask = np.where(run_mask >= 128, np.uint8(0), np.uint8(255))
        mask_tensor = np.ascontiguousarray(inv_mask[np.newaxis, np.newaxis], dtype=np.uint8)

        feed: dict[str, Any] = {}
        if len(inputs) >= 2:
            feed[inputs[0].name] = img_tensor
            feed[inputs[1].name] = mask_tensor
        else:
            feed[inputs[0].name] = img_tensor

        output = np.asarray(session.run(None, feed)[0])
        if output.ndim == 4:
            output = output[0]
        if output.shape[0] == 3:
            output = output.transpose(1, 2, 0)
        if output.dtype != np.uint8:
            if float(np.max(output)) <= 1.5:
                output = np.clip(output * 255.0, 0.0, 255.0).astype(np.uint8)
            else:
                output = np.clip(output, 0.0, 255.0).astype(np.uint8)
        if output.shape[:2] != (height, width):
            output = np.asarray(
                cv2.resize(output, (width, height), interpolation=cv2.INTER_LINEAR),
                dtype=np.uint8,
            )
        return np.ascontiguousarray(output, dtype=np.uint8)
