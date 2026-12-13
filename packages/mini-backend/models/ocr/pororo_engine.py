from __future__ import annotations

import threading
from collections.abc import Mapping
from typing import Protocol, cast

import numpy as np
from numpy.typing import NDArray

from core.device import DeviceInfo, resolve_torch_device
from models.errors import ModelNotInstalledError
from models.ocr.base_ocr import RegionCropOCR, RgbArray
from models.onnx_utils import translate_inference_error


class _PororoModel(Protocol):
    def run_ocr(self, image: NDArray[np.uint8]) -> object: ...
    def get_ocr_result(self) -> Mapping[str, object] | None: ...


class PororoOCREngine(RegionCropOCR):
    key = "pororo"
    name = "Pororo OCR (Korean)"

    def __init__(
        self,
        language: str = "ko",
        use_gpu: bool = False,
        device_info: DeviceInfo | None = None,
    ) -> None:
        self._language = language or "ko"
        self._use_gpu = use_gpu
        self._device_info = device_info
        self._lock = threading.Lock()
        self._model: _PororoModel | None = None

    def _resolve_target_device(self) -> str:
        torch_mod = None
        if self._use_gpu:
            import torch as torch_mod  # noqa: PLC0415

        return resolve_torch_device(
            self._device_info,
            prefer_cpu=not self._use_gpu,
            allow_cuda=True,
            allow_hip=True,
            allow_mps=True,
            torch_module=torch_mod,
        )

    def _ensure_model(self) -> _PororoModel:
        model = self._model
        if model is not None:
            return model
        with self._lock:
            if self._model is None:
                from models.ocr.pororo.main import PororoOcr

                target_device = self._resolve_target_device()
                try:
                    self._model = cast(
                        _PororoModel,
                        PororoOcr(lang=self._language, device=target_device),
                    )
                except RuntimeError as exc:
                    if str(exc).startswith("Pororo OCR models are not installed"):
                        raise ModelNotInstalledError(
                            "Pororo OCR models are not installed locally. "
                            "Install the model in the Model Manager before using it."
                        ) from exc
                    raise translate_inference_error(exc, model_key=self.key) from exc
            return self._model

    def _recognize_crop(self, crop: RgbArray, language: str) -> tuple[str, float]:
        model = self._ensure_model()
        bgr = np.ascontiguousarray(crop[:, :, ::-1])
        try:
            # PororoOcr keeps the last result as instance state: run + read must be atomic.
            with self._lock:
                model.run_ocr(bgr)
                payload = model.get_ocr_result() or {}
        except (RuntimeError, ValueError) as exc:
            raise translate_inference_error(exc, model_key=self.key) from exc

        pieces = payload.get("description")
        if not isinstance(pieces, list):
            return "", 0.0
        text = " ".join(part for part in (str(piece).strip() for piece in pieces) if part)
        return text, (1.0 if text else 0.0)
