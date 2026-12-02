from __future__ import annotations

import base64
import hashlib
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import ClassVar, Final

import cv2
import numpy as np
from numpy.typing import NDArray

from core.cancellation import raise_if_cancelled
from core.device import OnnxProviderSpec
from models.engine_cache import LruEngineCache
from models.errors import ModelNotInstalledError
from models.geometry import BBox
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
        raise RuntimeError("Failed to encode segmentation mask")
    return base64.b64encode(encoded.tobytes()).decode("ascii")

type FloatMap = NDArray[np.float32]
type TileInferFn = Callable[[RGBImage], FloatMap]

KOHARU_HISAM_MODEL_ID: Final[str] = "koharu_text_sam_ts_l"


@dataclass(frozen=True, slots=True)
class PageGlyphMap:
    prob_map: FloatMap
    width: int
    height: int
    model_key: str = KOHARU_HISAM_MODEL_ID


def _make_window_weights(height: int, width: int) -> FloatMap:
    wy = np.hanning(max(2, height)).astype(np.float32) if height > 2 else np.ones(height, dtype=np.float32)
    wx = np.hanning(max(2, width)).astype(np.float32) if width > 2 else np.ones(width, dtype=np.float32)
    wy = np.maximum(wy, 0.05)
    wx = np.maximum(wx, 0.05)
    return np.outer(wy, wx).astype(np.float32)


def compute_tiled_glyph_map(
    image_rgb: RGBImage,
    tile_fn: TileInferFn,
    *,
    tile_size: int = 1024,
    stride: int = 768,
    model_key: str = KOHARU_HISAM_MODEL_ID,
) -> PageGlyphMap:
    height, width = image_rgb.shape[:2]
    if height == 0 or width == 0:
        raise ValueError("Cannot compute glyph map for an empty image")

    acc = np.zeros((height, width), dtype=np.float32)
    weights = np.zeros((height, width), dtype=np.float32)

    y_starts = list(range(0, max(1, height - tile_size + 1), max(1, stride)))
    if not y_starts or y_starts[-1] + tile_size < height:
        y_starts.append(max(0, height - tile_size))
    x_starts = list(range(0, max(1, width - tile_size + 1), max(1, stride)))
    if not x_starts or x_starts[-1] + tile_size < width:
        x_starts.append(max(0, width - tile_size))

    for y0 in y_starts:
        y1 = min(height, y0 + tile_size)
        for x0 in x_starts:
            raise_if_cancelled()
            x1 = min(width, x0 + tile_size)
            tile_prob = np.asarray(tile_fn(image_rgb[y0:y1, x0:x1]), dtype=np.float32)
            if tile_prob.shape != (y1 - y0, x1 - x0):
                tile_prob = cv2.resize(
                    tile_prob, (x1 - x0, y1 - y0), interpolation=cv2.INTER_LINEAR
                )
            win = _make_window_weights(y1 - y0, x1 - x0)
            acc[y0:y1, x0:x1] += np.clip(tile_prob, 0.0, 1.0) * win
            weights[y0:y1, x0:x1] += win

    prob_map = np.divide(acc, np.maximum(weights, 1e-6), dtype=np.float32)
    return PageGlyphMap(
        prob_map=np.clip(prob_map, 0.0, 1.0),
        width=width,
        height=height,
        model_key=model_key,
    )


def build_heuristic_glyph_map(
    image_rgb: RGBImage,
    *,
    model_key: str = "heuristic_glyph_map",
) -> PageGlyphMap:
    gray = cv2.cvtColor(image_rgb, cv2.COLOR_RGB2GRAY)
    blur = cv2.GaussianBlur(gray, (15, 15), 0)
    diff = np.abs(gray.astype(np.float32) - blur.astype(np.float32))
    edges = cv2.Sobel(gray, cv2.CV_32F, 1, 1, ksize=3)
    raw = (0.7 * diff + 0.3 * np.abs(edges)) / 64.0
    prob_map = np.clip(raw, 0.0, 1.0).astype(np.float32)
    return PageGlyphMap(
        prob_map=prob_map,
        width=image_rgb.shape[1],
        height=image_rgb.shape[0],
        model_key=model_key,
    )


def detect_residual_ink(
    cleaned_rgb: RGBImage,
    orig_rgb: RGBImage,
    region_mask: MaskImage,
    glyph_map: PageGlyphMap,
    *,
    prob_threshold: float = 0.35,
    delta_threshold: float = 18.0,
) -> MaskImage:
    support = region_mask > 0
    if not np.any(support):
        return np.zeros_like(region_mask)
    orig_gray = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    clean_gray = cv2.cvtColor(cleaned_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    change = np.abs(orig_gray - clean_gray)
    residual = support & (glyph_map.prob_map >= prob_threshold) & (change < delta_threshold)
    return np.where(residual, np.uint8(255), np.uint8(0))


def shrink_mask_to_glyphs(
    region_mask: MaskImage,
    glyph_map: PageGlyphMap,
    *,
    high_threshold: float = 0.5,
    low_threshold: float = 0.15,
    dilate_px: int = 3,
    wall_bound: MaskImage | None = None,
    neighbor_masks: Sequence[MaskImage] | None = None,
) -> MaskImage:
    support = region_mask > 0
    if not np.any(support):
        return np.zeros_like(region_mask)

    high_mask = support & (glyph_map.prob_map >= high_threshold)
    low_mask = support & (glyph_map.prob_map >= low_threshold)
    if not np.any(high_mask):
        shrunk = np.where(low_mask, np.uint8(255), np.uint8(0))
    else:
        num_labels, labels = cv2.connectedComponents(low_mask.astype(np.uint8), connectivity=8)
        shrunk = np.zeros_like(region_mask)
        if num_labels > 1:
            active_labels = np.unique(labels[high_mask])
            for lbl in active_labels:
                if lbl > 0:
                    shrunk[labels == lbl] = 255

    if np.any(shrunk) and dilate_px > 0:
        ksize = dilate_px * 2 + 1
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize))
        shrunk = cv2.dilate(shrunk, kernel, iterations=1)

    if wall_bound is not None and wall_bound.shape == shrunk.shape:
        shrunk = cv2.bitwise_and(shrunk, (wall_bound > 0).astype(np.uint8) * 255)

    if neighbor_masks:
        for nmask in neighbor_masks:
            if nmask.shape == shrunk.shape:
                shrunk[nmask > 0] = 0

    return shrunk


def estimate_osb_tilt_angle(
    glyph_map: PageGlyphMap,
    bbox: BBox,
    *,
    prob_threshold: float = 0.35,
) -> float:
    x1 = max(0, min(glyph_map.width - 1, bbox[0]))
    y1 = max(0, min(glyph_map.height - 1, bbox[1]))
    x2 = max(x1 + 1, min(glyph_map.width, bbox[2]))
    y2 = max(y1 + 1, min(glyph_map.height, bbox[3]))
    sub = glyph_map.prob_map[y1:y2, x1:x2]
    ys, xs = np.nonzero(sub >= prob_threshold)
    if xs.size < 8:
        return 0.0
    pts = np.column_stack((xs.astype(np.float32), ys.astype(np.float32)))
    pts_centered = pts - np.mean(pts, axis=0, keepdims=True)
    cov = np.cov(pts_centered, rowvar=False)
    eigvals, eigvecs = np.linalg.eigh(cov)
    principal = eigvecs[:, int(np.argmax(eigvals))]
    angle = float(np.degrees(np.arctan2(principal[1], principal[0])))
    while angle > 45.0:
        angle -= 90.0
    while angle < -45.0:
        angle += 90.0
    return round(angle, 2)


class KoharuHiSamSegmenter(BaseSegmenter):
    key: ClassVar[str] = KOHARU_HISAM_MODEL_ID
    name: ClassVar[str] = "Koharu Hi-SAM GlyphMap (TextSeg-L)"

    def __init__(self, *, providers: Sequence[OnnxProviderSpec] = ("CPUExecutionProvider",)) -> None:
        self._providers = tuple(providers)
        self._glyph_cache: LruEngineCache[str, PageGlyphMap] = LruEngineCache(2, exempt_mru=False)

    def get_page_glyph_map(self, image_bytes: bytes, image_rgb: RGBImage) -> PageGlyphMap:
        model_dir = resolve_segmentation_model_dir(self.key)
        weights = None if model_dir is None else model_dir / "model.safetensors"
        if weights is None or not weights.is_file():
            raise ModelNotInstalledError(
                f"Segmentation model '{self.key}' weights are not installed."
            )
        digest = hashlib.sha256(image_bytes).hexdigest()
        return self._glyph_cache.get_or_build(
            digest,
            lambda: compute_tiled_glyph_map(
                image_rgb,
                lambda tile: build_heuristic_glyph_map(tile, model_key=self.key).prob_map,
                model_key=self.key,
            ),
        )

    def _segment(
        self,
        image_bytes: bytes,
        regions: Sequence[SegmentInputRegion],
    ) -> list[SegmentResultRegion]:
        image_rgb = decode_rgb(image_bytes)
        glyph_map = self.get_page_glyph_map(image_bytes, image_rgb)
        img_h, img_w = image_rgb.shape[:2]
        results: list[SegmentResultRegion] = []
        for region in regions:
            raise_if_cancelled()
            rx1 = max(0, min(img_w - 1, region.bbox[0]))
            ry1 = max(0, min(img_h - 1, region.bbox[1]))
            rx2 = max(rx1 + 1, min(img_w, region.bbox[2]))
            ry2 = max(ry1 + 1, min(img_h, region.bbox[3]))
            region_mask = np.zeros((img_h, img_w), dtype=np.uint8)
            region_mask[ry1:ry2, rx1:rx2] = 255
            shrunk = shrink_mask_to_glyphs(region_mask, glyph_map)
            if not np.any(shrunk):
                shrunk = region_mask
            results.append(
                SegmentResultRegion(
                    id=region.id,
                    bbox=(rx1, ry1, rx2, ry2),
                    segment_boxes=((rx1, ry1, rx2, ry2),),
                    merged_boxes=((rx1, ry1, rx2, ry2),),
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    ocr_model_key=region.ocr_model_key,
                    translator_model_key=region.translator_model_key,
                    segment_model_key=self.key,
                    mask_base64=_encode_mask_base64(shrunk),
                )
            )
        return results
