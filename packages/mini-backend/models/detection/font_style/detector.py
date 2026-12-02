"""YuzuMarker FontDetection inference engine.

Loads the SafeTensors weights from ``fffonion/yuzumarker-font-detection`` and
produces :class:`FontStylePrediction` for cropped text-block images.

The model outputs 6162 values per image:
  [0:6150]   font classification logits
  [6150:6152] text direction logits (horizontal, vertical)
  [6152:6162] regression values (color, size, stroke, spacing, angle)
"""
from __future__ import annotations

import json
import logging
import math
from dataclasses import replace
from pathlib import Path
import statistics
from typing import Protocol, Sequence

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import (
    OnnxProviderSpec,
    get_device_info,
    get_onnx_execution_providers,
)
from models.detection.font_style.types import FontCandidate, FontLabel, FontStylePrediction

logger = logging.getLogger(__name__)

# ── Constants ────────────────────────────────────────────────────────────────

FONT_COUNT = 6_150
DIRECTION_START = FONT_COUNT          # 6150
REGRESSION_START = FONT_COUNT + 2     # 6152
REGRESSION_DIM = 10
TOTAL_OUTPUT = FONT_COUNT + 2 + REGRESSION_DIM  # 6162

MODEL_INPUT_SIZE = 512  # ResNet50 default

NEAR_BLACK_THRESHOLD = 12
NEAR_WHITE_THRESHOLD = 12
GRAY_NEAR_BLACK_THRESHOLD = 60
GRAY_NEAR_WHITE_THRESHOLD = 60
COLOR_SIMILARITY_THRESHOLD = 16
_CROP_PADDINGS: tuple[float, ...] = (0.0, 0.03, 0.07, 0.12, 0.20)
_EMPIRICAL_BAYES_ALPHA = 0.15
_KANJI_MINCHO_FACTOR = 0.995
_BOLD_STROKE_RATIO = 1.3


def _han_ratio(text: str) -> float:
    stripped = "".join(ch for ch in text if not ch.isspace())
    if not stripped:
        return 0.0
    han_count = sum(1 for ch in stripped if "\u4e00" <= ch <= "\u9fff")
    return han_count / len(stripped)


def _is_mincho_candidate(candidate: FontCandidate) -> bool:
    return candidate.serif or "mincho" in candidate.name.lower()


def estimate_stroke_width(crop_rgb: np.ndarray) -> float:
    if crop_rgb.size == 0:
        return 0.0
    gray = cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2GRAY) if crop_rgb.ndim == 3 else crop_rgb
    _, thresh = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    border = np.concatenate([thresh[0, :], thresh[-1, :], thresh[:, 0], thresh[:, -1]])
    if float(np.mean(border)) < 128.0:
        fg = np.where(thresh > 127, np.uint8(1), np.uint8(0))
    else:
        fg = np.where(thresh < 128, np.uint8(1), np.uint8(0))
    if int(np.count_nonzero(fg)) < 4:
        return 0.0
    dist = cv2.distanceTransform(fg, cv2.DIST_L2, 3)
    values = dist[fg > 0]
    if values.size == 0:
        return 0.0
    return float(np.median(values) * 2.0)


def _padded_crop_variants(image: Image.Image) -> list[Image.Image]:
    rgb = np.asarray(image.convert("RGB"), dtype=np.uint8)
    h, w = rgb.shape[:2]
    variants: list[Image.Image] = []
    for ratio in _CROP_PADDINGS:
        if ratio <= 0.0:
            variants.append(Image.fromarray(rgb))
            continue
        pad_y = max(1, int(round(h * ratio)))
        pad_x = max(1, int(round(w * ratio)))
        padded = cv2.copyMakeBorder(
            rgb,
            pad_y,
            pad_y,
            pad_x,
            pad_x,
            cv2.BORDER_REPLICATE,
        )
        variants.append(Image.fromarray(padded))
    return variants


def refine_page_font_styles(
    predictions: Sequence[FontStylePrediction],
    *,
    ocr_texts: Sequence[str] | None = None,
    stroke_widths: Sequence[float] | None = None,
    smoothing_alpha: float = _EMPIRICAL_BAYES_ALPHA,
) -> list[tuple[FontStylePrediction, bool]]:
    if not predictions:
        return []

    prior_scores: dict[str, float] = {}
    for pred in predictions:
        for cand in pred.font_candidates:
            key = "mincho" if _is_mincho_candidate(cand) else "gothic"
            prior_scores[key] = prior_scores.get(key, 0.0) + cand.probability
    total_prior = sum(prior_scores.values()) or 1.0
    page_prior = {k: v / total_prior for k, v in prior_scores.items()}

    valid_strokes = [w for w in (stroke_widths or ()) if w > 0.0]
    dialogue_median = statistics.median(valid_strokes) if valid_strokes else 0.0

    refined: list[tuple[FontStylePrediction, bool]] = []
    for idx, pred in enumerate(predictions):
        han_frac = _han_ratio(ocr_texts[idx]) if ocr_texts and idx < len(ocr_texts) else 0.0
        updated_candidates: list[FontCandidate] = []
        for cand in pred.font_candidates:
            cat = "mincho" if _is_mincho_candidate(cand) else "gothic"
            smoothed = (1.0 - smoothing_alpha) * cand.probability + smoothing_alpha * page_prior.get(cat, 0.5)
            if han_frac >= 0.40 and cat == "mincho":
                smoothed *= _KANJI_MINCHO_FACTOR
            updated_candidates.append(replace(cand, probability=smoothed))
        updated_candidates.sort(key=lambda item: item.probability, reverse=True)
        is_bold = bool(
            dialogue_median > 0.0
            and stroke_widths is not None
            and idx < len(stroke_widths)
            and stroke_widths[idx] >= _BOLD_STROKE_RATIO * dialogue_median
        )
        refined.append((replace(pred, font_candidates=updated_candidates), is_bold))
    return refined


# ── Bundled model paths ─────────────────────────────────────────────────────

def _resolve_bundled_model_dir() -> Path:
    """Return the directory containing bundled YuzuMarker weights."""
    return Path(__file__).resolve().parent / "weights"


# ── Preprocessing ────────────────────────────────────────────────────────────

def _preprocess_image(image: Image.Image, target_size: int = MODEL_INPUT_SIZE) -> np.ndarray:
    """Resize, normalize and convert to (1, 3, H, W) float32 tensor."""
    img = image.convert("RGB").resize((target_size, target_size), Image.BICUBIC)
    arr = np.asarray(img, dtype=np.float32)          # (H, W, 3) in [0, 255]
    arr = arr.transpose(2, 0, 1)                     # (3, H, W)
    arr = arr / 255.0                                 # [0, 1]
    return arr[np.newaxis, ...]                       # (1, 3, H, W)


# ── Post-processing helpers ──────────────────────────────────────────────────

def _sigmoid(x: float) -> float:
    if x >= 0:
        return 1.0 / (1.0 + math.exp(-x))
    ex = math.exp(x)
    return ex / (1.0 + ex)


def _softmax_topk(logits: np.ndarray, k: int) -> list[tuple[int, float]]:
    """Stable softmax then top-k selection."""
    max_val = float(np.max(logits))
    exps = np.exp(logits - max_val)
    probs = exps / float(np.sum(exps))
    top_indices = np.argpartition(-probs, k)[:k]
    top_indices = top_indices[np.argsort(-probs[top_indices])]
    return [(int(idx), float(probs[idx])) for idx in top_indices]


def _clamp_color_channel(val: float) -> int:
    return max(0, min(255, round(val * 255.0)))


def _is_grayscale(r: int, g: int, b: int) -> bool:
    return (max(r, g, b) - min(r, g, b)) <= 10


def _normalize_color(r: int, g: int, b: int) -> tuple[int, int, int]:
    """Clamp near-black/near-white colors like the koharu pipeline."""
    grayscale = _is_grayscale(r, g, b)
    black_thresh = GRAY_NEAR_BLACK_THRESHOLD if grayscale else NEAR_BLACK_THRESHOLD
    white_thresh = GRAY_NEAR_WHITE_THRESHOLD if grayscale else NEAR_WHITE_THRESHOLD

    if r <= black_thresh and g <= black_thresh and b <= black_thresh:
        return (0, 0, 0)
    if r >= (255 - white_thresh) and g >= (255 - white_thresh) and b >= (255 - white_thresh):
        return (255, 255, 255)
    return (r, g, b)


def _colors_similar(c1: tuple[int, int, int], c2: tuple[int, int, int]) -> bool:
    return all(abs(a - b) <= COLOR_SIMILARITY_THRESHOLD for a, b in zip(c1, c2))


# ── Detector ─────────────────────────────────────────────────────────────────

class _InferenceBackend(Protocol):
    def run(self, batch: NDArray[np.float32]) -> NDArray[np.float32]: ...


class _OnnxBackend:
    __slots__ = ("_input_name", "_session")

    def __init__(self, path: Path, providers: Sequence[OnnxProviderSpec]) -> None:
        from models.onnx_utils import (  # noqa: PLC0415 - optional heavy dependency
            create_session_with_trt_fallback,
        )

        self._session = create_session_with_trt_fallback(str(path), list(providers))
        self._input_name: str = self._session.get_inputs()[0].name

    def run(self, batch: NDArray[np.float32]) -> NDArray[np.float32]:
        return np.asarray(
            self._session.run(None, {self._input_name: batch})[0], dtype=np.float32
        )


class _TorchBackend:
    __slots__ = ("_model", "_torch")

    def __init__(self, path: Path) -> None:
        import torch  # noqa: PLC0415 - optional heavy dependency
        from safetensors.torch import load_file  # noqa: PLC0415

        from models.detection.font_style.resnet_model import build_resnet50_font_model

        model = build_resnet50_font_model(TOTAL_OUTPUT)
        model.load_state_dict(load_file(str(path)), strict=False)
        model.eval()
        self._model = model
        self._torch = torch

    def run(self, batch: NDArray[np.float32]) -> NDArray[np.float32]:
        with self._torch.no_grad():
            return (
                self._model(self._torch.from_numpy(batch)).cpu().numpy().astype(np.float32)
            )


class YuzuFontStyleDetector:
    """Font/color/style detector backed by the YuzuMarker SafeTensors model.

    The model weights are expected to be bundled inside
    ``models/detection/font_style/weights/``.
    """

    def __init__(
        self,
        model_dir: str | Path | None = None,
        providers: Sequence[OnnxProviderSpec] | None = None,
    ) -> None:
        self._model_dir = Path(model_dir) if model_dir else _resolve_bundled_model_dir()
        self._providers = (
            list(providers) if providers else get_onnx_execution_providers(get_device_info())
        )
        self._backend: _InferenceBackend | None = None
        self._font_labels: list[FontLabel] | None = None

    # ── Lazy loading ─────────────────────────────────────────────────────

    def _ensure_loaded(self) -> None:
        if self._backend is not None:
            return
        self._load_model()
        self._load_labels()

    def _load_model(self) -> None:
        """Load ONNX export first, falling back to SafeTensors with torch."""
        onnx_path = self._model_dir / "yuzumarker-font-detection.onnx"
        if onnx_path.is_file():
            self._backend = _OnnxBackend(onnx_path, self._providers)
            logger.info("YuzuMarker font detector loaded (ONNX) from %s", onnx_path)
            return

        safetensors_path = self._model_dir / "yuzumarker-font-detection.safetensors"
        if safetensors_path.is_file():
            self._backend = _TorchBackend(safetensors_path)
            logger.info("YuzuMarker font detector loaded (SafeTensors/PyTorch) from %s", safetensors_path)
            return

        raise FileNotFoundError(
            f"YuzuMarker font detection model not found in {self._model_dir}. "
            "Expected yuzumarker-font-detection.onnx or .safetensors"
        )

    def _load_labels(self) -> None:
        labels_path = self._model_dir / "font-labels-ex.json"
        if not labels_path.exists():
            logger.warning("Font labels not found at %s – predictions will use numeric IDs", labels_path)
            self._font_labels = []
            return
        with open(labels_path, encoding="utf-8") as f:
            raw = json.load(f)
        self._font_labels = [
            FontLabel(
                path=str(entry.get("path", f"font_{i}")),
                language=entry.get("language"),
                serif=bool(entry.get("serif", False)),
            )
            for i, entry in enumerate(raw)
        ]
        logger.info("Loaded %d font labels", len(self._font_labels))

    # ── Inference ────────────────────────────────────────────────────────

    def _run_model(self, input_tensor: np.ndarray) -> np.ndarray:
        """Run inference and return (batch, 6162) output."""
        assert self._backend is not None  # _ensure_loaded guarantees it
        return np.asarray(self._backend.run(np.asarray(input_tensor, dtype=np.float32)))

    def detect(
        self,
        images: Sequence[Image.Image],
        original_widths: Sequence[int] | None = None,
        top_k: int = 1,
        *,
        multi_crop: bool = True,
    ) -> list[FontStylePrediction]:
        if not images:
            return []

        self._ensure_loaded()

        widths = list(original_widths) if original_widths else [img.width for img in images]
        predictions: list[FontStylePrediction] = []
        if not multi_crop:
            batched = np.concatenate(
                [_preprocess_image(img, MODEL_INPUT_SIZE) for img in images],
                axis=0,
            )
            raw_output = self._run_model(batched.astype(np.float32))
            for i in range(len(images)):
                predictions.append(self._decode_row(raw_output[i], widths[i], top_k))
            return predictions

        for i, img in enumerate(images):
            raise_if_cancelled()
            variants = _padded_crop_variants(img)
            batched = np.concatenate(
                [_preprocess_image(variant, MODEL_INPUT_SIZE) for variant in variants],
                axis=0,
            )
            raw_output = self._run_model(batched.astype(np.float32))
            averaged_row = np.mean(raw_output, axis=0)
            predictions.append(self._decode_row(averaged_row, widths[i], top_k))
        return predictions

    def detect_with_page_context(
        self,
        page_rgb: np.ndarray,
        bboxes: Sequence[tuple[int, int, int, int]],
        top_k: int = 1,
    ) -> list[FontStylePrediction]:
        if not bboxes:
            return []
        self._ensure_loaded()
        img_h, img_w = page_rgb.shape[:2]
        predictions: list[FontStylePrediction] = []
        for x1, y1, x2, y2 in bboxes:
            raise_if_cancelled()
            bw = max(1, x2 - x1)
            bh = max(1, y2 - y1)
            tensors: list[np.ndarray] = []
            for ratio in _CROP_PADDINGS:
                pad_x = int(round(bw * ratio))
                pad_y = int(round(bh * ratio))
                cx1 = max(0, x1 - pad_x)
                cy1 = max(0, y1 - pad_y)
                cx2 = min(img_w, x2 + pad_x)
                cy2 = min(img_h, y2 + pad_y)
                crop = Image.fromarray(page_rgb[cy1:cy2, cx1:cx2])
                tensors.append(_preprocess_image(crop, MODEL_INPUT_SIZE))
            raw_output = self._run_model(np.concatenate(tensors, axis=0).astype(np.float32))
            averaged_row = np.mean(raw_output, axis=0)
            predictions.append(self._decode_row(averaged_row, bw, top_k))
        return predictions

    def _decode_row(self, row: np.ndarray, original_width: int, top_k: int) -> FontStylePrediction:
        """Decode a single output row into a FontStylePrediction."""
        # ── Font classification ──
        font_logits = row[:FONT_COUNT]
        top_fonts = _softmax_topk(font_logits, min(top_k, FONT_COUNT))
        labels = self._font_labels or []
        candidates = []
        for idx, prob in top_fonts:
            label = labels[idx] if idx < len(labels) else FontLabel(path=f"font_{idx}")
            candidates.append(FontCandidate(
                index=idx,
                name=label.path,
                probability=prob,
                language=label.language,
                serif=label.serif,
            ))

        # ── Direction ──
        direction = "vertical" if row[DIRECTION_START + 1] > row[DIRECTION_START] else "horizontal"

        # ── Regression ──
        reg = [max(0.0, min(1.0, _sigmoid(float(row[REGRESSION_START + j])))) for j in range(REGRESSION_DIM)]

        text_r = _clamp_color_channel(reg[0])
        text_g = _clamp_color_channel(reg[1])
        text_b = _clamp_color_channel(reg[2])
        font_size_px = reg[3] * original_width
        stroke_width_px = reg[4] * original_width
        stroke_r = _clamp_color_channel(reg[5])
        stroke_g = _clamp_color_channel(reg[6])
        stroke_b = _clamp_color_channel(reg[7])
        line_spacing_px = reg[8] * original_width
        angle_degrees = (reg[9] - 0.5) * 180.0

        # ── Normalize colors ──
        text_color = _normalize_color(text_r, text_g, text_b)
        stroke_color = _normalize_color(stroke_r, stroke_g, stroke_b)

        # ── Remove stroke if similar to text ──
        if stroke_width_px > 0.0 and _colors_similar(text_color, stroke_color):
            stroke_width_px = 0.0
            stroke_color = text_color

        # ── Line height ──
        line_height = (1.0 + line_spacing_px / font_size_px) if font_size_px > 0 else 1.2

        return FontStylePrediction(
            text_color_r=text_color[0],
            text_color_g=text_color[1],
            text_color_b=text_color[2],
            stroke_color_r=stroke_color[0],
            stroke_color_g=stroke_color[1],
            stroke_color_b=stroke_color[2],
            stroke_width_px=stroke_width_px,
            font_size_px=font_size_px,
            line_height=line_height,
            angle_degrees=angle_degrees,
            direction=direction,
            font_candidates=candidates,
        )
