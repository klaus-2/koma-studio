from __future__ import annotations

import base64
import io
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final

import cv2
import numpy as np
from PIL import Image

from core.cancellation import raise_if_cancelled
from schemas.dewatermark import (
    DewatermarkApplyOptions,
    DewatermarkEstimateOptions,
    DewatermarkOffsetModel,
    DewatermarkRoiModel,
)
from utils.image_codec import RGBImage

MIN_SAMPLE_COUNT: Final = 2
MAX_SAMPLE_COUNT: Final = 32
RECOMMENDED_MIN_SAMPLES: Final = 5
MAX_CACHED_TEMPLATES: Final = 16
MAX_CACHE_BYTES: Final = 256 * 1024 * 1024
MAX_TOTAL_ESTIMATE_PIXELS: Final = 64_000_000
TEMPLATE_TTL_SECONDS: Final = 1800.0
_GRADIENT_CLIP: Final = 0.15
_MIN_AUTO_BBOX_DIM: Final = 12
_MIN_ROI_DIM: Final = 8


class DewatermarkError(ValueError):
    pass


class DewatermarkNoWatermarkFoundError(DewatermarkError):
    pass


class DewatermarkTemplateNotFoundError(LookupError):
    pass


@dataclass(frozen=True, slots=True)
class DewatermarkTemplate:
    template_id: str
    bbox: DewatermarkRoiModel
    reference_width: int
    reference_height: int
    alpha: np.ndarray
    color_weighted: np.ndarray
    ref_gx: np.ndarray
    ref_gy: np.ndarray
    max_alpha_cap: float
    created_at: float

    @property
    def nbytes(self) -> int:
        return (
            self.alpha.nbytes
            + self.color_weighted.nbytes
            + self.ref_gx.nbytes
            + self.ref_gy.nbytes
        )


@dataclass(frozen=True, slots=True)
class DewatermarkEstimateOutcome:
    template: DewatermarkTemplate
    sample_count: int
    coverage_ratio: float
    mean_alpha: float
    max_alpha: float
    confidence: float
    alpha_preview_data_url: str
    color_preview_data_url: str
    offsets: list[DewatermarkOffsetModel]
    warnings: list[str]


@dataclass(frozen=True, slots=True)
class DewatermarkApplyOutcome:
    image_rgb: RGBImage
    offset_x: int
    offset_y: int
    match_score: float


class _TemplateCache:
    def __init__(
        self,
        *,
        max_items: int,
        max_bytes: int,
        ttl_seconds: float,
    ) -> None:
        self._max_items = max_items
        self._max_bytes = max_bytes
        self._ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._items: OrderedDict[str, DewatermarkTemplate] = OrderedDict()
        self._total_bytes = 0

    def _pop_key_locked(self, key: str) -> DewatermarkTemplate | None:
        item = self._items.pop(key, None)
        if item is not None:
            self._total_bytes = max(0, self._total_bytes - item.nbytes)
        return item

    def _evict_expired_locked(self, now: float) -> None:
        expired = [
            key
            for key, item in self._items.items()
            if (now - item.created_at) > self._ttl_seconds
        ]
        for key in expired:
            self._pop_key_locked(key)

    def put(self, template: DewatermarkTemplate) -> None:
        now = time.monotonic()
        with self._lock:
            self._evict_expired_locked(now)
            self._pop_key_locked(template.template_id)
            if template.nbytes > self._max_bytes:
                return
            self._items[template.template_id] = template
            self._total_bytes += template.nbytes
            self._items.move_to_end(template.template_id)
            while len(self._items) > self._max_items or (
                len(self._items) > 1 and self._total_bytes > self._max_bytes
            ):
                _, evicted = self._items.popitem(last=False)
                self._total_bytes = max(0, self._total_bytes - evicted.nbytes)

    def get(self, template_id: str) -> DewatermarkTemplate | None:
        now = time.monotonic()
        with self._lock:
            self._evict_expired_locked(now)
            item = self._items.get(template_id)
            if item is not None:
                self._items.move_to_end(template_id)
            return item

    def delete(self, template_id: str) -> bool:
        with self._lock:
            return self._pop_key_locked(template_id) is not None

    def clear(self) -> int:
        with self._lock:
            count = len(self._items)
            self._items.clear()
            self._total_bytes = 0
            return count


_TEMPLATE_CACHE: Final = _TemplateCache(
    max_items=MAX_CACHED_TEMPLATES,
    max_bytes=MAX_CACHE_BYTES,
    ttl_seconds=TEMPLATE_TTL_SECONDS,
)


def clear_dewatermark_cache() -> int:
    return _TEMPLATE_CACHE.clear()


def delete_dewatermark_template(template_id: str) -> bool:
    return _TEMPLATE_CACHE.delete(template_id)


def get_dewatermark_template(template_id: str) -> DewatermarkTemplate:
    template = _TEMPLATE_CACHE.get(template_id)
    if template is None:
        raise DewatermarkTemplateNotFoundError(
            f"Dewatermark template '{template_id}' was not found or expired."
        )
    return template


def _validate_rgb_image(image: RGBImage, *, label: str) -> np.ndarray:
    arr = np.asarray(image)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise DewatermarkError(f"{label} must be an RGB image with 3 channels.")
    if arr.shape[0] < _MIN_ROI_DIM or arr.shape[1] < _MIN_ROI_DIM:
        raise DewatermarkError(
            f"{label} dimensions ({arr.shape[1]}x{arr.shape[0]}) are smaller than {_MIN_ROI_DIM}x{_MIN_ROI_DIM}."
        )
    return arr


def _to_float_rgb(image: np.ndarray) -> np.ndarray:
    return np.asarray(image, dtype=np.float32) / 255.0


def _compute_clipped_gradients(float_rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    gray = cv2.cvtColor(float_rgb, cv2.COLOR_RGB2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3) / 4.0
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3) / 4.0
    return (
        np.clip(gx, -_GRADIENT_CLIP, _GRADIENT_CLIP),
        np.clip(gy, -_GRADIENT_CLIP, _GRADIENT_CLIP),
    )


def _compute_edge_magnitude(float_rgb: np.ndarray) -> np.ndarray:
    gray = cv2.cvtColor(float_rgb, cv2.COLOR_RGB2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3) / 4.0
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3) / 4.0
    return np.hypot(gx, gy)


def _clamp_roi(roi: DewatermarkRoiModel, width: int, height: int) -> DewatermarkRoiModel:
    x1 = max(0, roi.x)
    y1 = max(0, roi.y)
    x2 = min(width, roi.x + roi.width)
    y2 = min(height, roi.y + roi.height)
    clamped_w = x2 - x1
    clamped_h = y2 - y1
    if clamped_w < _MIN_ROI_DIM or clamped_h < _MIN_ROI_DIM:
        raise DewatermarkError(
            f"ROI does not overlap the reference image by at least {_MIN_ROI_DIM}x{_MIN_ROI_DIM} pixels."
        )
    return DewatermarkRoiModel(x=x1, y=y1, width=clamped_w, height=clamped_h)


def _detect_auto_bbox(pages: Sequence[np.ndarray]) -> DewatermarkRoiModel:
    common_h = min(page.shape[0] for page in pages)
    common_w = min(page.shape[1] for page in pages)
    if common_h < 16 or common_w < 16:
        raise DewatermarkError("Sample images have insufficient overlapping dimensions.")

    edges: list[np.ndarray] = []
    for page in pages:
        raise_if_cancelled()
        edges.append(_compute_edge_magnitude(_to_float_rgb(page[:common_h, :common_w])))
    edge_stack = np.stack(edges, axis=0)
    quantile = 0.0 if len(pages) <= 3 else 0.25
    persistent = np.quantile(edge_stack, quantile, axis=0)

    med = float(np.median(persistent))
    mad = float(np.median(np.abs(persistent - med))) + 1e-4
    threshold = max(0.014, med + 5.0 * mad)
    binary = (persistent > threshold).astype(np.uint8)
    binary = cv2.morphologyEx(binary, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))

    if int(binary.sum()) < 24:
        raise DewatermarkNoWatermarkFoundError(
            "No consistent repeating watermark was detected across the provided pages. "
            "Draw a manual box around the watermark or add more sample pages."
        )

    close_w = max(15, min(45, common_w // 20))
    close_h = max(9, min(25, common_h // 50))
    grouped = cv2.morphologyEx(
        binary,
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_RECT, (close_w, close_h)),
    )
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(grouped, connectivity=8)

    best_score = 0.0
    best_box: tuple[int, int, int, int] | None = None
    candidates: list[tuple[float, int, int, int, int]] = []
    for lbl in range(1, num_labels):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        if area < 36 or bw < _MIN_AUTO_BBOX_DIM or bh < _MIN_AUTO_BBOX_DIM:
            continue
        bx = int(stats[lbl, cv2.CC_STAT_LEFT])
        by = int(stats[lbl, cv2.CC_STAT_TOP])
        energy = float(persistent[labels == lbl].sum())
        candidates.append((energy, bx, by, bx + bw, by + bh))
        if energy > best_score:
            best_score = energy
            best_box = (bx, by, bx + bw, by + bh)

    if best_box is None or best_score < 0.8:
        raise DewatermarkNoWatermarkFoundError(
            "No consistent repeating watermark was detected across the provided pages. "
            "Draw a manual box around the watermark or add more sample pages."
        )

    x1, y1, x2, y2 = best_box
    box_h = y2 - y1
    for energy, cx1, cy1, cx2, cy2 in candidates:
        if energy < best_score * 0.08:
            continue
        horiz_overlap = min(x2, cx2) - max(x1, cx1)
        vert_gap = max(0, max(y1 - cy2, cy1 - y2))
        if horiz_overlap > 0 and vert_gap <= max(36, box_h):
            x1 = min(x1, cx1)
            y1 = min(y1, cy1)
            x2 = max(x2, cx2)
            y2 = max(y2, cy2)

    pad = 16
    x1 = max(0, x1 - pad)
    y1 = max(0, y1 - pad)
    x2 = min(common_w, x2 + pad)
    y2 = min(common_h, y2 + pad)
    return DewatermarkRoiModel(x=x1, y=y1, width=x2 - x1, height=y2 - y1)


def _match_shift(
    ref_gx: np.ndarray,
    ref_gy: np.ndarray,
    target_page: np.ndarray,
    anchor: DewatermarkRoiModel,
    search_radius: int,
) -> tuple[int, int, float]:
    th, tw = target_page.shape[:2]
    rh, rw = ref_gx.shape[:2]
    if th < rh or tw < rw:
        return 0, 0, 0.0

    sx1 = max(0, anchor.x - search_radius)
    sy1 = max(0, anchor.y - search_radius)
    sx2 = min(tw, anchor.x + rw + search_radius)
    sy2 = min(th, anchor.y + rh + search_radius)
    if (sx2 - sx1) < rw or (sy2 - sy1) < rh:
        sx1, sy1, sx2, sy2 = 0, 0, tw, th

    target_patch = _to_float_rgb(target_page[sy1:sy2, sx1:sx2])
    tgx, tgy = _compute_clipped_gradients(target_patch)

    if (float(np.std(ref_gx)) < 1e-6 and float(np.std(ref_gy)) < 1e-6) or (
        float(np.std(tgx)) < 1e-6 and float(np.std(tgy)) < 1e-6
    ):
        return 0, 0, 0.0

    rx = cv2.matchTemplate(tgx, ref_gx, cv2.TM_CCOEFF_NORMED)
    ry = cv2.matchTemplate(tgy, ref_gy, cv2.TM_CCOEFF_NORMED)
    combined = 0.5 * (rx + ry)
    _, max_val, _, max_loc = cv2.minMaxLoc(combined)
    if not np.isfinite(max_val) or max_val <= 0.0:
        return 0, 0, 0.0
    best_x = sx1 + int(max_loc[0])
    best_y = sy1 + int(max_loc[1])
    return best_x - anchor.x, best_y - anchor.y, float(max_val)


def _extract_shifted_roi(
    page: np.ndarray,
    bbox: DewatermarkRoiModel,
    dx: int,
    dy: int,
) -> np.ndarray | None:
    ph, pw = page.shape[:2]
    x1 = bbox.x + dx
    y1 = bbox.y + dy
    x2 = x1 + bbox.width
    y2 = y1 + bbox.height
    if x1 < 0 or y1 < 0 or x2 > pw or y2 > ph:
        return None
    return _to_float_rgb(page[y1:y2, x1:x2])


def _build_tight_support(rois: Sequence[np.ndarray]) -> np.ndarray:
    sample_count = len(rois)
    edge_stack = np.stack([_compute_edge_magnitude(roi) for roi in rois], axis=0)
    quantile = 0.0 if sample_count <= 3 else 0.25
    persistent = np.quantile(edge_stack, quantile, axis=0)

    med = float(np.median(persistent))
    mad = float(np.median(np.abs(persistent - med))) + 1e-4
    threshold = max(0.012, med + 4.0 * mad)
    edge_bin = (persistent > threshold).astype(np.uint8)
    edge_bin = cv2.morphologyEx(edge_bin, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))

    h, w = edge_bin.shape
    close_size = max(9, min(15, (min(h, w) // 10) | 1))
    closed = cv2.morphologyEx(
        edge_bin,
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (close_size, close_size)),
    )

    inverted = (1 - closed).astype(np.uint8)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(inverted, connectivity=4)
    border_labels = set(
        labels[0, :].tolist()
        + labels[-1, :].tolist()
        + labels[:, 0].tolist()
        + labels[:, -1].tolist()
    )
    max_hole_area = max(48, int(0.015 * h * w))
    for lbl in range(1, num_labels):
        if lbl not in border_labels and int(stats[lbl, cv2.CC_STAT_AREA]) <= max_hole_area:
            closed[labels == lbl] = 1

    return cv2.dilate(closed, np.ones((3, 3), np.uint8), iterations=1)


def _solve_alpha_matte(
    rois: Sequence[np.ndarray],
    *,
    max_alpha: float,
    neutral_color: bool,
) -> tuple[np.ndarray, np.ndarray, float]:
    sample_count = len(rois)
    i_stack = np.stack(rois, axis=0)
    h, w = i_stack.shape[1:3]
    support = _build_tight_support(rois)

    if int(support.sum()) == 0:
        return (
            np.zeros((h, w), dtype=np.float32),
            np.zeros((h, w, 3), dtype=np.float32),
            0.0,
        )

    inpaint_mask = (support * 255).astype(np.uint8)
    b_hats: list[np.ndarray] = []
    confs: list[np.ndarray] = []
    for roi in rois:
        raise_if_cancelled()
        u8_rgb = np.clip(np.round(roi * 255.0), 0, 255).astype(np.uint8)
        bg = cv2.inpaint(u8_rgb, inpaint_mask, 4, cv2.INPAINT_TELEA).astype(np.float32) / 255.0
        b_hats.append(bg)
        blur = cv2.GaussianBlur(bg, (11, 11), 0)
        local_var = cv2.GaussianBlur(((bg - blur) ** 2).mean(axis=2), (11, 11), 0)
        confs.append(1.0 / ((1.0 + (local_var / 0.00025)) ** 2))

    b_stack = np.stack(b_hats, axis=0)
    c_stack = np.stack(confs, axis=0)[..., None]

    diff_mag = np.linalg.norm(i_stack - b_stack, axis=3)
    min_pages = max(2, int(np.ceil(0.6 * sample_count)))
    active_pages = (diff_mag > 0.016).sum(axis=0)
    valid_mask = (support > 0) & (active_pages >= min_pages)

    w_irls = c_stack * np.ones((sample_count, h, w, 3), dtype=np.float32)
    ridge = 4e-4
    alpha = np.zeros((h, w), dtype=np.float32)
    color_weighted = np.zeros((h, w, 3), dtype=np.float32)

    for _ in range(5):
        raise_if_cancelled()
        w_sum = np.maximum(w_irls.sum(axis=0), 1e-6)
        b_bar = (w_irls * b_stack).sum(axis=0) / w_sum
        i_bar = (w_irls * i_stack).sum(axis=0) / w_sum
        db = b_stack - b_bar[None]
        di = i_stack - i_bar[None]
        var_b = (w_irls * db * db).sum(axis=0).sum(axis=2)
        cov_bi = (w_irls * db * di).sum(axis=0).sum(axis=2)
        one_minus_alpha = np.clip((cov_bi + ridge) / (var_b + ridge), 1.0 - max_alpha, 1.0)
        alpha = np.where(valid_mask, 1.0 - one_minus_alpha, 0.0).astype(np.float32)
        color_weighted = np.where(
            valid_mask[..., None],
            i_bar - one_minus_alpha[..., None] * b_bar,
            0.0,
        ).astype(np.float32)
        if neutral_color:
            gray_b = color_weighted.mean(axis=2, keepdims=True)
            color_weighted = np.broadcast_to(gray_b, color_weighted.shape).copy()
        color_weighted = np.clip(color_weighted, 0.0, alpha[..., None])
        pred = (1.0 - alpha[None, ..., None]) * b_stack + color_weighted[None]
        resid = np.abs(i_stack - pred)
        w_irls = c_stack / np.maximum(1.0, resid / 0.015)

    pred = (1.0 - alpha[None, ..., None]) * b_stack + color_weighted[None]
    err_model = np.median(np.linalg.norm(i_stack - pred, axis=3), axis=0)
    err_null = np.median(diff_mag, axis=0)
    improves = err_model < (0.85 * err_null)
    keep = valid_mask & improves & (alpha >= 0.02)

    alpha = np.where(keep, alpha, 0.0).astype(np.float32)
    color_weighted = np.where(
        keep[..., None],
        np.clip(color_weighted, 0.0, alpha[..., None]),
        0.0,
    ).astype(np.float32)

    if sample_count < RECOMMENDED_MIN_SAMPLES and int(keep.sum()) > 16:
        alpha_u8 = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
        alpha_smooth = cv2.medianBlur(alpha_u8, 3).astype(np.float32) / 255.0
        alpha = np.where(keep, 0.65 * alpha + 0.35 * alpha_smooth, 0.0).astype(np.float32)
        color_weighted = np.clip(color_weighted, 0.0, alpha[..., None])

    if int(keep.sum()) == 0:
        return alpha, color_weighted, 0.0

    rel_improvement = float(
        1.0 - np.mean(err_model[keep]) / max(float(np.mean(err_null[keep])), 1e-5)
    )
    sample_factor = min(1.0, sample_count / 8.0)
    confidence = float(np.clip(rel_improvement * (0.5 + 0.5 * sample_factor), 0.0, 1.0))
    return alpha, color_weighted, confidence


def _encode_png_data_url(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    return f"data:image/png;base64,{encoded}"


def _build_previews(alpha: np.ndarray, color_weighted: np.ndarray) -> tuple[str, str]:
    peak = max(float(alpha.max()), 1e-5)
    alpha_vis = np.clip(np.round((alpha / peak) * 255.0), 0, 255).astype(np.uint8)
    alpha_url = _encode_png_data_url(Image.fromarray(alpha_vis, mode="L"))

    safe_alpha = np.maximum(alpha[..., None], 1e-4)
    color_rgb = np.where(alpha[..., None] > 0.01, color_weighted / safe_alpha, 0.0)
    rgba = np.zeros((alpha.shape[0], alpha.shape[1], 4), dtype=np.uint8)
    rgba[..., :3] = np.clip(np.round(color_rgb * 255.0), 0, 255).astype(np.uint8)
    rgba[..., 3] = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    color_url = _encode_png_data_url(Image.fromarray(rgba, mode="RGBA"))
    return alpha_url, color_url


def estimate_dewatermark_template(
    pages: Sequence[RGBImage],
    options: DewatermarkEstimateOptions,
) -> DewatermarkEstimateOutcome:
    if len(pages) < MIN_SAMPLE_COUNT:
        raise DewatermarkError(
            f"At least {MIN_SAMPLE_COUNT} sample pages are required to estimate a watermark."
        )
    if len(pages) > MAX_SAMPLE_COUNT:
        raise DewatermarkError(
            f"At most {MAX_SAMPLE_COUNT} sample pages can be used in a single estimation."
        )

    validated_pages: list[np.ndarray] = []
    total_pixels = 0
    for idx, page in enumerate(pages):
        validated = _validate_rgb_image(page, label=f"Sample {idx + 1}")
        total_pixels += int(validated.shape[0]) * int(validated.shape[1])
        if total_pixels > MAX_TOTAL_ESTIMATE_PIXELS:
            raise DewatermarkError(
                "Total sample pixel count exceeds the estimation memory budget. "
                "Select fewer sample pages."
            )
        validated_pages.append(validated)

    ref_h, ref_w = validated_pages[0].shape[:2]
    warnings: list[str] = []
    if len(validated_pages) < RECOMMENDED_MIN_SAMPLES:
        warnings.append("low_sample_count")

    if options.roi is not None:
        bbox = _clamp_roi(options.roi, ref_w, ref_h)
    else:
        bbox = _detect_auto_bbox(validated_pages)

    ref_roi = _extract_shifted_roi(validated_pages[0], bbox, 0, 0)
    if ref_roi is None:
        raise DewatermarkError("Selected ROI lies outside the reference image bounds.")
    ref_gx, ref_gy = _compute_clipped_gradients(ref_roi)

    aligned_rois: list[np.ndarray] = [ref_roi]
    offsets: list[DewatermarkOffsetModel] = [
        DewatermarkOffsetModel(pageIndex=0, dx=0, dy=0, score=1.0)
    ]

    for idx in range(1, len(validated_pages)):
        raise_if_cancelled()
        page = validated_pages[idx]
        if options.alignment == "auto_shift":
            dx, dy, score = _match_shift(ref_gx, ref_gy, page, bbox, options.searchRadius)
        else:
            dx, dy, score = 0, 0, 1.0
        extracted = _extract_shifted_roi(page, bbox, dx, dy)
        if extracted is None:
            warnings.append(f"page_{idx}_out_of_bounds")
            continue
        aligned_rois.append(extracted)
        offsets.append(
            DewatermarkOffsetModel(pageIndex=idx, dx=dx, dy=dy, score=round(score, 4))
        )

    if len(aligned_rois) < MIN_SAMPLE_COUNT:
        raise DewatermarkError(
            "Fewer than 2 sample pages overlapped the selected watermark region."
        )

    alpha, color_weighted, confidence = _solve_alpha_matte(
        aligned_rois,
        max_alpha=options.maxAlpha,
        neutral_color=options.neutralColor,
    )

    active = alpha > 0.02
    active_count = int(active.sum())
    if active_count < 8:
        raise DewatermarkNoWatermarkFoundError(
            "Estimated watermark opacity is too weak inside the selected region. "
            "Check the selection box or provide more pages with varied backgrounds."
        )

    coverage_ratio = float(active_count / max(alpha.size, 1))
    mean_alpha = float(alpha[active].mean())
    max_alpha = float(alpha[active].max())
    alpha_url, color_url = _build_previews(alpha, color_weighted)

    roi_gxs: list[np.ndarray] = []
    roi_gys: list[np.ndarray] = []
    for roi in aligned_rois:
        gx, gy = _compute_clipped_gradients(roi)
        roi_gxs.append(gx)
        roi_gys.append(gy)
    template_gx = np.median(np.stack(roi_gxs, axis=0), axis=0).astype(np.float32)
    template_gy = np.median(np.stack(roi_gys, axis=0), axis=0).astype(np.float32)

    raise_if_cancelled()
    template = DewatermarkTemplate(
        template_id=uuid.uuid4().hex,
        bbox=bbox,
        reference_width=ref_w,
        reference_height=ref_h,
        alpha=alpha,
        color_weighted=color_weighted,
        ref_gx=template_gx,
        ref_gy=template_gy,
        max_alpha_cap=options.maxAlpha,
        created_at=time.monotonic(),
    )
    if template.nbytes > MAX_CACHE_BYTES:
        raise DewatermarkError(
            "Estimated watermark template exceeds the cache memory budget. Select a smaller region."
        )
    _TEMPLATE_CACHE.put(template)

    return DewatermarkEstimateOutcome(
        template=template,
        sample_count=len(aligned_rois),
        coverage_ratio=round(coverage_ratio, 4),
        mean_alpha=round(mean_alpha, 4),
        max_alpha=round(max_alpha, 4),
        confidence=round(confidence, 4),
        alpha_preview_data_url=alpha_url,
        color_preview_data_url=color_url,
        offsets=offsets,
        warnings=warnings,
    )


def apply_dewatermark_template(
    image: RGBImage,
    options: DewatermarkApplyOptions,
) -> DewatermarkApplyOutcome:
    template = get_dewatermark_template(options.templateId)
    validated = _validate_rgb_image(image, label="Target page")
    out = np.asarray(validated, dtype=np.uint8).copy()
    if options.strength <= 0.0:
        return DewatermarkApplyOutcome(
            image_rgb=out,
            offset_x=options.offsetX,
            offset_y=options.offsetY,
            match_score=1.0,
        )

    raise_if_cancelled()
    ih, iw = out.shape[:2]

    dx = options.offsetX
    dy = options.offsetY
    match_score = 1.0
    if options.autoAlign:
        auto_dx, auto_dy, match_score = _match_shift(
            template.ref_gx,
            template.ref_gy,
            out,
            template.bbox,
            options.searchRadius,
        )
        dx += auto_dx
        dy += auto_dy

    dst_x1 = template.bbox.x + dx
    dst_y1 = template.bbox.y + dy
    dst_x2 = dst_x1 + template.bbox.width
    dst_y2 = dst_y1 + template.bbox.height

    clip_x1 = max(0, dst_x1)
    clip_y1 = max(0, dst_y1)
    clip_x2 = min(iw, dst_x2)
    clip_y2 = min(ih, dst_y2)
    if clip_x2 <= clip_x1 or clip_y2 <= clip_y1:
        return DewatermarkApplyOutcome(
            image_rgb=out,
            offset_x=dx,
            offset_y=dy,
            match_score=round(match_score, 4),
        )

    src_x1 = clip_x1 - dst_x1
    src_y1 = clip_y1 - dst_y1
    src_x2 = src_x1 + (clip_x2 - clip_x1)
    src_y2 = src_y1 + (clip_y2 - clip_y1)

    alpha_slice = template.alpha[src_y1:src_y2, src_x1:src_x2]
    color_slice = template.color_weighted[src_y1:src_y2, src_x1:src_x2]

    active_mask = alpha_slice >= options.alphaThreshold
    if not np.any(active_mask):
        return DewatermarkApplyOutcome(
            image_rgb=out,
            offset_x=dx,
            offset_y=dy,
            match_score=round(match_score, 4),
        )

    eff_cap = min(0.92, max(template.max_alpha_cap, 0.85))
    eff_alpha = np.where(
        active_mask,
        np.clip(alpha_slice * options.strength, 0.0, eff_cap),
        0.0,
    ).astype(np.float32)
    eff_scale = np.where(
        alpha_slice > 1e-6,
        eff_alpha / np.maximum(alpha_slice, 1e-6),
        0.0,
    ).astype(np.float32)
    eff_color = np.where(
        active_mask[..., None],
        np.clip(color_slice * eff_scale[..., None], 0.0, eff_alpha[..., None]),
        0.0,
    ).astype(np.float32)

    patch = _to_float_rgb(out[clip_y1:clip_y2, clip_x1:clip_x2])
    denom = np.maximum(1.0 - eff_alpha[..., None], 1.0 - eff_cap)
    restored = np.clip((patch - eff_color) / denom, 0.0, 1.0)

    if options.dehalo > 0.0:
        raise_if_cancelled()
        restored_u8 = np.clip(np.round(restored * 255.0), 0, 255).astype(np.uint8)
        smooth_u8 = cv2.bilateralFilter(restored_u8, 5, 22, 22)
        smooth = smooth_u8.astype(np.float32) / 255.0
        ax = cv2.Sobel(eff_alpha, cv2.CV_32F, 1, 0, ksize=3)
        ay = cv2.Sobel(eff_alpha, cv2.CV_32F, 0, 1, ksize=3)
        edge_weight = np.clip(np.hypot(ax, ay) * 2.5, 0.0, 1.0) * options.dehalo
        restored = restored * (1.0 - edge_weight[..., None]) + smooth * edge_weight[..., None]

    restored_u8 = np.clip(np.round(restored * 255.0), 0, 255).astype(np.uint8)
    target_view = out[clip_y1:clip_y2, clip_x1:clip_x2]
    target_view[active_mask] = restored_u8[active_mask]

    return DewatermarkApplyOutcome(
        image_rgb=out,
        offset_x=dx,
        offset_y=dy,
        match_score=round(match_score, 4),
    )


def encode_dewatermark_image(
    image: RGBImage,
    *,
    output_format: str,
    output_quality: int,
) -> tuple[bytes, str]:
    pil_img = Image.fromarray(np.asarray(image, dtype=np.uint8), mode="RGB")
    buffer = io.BytesIO()
    try:
        if output_format == "jpeg":
            pil_img.save(buffer, format="JPEG", quality=output_quality)
            return buffer.getvalue(), "image/jpeg"
        if output_format == "webp":
            pil_img.save(buffer, format="WEBP", quality=output_quality)
            return buffer.getvalue(), "image/webp"
        pil_img.save(buffer, format="PNG")
        return buffer.getvalue(), "image/png"
    except (OSError, ValueError) as exc:
        raise DewatermarkError(
            f"Could not encode the restored page as {output_format.upper()}. "
            "Use PNG for pages that exceed this format's dimension limit."
        ) from exc
