from __future__ import annotations

import base64
import hashlib
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, ClassVar, Final, Literal

import cv2
import numpy as np
from numpy.typing import NDArray

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec
from models.engine_cache import LruEngineCache
from models.errors import ModelNotInstalledError
from models.geometry import BBox
from models.onnx_utils import create_session_with_trt_fallback
from models.segmentation.base_segmenter import (
    BaseSegmenter,
    SegmentInputRegion,
    SegmentResultRegion,
)
from models.segmentation.storage import resolve_segmentation_model_dir
from utils.image_codec import MaskImage, RGBImage, decode_rgb


def _encode_mask_base64(mask: MaskImage) -> str:
    ok, encoded = cv2.imencode(".png", mask)
    if not ok:
        raise RuntimeError("Failed to encode interactive segmentation mask")
    return base64.b64encode(encoded.tobytes()).decode("ascii")

SAM2_TEXT_MODEL_ID: Final[str] = "sam2_text"
_SAM2_INPUT_SIZE: Final[int] = 1024
_IMAGENET_MEAN: Final[NDArray[np.float32]] = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD: Final[NDArray[np.float32]] = np.array([0.229, 0.224, 0.225], dtype=np.float32)


@dataclass(frozen=True, slots=True)
class InteractivePoint:
    x: int
    y: int
    label: Literal[0, 1] = 1


@dataclass(frozen=True, slots=True)
class InteractiveSegmentResult:
    mask: MaskImage
    mask_base64: str
    bbox: BBox
    score: float
    model_key: str = SAM2_TEXT_MODEL_ID


def _fallback_interactive_mask(
    image_rgb: RGBImage,
    *,
    points: Sequence[InteractivePoint],
    bbox: BBox | None,
) -> tuple[MaskImage, float]:
    img_h, img_w = image_rgb.shape[:2]
    mask = np.zeros((img_h, img_w), dtype=np.uint8)
    gray = cv2.cvtColor(image_rgb, cv2.COLOR_RGB2GRAY)

    if bbox is not None:
        x1 = max(0, min(img_w - 1, bbox[0]))
        y1 = max(0, min(img_h - 1, bbox[1]))
        x2 = max(x1 + 1, min(img_w, bbox[2]))
        y2 = max(y1 + 1, min(img_h, bbox[3]))
    elif points:
        xs = [p.x for p in points]
        ys = [p.y for p in points]
        x1 = max(0, min(xs) - 48)
        y1 = max(0, min(ys) - 48)
        x2 = min(img_w, max(xs) + 49)
        y2 = min(img_h, max(ys) + 49)
    else:
        return mask, 0.0

    crop = gray[y1:y2, x1:x2]
    if crop.size == 0:
        return mask, 0.0
    _, otsu = cv2.threshold(crop, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    if np.count_nonzero(otsu) == 0:
        otsu[:, :] = 255
    mask[y1:y2, x1:x2] = otsu

    for pt in points:
        if 0 <= pt.x < img_w and 0 <= pt.y < img_h:
            radius = 6
            cv2.circle(mask, (pt.x, pt.y), radius, 255 if pt.label == 1 else 0, -1)

    return mask, 0.85


class Sam2TextSegmenter(BaseSegmenter):
    key: ClassVar[str] = SAM2_TEXT_MODEL_ID
    name: ClassVar[str] = "SAM 2.1 Tiny (Interactive)"

    def __init__(self, *, providers: Sequence[OnnxProviderSpec] = ("CPUExecutionProvider",)) -> None:
        self._providers = tuple(providers)
        self._session_lock = threading.Lock()
        self._encoder: Any = None
        self._decoder: Any = None
        self._embed_cache: LruEngineCache[str, tuple[Any, ...]] = LruEngineCache(2, exempt_mru=False)

    def _ensure_sessions(self) -> tuple[Any, Any]:
        if self._encoder is not None and self._decoder is not None:
            return self._encoder, self._decoder
        with self._session_lock:
            if self._encoder is not None and self._decoder is not None:
                return self._encoder, self._decoder
            model_dir = resolve_segmentation_model_dir(self.key)
            enc_path = None if model_dir is None else model_dir / "onnx" / "vision_encoder_fp16.onnx"
            dec_path = None if model_dir is None else model_dir / "onnx" / "prompt_encoder_mask_decoder_fp16.onnx"
            if enc_path is None or not enc_path.is_file() or dec_path is None or not dec_path.is_file():
                raise ModelNotInstalledError(
                    f"Segmentation model '{self.key}' weights are not installed."
                )
            self._encoder = create_session_with_trt_fallback(str(enc_path), self._providers)
            self._decoder = create_session_with_trt_fallback(str(dec_path), self._providers)
            return self._encoder, self._decoder

    def _encode_image(self, image_rgb: RGBImage, digest: str) -> tuple[Any, ...]:
        encoder, _ = self._ensure_sessions()

        def _build() -> tuple[Any, ...]:
            resized = cv2.resize(
                image_rgb,
                (_SAM2_INPUT_SIZE, _SAM2_INPUT_SIZE),
                interpolation=cv2.INTER_LINEAR,
            )
            arr = (resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
            tensor = np.ascontiguousarray(arr.transpose(2, 0, 1)[np.newaxis])
            input_name = encoder.get_inputs()[0].name
            return tuple(encoder.run(None, {input_name: tensor}))

        return self._embed_cache.get_or_build(digest, _build)

    def segment_interactive(
        self,
        image_rgb: RGBImage,
        *,
        points: Sequence[InteractivePoint] = (),
        bbox: BBox | None = None,
        allow_heuristic_fallback: bool = False,
    ) -> InteractiveSegmentResult:
        raise_if_cancelled()
        img_h, img_w = image_rgb.shape[:2]
        mask: MaskImage
        score: float

        try:
            _, decoder = self._ensure_sessions()
            digest = hashlib.sha256(image_rgb.tobytes()).hexdigest()
            features = self._encode_image(image_rgb, digest)
            raise_if_cancelled()

            sx = _SAM2_INPUT_SIZE / float(max(1, img_w))
            sy = _SAM2_INPUT_SIZE / float(max(1, img_h))
            coords_list: list[list[float]] = []
            labels_list: list[int] = []
            for pt in points:
                coords_list.append([pt.x * sx, pt.y * sy])
                labels_list.append(int(pt.label))
            if bbox is not None:
                coords_list.append([bbox[0] * sx, bbox[1] * sy])
                labels_list.append(2)
                coords_list.append([bbox[2] * sx, bbox[3] * sy])
                labels_list.append(3)
            if not coords_list:
                coords_list.append([0.5 * _SAM2_INPUT_SIZE, 0.5 * _SAM2_INPUT_SIZE])
                labels_list.append(1)

            point_coords_4d = np.asarray(coords_list, dtype=np.float32)[np.newaxis, np.newaxis, :, :]
            point_labels_3d = np.asarray(labels_list, dtype=np.int64)[np.newaxis, np.newaxis, :]
            dec_inputs = {inp.name: inp for inp in decoder.get_inputs()}
            feed: dict[str, Any] = {}
            feat_idx = 0
            for name, inp in dec_inputs.items():
                lower = name.lower()
                rank = len(getattr(inp, "shape", ()) or ())
                if "point" in lower and ("coord" in lower or lower == "input_points" or lower.endswith("points")):
                    feed[name] = point_coords_4d if rank == 4 else point_coords_4d[0]
                elif "label" in lower:
                    feed[name] = point_labels_3d if rank == 3 else point_labels_3d[0]
                elif "box" in lower:
                    if bbox is not None:
                        box_3d = np.asarray(
                            [[[bbox[0] * sx, bbox[1] * sy, bbox[2] * sx, bbox[3] * sy]]],
                            dtype=np.float32,
                        )
                        feed[name] = box_3d if rank == 3 else box_3d[0]
                    else:
                        feed[name] = (
                            np.zeros((1, 0, 4), dtype=np.float32)
                            if rank == 3
                            else np.zeros((0, 4), dtype=np.float32)
                        )
                elif "embed" in lower:
                    suffix = name.rsplit(".", 1)[-1]
                    if suffix.isdigit() and int(suffix) < len(features):
                        feed[name] = features[int(suffix)]
                    elif feat_idx < len(features):
                        feed[name] = features[feat_idx]
                        feat_idx += 1
                elif feat_idx < len(features):
                    feed[name] = features[feat_idx]
                    feat_idx += 1

            outputs = decoder.run(None, feed)
            output_names = [out.name.lower() for out in decoder.get_outputs()]
            mask_idx = next(
                (i for i, n in enumerate(output_names) if "mask" in n),
                max(range(len(outputs)), key=lambda i: np.asarray(outputs[i]).ndim),
            )
            iou_idx = next(
                (i for i, n in enumerate(output_names) if "iou" in n),
                None,
            )

            raw_masks = np.asarray(outputs[mask_idx], dtype=np.float32)
            while raw_masks.ndim > 3:
                raw_masks = raw_masks[0]
            best_idx = 0
            score = 0.9
            if iou_idx is not None and iou_idx < len(outputs):
                iou_scores = np.asarray(outputs[iou_idx], dtype=np.float32).reshape(-1)
                if iou_scores.size > 0:
                    best_idx = int(np.argmax(iou_scores))
                    score = float(iou_scores[best_idx])
            chosen = raw_masks[min(best_idx, raw_masks.shape[0] - 1)]
            resized_mask = cv2.resize(chosen, (img_w, img_h), interpolation=cv2.INTER_LINEAR)
            mask = np.where(resized_mask > 0.0, np.uint8(255), np.uint8(0))
        except ModelNotInstalledError:
            if not allow_heuristic_fallback:
                raise
            mask, score = _fallback_interactive_mask(image_rgb, points=points, bbox=bbox)

        ys, xs = np.nonzero(mask > 0)
        if xs.size > 0:
            res_bbox: BBox = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
        elif bbox is not None:
            res_bbox = bbox
        else:
            res_bbox = (0, 0, img_w, img_h)

        return InteractiveSegmentResult(
            mask=mask,
            mask_base64=_encode_mask_base64(mask),
            bbox=res_bbox,
            score=score,
            model_key=self.key,
        )

    def _segment(
        self,
        image_bytes: bytes,
        regions: Sequence[SegmentInputRegion],
    ) -> list[SegmentResultRegion]:
        image_rgb = decode_rgb(image_bytes)
        results: list[SegmentResultRegion] = []
        for region in regions:
            raise_if_cancelled()
            inter = self.segment_interactive(image_rgb, bbox=region.bbox)
            results.append(
                SegmentResultRegion(
                    id=region.id,
                    bbox=region.bbox,
                    segment_boxes=(inter.bbox,),
                    merged_boxes=(inter.bbox,),
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    ocr_model_key=region.ocr_model_key,
                    translator_model_key=region.translator_model_key,
                    segment_model_key=self.key,
                    mask_base64=inter.mask_base64,
                )
            )
        return results
