from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Final, Literal

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec
from models.detection.storage import resolve_detection_model_dir
from models.errors import ModelNotInstalledError
from models.onnx_utils import create_session_with_trt_fallback

type BackgroundType = Literal["Solid", "Gradient", "Artwork"]
type RgbTuple = tuple[int, int, int]

_INPUT_H: Final[int] = 64
_INPUT_W: Final[int] = 160
_BG_TYPES: Final[tuple[BackgroundType, ...]] = ("Solid", "Gradient", "Artwork")


@dataclass(frozen=True, slots=True)
class StyleClassification8Head:
    is_bold: bool
    is_italic: bool
    has_stroke: bool
    has_shadow: bool
    has_glow: bool
    bg_type: BackgroundType
    text_color: RgbTuple
    effect_color: RgbTuple
    bg_color: RgbTuple
    bg_color_a: RgbTuple
    bg_color_b: RgbTuple
    gradient_angle_deg: float

    def to_dict(self) -> dict[str, object]:
        return {
            "is_bold": self.is_bold,
            "is_italic": self.is_italic,
            "has_stroke": self.has_stroke,
            "has_shadow": self.has_shadow,
            "has_glow": self.has_glow,
            "bg_type": self.bg_type,
            "text_color": list(self.text_color),
            "effect_color": list(self.effect_color),
            "bg_color": list(self.bg_color),
            "bg_color_a": list(self.bg_color_a),
            "bg_color_b": list(self.bg_color_b),
            "gradient_angle_deg": round(self.gradient_angle_deg, 2),
        }


def _to_rgb_tuple(vec: NDArray[np.float32]) -> RgbTuple:
    clamped = np.clip(vec[:3], 0.0, 1.0)
    r, g, b = (int(round(float(v) * 255.0)) for v in clamped)
    return (r, g, b)


def decode_8head_outputs(
    outputs: Sequence[NDArray[np.float32]],
) -> list[StyleClassification8Head]:
    if len(outputs) < 8:
        raise ValueError(f"Expected 8 output tensors, got {len(outputs)}")
    flags_arr = np.asarray(outputs[0], dtype=np.float32)
    bg_logits = np.asarray(outputs[1], dtype=np.float32)
    text_rgb = np.asarray(outputs[2], dtype=np.float32)
    effect_rgb = np.asarray(outputs[3], dtype=np.float32)
    bg_rgb = np.asarray(outputs[4], dtype=np.float32)
    bg_a_rgb = np.asarray(outputs[5], dtype=np.float32)
    bg_b_rgb = np.asarray(outputs[6], dtype=np.float32)
    angle_arr = np.asarray(outputs[7], dtype=np.float32)

    batch = flags_arr.shape[0]
    results: list[StyleClassification8Head] = []
    for i in range(batch):
        probs = 1.0 / (1.0 + np.exp(-np.clip(flags_arr[i], -60.0, 60.0)))
        bg_idx = int(np.argmax(bg_logits[i, :3]))
        ang_vec = angle_arr[i]
        if ang_vec.ndim >= 1 and ang_vec.size >= 2:
            angle_deg = math.degrees(math.atan2(float(ang_vec.flat[0]), float(ang_vec.flat[1])))
        else:
            angle_deg = float(ang_vec.flat[0]) * 180.0
        results.append(
            StyleClassification8Head(
                is_bold=bool(probs[0] > 0.5),
                is_italic=bool(probs[1] > 0.5),
                has_stroke=bool(probs[2] > 0.5),
                has_shadow=bool(probs[3] > 0.5),
                has_glow=bool(probs[4] > 0.5),
                bg_type=_BG_TYPES[bg_idx],
                text_color=_to_rgb_tuple(text_rgb[i]),
                effect_color=_to_rgb_tuple(effect_rgb[i]),
                bg_color=_to_rgb_tuple(bg_rgb[i]),
                bg_color_a=_to_rgb_tuple(bg_a_rgb[i]),
                bg_color_b=_to_rgb_tuple(bg_b_rgb[i]),
                gradient_angle_deg=angle_deg,
            )
        )
    return results


class StyleClassifier8Head:
    key: Final[str] = "style_classifier_8head"

    def __init__(
        self,
        *,
        providers: Sequence[OnnxProviderSpec] = ("CPUExecutionProvider",),
    ) -> None:
        self._providers = tuple(providers)
        self._session: Any = None

    def _ensure_session(self) -> Any:
        if self._session is not None:
            return self._session
        model_dir = resolve_detection_model_dir(self.key)
        model_path = None if model_dir is None else model_dir / "text_styling_model.onnx"
        if model_path is None or not model_path.is_file():
            raise ModelNotInstalledError(
                f"Style classifier '{self.key}' weights are not installed."
            )
        self._session = create_session_with_trt_fallback(str(model_path), self._providers)
        return self._session

    def classify_crops(self, crops: Sequence[Image.Image]) -> list[StyleClassification8Head]:
        if not crops:
            return []
        raise_if_cancelled()
        session = self._ensure_session()
        mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
        std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
        batch_tensors: list[NDArray[np.float32]] = []
        for crop in crops:
            resized = crop.convert("RGB").resize((_INPUT_W, _INPUT_H), Image.Resampling.BILINEAR)
            arr = np.asarray(resized, dtype=np.float32) * np.float32(1.0 / 255.0)
            arr = (arr - mean) / std
            batch_tensors.append(arr.transpose(2, 0, 1))
        tensor = np.ascontiguousarray(np.stack(batch_tensors, axis=0))
        raise_if_cancelled()
        input_name = session.get_inputs()[0].name
        outputs = session.run(None, {input_name: tensor})
        return decode_8head_outputs([np.asarray(out, dtype=np.float32) for out in outputs])
