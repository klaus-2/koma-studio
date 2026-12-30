from __future__ import annotations

import base64
import io
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import Final

import cv2
import numpy as np
from PIL import Image

from core.cancellation import raise_if_cancelled
from schemas.dewatermark import (
    DewatermarkApplyOptions,
    DewatermarkEstimateOptions,
    DewatermarkOffsetModel,
    DewatermarkPageStatus,
    DewatermarkRoiModel,
    DewatermarkSampleBoxModel,
)
from services.dewatermark_chapter import ChapterSamples
from services.dewatermark_matching import (
    MAX_OCCURRENCES_PER_PAGE,
    MatchTemplate,
    Occurrence,
    align_repeating_samples,
    clipped_gradients,
    find_edge_occurrences,
    find_occurrences,
    find_padded_sample,
    merge_occurrences,
    search_region,
    snap_anchor,
    template_from_crops,
    to_float_rgb,
)
from services.dewatermark_refinement import (
    include_faint_lines,
    refine_color_matte,
    refine_dehalo,
    refine_faint_matte,
    repeated_detail_mask,
)
from services.dewatermark_scale import locate_resized_area
from utils.image_codec import RGBImage

MIN_SAMPLE_COUNT: Final = 2
MAX_SAMPLE_COUNT: Final = 32
RECOMMENDED_MIN_SAMPLES: Final = 5
MAX_CACHED_TEMPLATES: Final = 16
MAX_CACHE_BYTES: Final = 256 * 1024 * 1024
MAX_TOTAL_ESTIMATE_PIXELS: Final = 64_000_000
MAX_MATTE_PIXELS: Final = 6_000_000
TEMPLATE_TTL_SECONDS: Final = 1800.0
OPAQUE_FILL_ALPHA: Final = 0.85
_MIN_AUTO_BBOX_DIM: Final = 12
_MIN_ROI_DIM: Final = 8
_UNGATED_SCORE: Final = -0.99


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
    detail_mask: np.ndarray | None = None
    allow_contrast_flip: bool = False

    @property
    def nbytes(self) -> int:
        return (
            self.alpha.nbytes
            + self.color_weighted.nbytes
            + self.ref_gx.nbytes
            + self.ref_gy.nbytes
            + (self.detail_mask.nbytes if self.detail_mask is not None else 0)
        )

    @property
    def match(self) -> MatchTemplate:
        return MatchTemplate(gx=self.ref_gx, gy=self.ref_gy, allow_contrast_flip=self.allow_contrast_flip)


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
    skipped_pages: list[int]
    warnings: list[str]


@dataclass(frozen=True, slots=True)
class DewatermarkApplyOutcome:
    image_rgb: RGBImage
    status: DewatermarkPageStatus
    matches: int
    offset_x: int
    offset_y: int
    match_score: float


@dataclass(frozen=True, slots=True)
class _PageOccurrence:
    page_index: int
    occurrence: Occurrence


@dataclass(frozen=True, slots=True)
class _OccurrenceSet:
    found: list[_PageOccurrence]
    skipped: list[int]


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

    total_x = np.zeros((common_h, common_w), dtype=np.float32)
    total_y = np.zeros_like(total_x)
    total_power = np.zeros_like(total_x)
    for page in pages:
        raise_if_cancelled()
        gx, gy = clipped_gradients(to_float_rgb(page[:common_h, :common_w]))
        total_x += gx
        total_y += gy
        total_power += gx ** 2 + gy ** 2
    count = len(pages)
    power = total_x ** 2 + total_y ** 2
    persistent = np.sqrt(np.maximum(0, power - total_power) / (count * (count - 1)))
    persistent[power < total_power * (count * 0.74)] = 0

    med = float(np.median(persistent))
    mad = float(np.median(np.abs(persistent - med))) + 1e-4
    threshold = max(0.045, med + 5.0 * mad)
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
    energies = np.bincount(np.asarray(labels, dtype=np.int32).ravel(), weights=persistent.ravel(), minlength=num_labels)
    for lbl in range(1, num_labels):
        raise_if_cancelled()
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        if area < 36 or bw < _MIN_AUTO_BBOX_DIM or bh < _MIN_AUTO_BBOX_DIM:
            continue
        bx = int(stats[lbl, cv2.CC_STAT_LEFT])
        by = int(stats[lbl, cv2.CC_STAT_TOP])
        energy = float(energies[lbl])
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
        line_overlap = min(best_box[3], cy2) - max(best_box[1], cy1)
        gap = max(best_box[0] - cx2, cx1 - best_box[2])
        same_line = (
            0 <= gap <= min(box_h, cy2 - cy1)
            and line_overlap >= 0.65 * max(box_h, cy2 - cy1)
            and energy >= best_score * 0.15
        )
        if same_line or (horiz_overlap > 0 and vert_gap <= max(36, box_h)):
            x1 = min(x1, cx1)
            y1 = min(y1, cy1)
            x2 = max(x2, cx2)
            y2 = max(y2, cy2)

    pad = 16
    x1 = max(0, x1 - pad)
    y1 = max(0, y1 - pad)
    x2 = min(common_w, x2 + pad)
    y2 = min(common_h, y2 + pad)
    y1, y2 = include_faint_lines(pages, x1, y1, x2, y2, common_h, MAX_MATTE_PIXELS)
    return DewatermarkRoiModel(x=x1, y=y1, width=x2 - x1, height=y2 - y1)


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
    holes = stats[:, cv2.CC_STAT_AREA] <= max_hole_area
    holes[0] = False
    holes[list(border_labels)] = False
    closed[holes[np.asarray(labels, dtype=np.int32)]] = 1

    return cv2.dilate(closed, np.ones((3, 3), np.uint8), iterations=1)


def _fit_color_palette(samples: np.ndarray, *, max_k: int = 3) -> np.ndarray | None:
    if samples.shape[0] < 16:
        return None
    rng = np.random.default_rng(0)
    best_score = float("inf")
    best_centers: np.ndarray | None = None
    for k in range(1, max_k + 1):
        if samples.shape[0] < k * 10:
            break
        centers = np.empty((k, 3), dtype=np.float32)
        centers[0] = samples[int(rng.integers(0, samples.shape[0]))]
        for idx in range(1, k):
            dists = np.min(
                np.sum((samples[:, None, :] - centers[None, :idx, :]) ** 2, axis=2),
                axis=1,
            )
            total = float(dists.sum())
            if total <= 1e-9:
                centers[idx] = samples[int(rng.integers(0, samples.shape[0]))]
            else:
                probs = dists / total
                centers[idx] = samples[int(rng.choice(samples.shape[0], p=probs))]
        for _ in range(25):
            sq_dists = np.sum((samples[:, None, :] - centers[None, :, :]) ** 2, axis=2)
            labels = np.argmin(sq_dists, axis=1)
            next_centers = centers.copy()
            for idx in range(k):
                members = samples[labels == idx]
                if members.shape[0] > 0:
                    next_centers[idx] = members.mean(axis=0)
            if float(np.max(np.abs(next_centers - centers))) < 1e-4:
                centers = next_centers
                break
            centers = next_centers
        sq_dists = np.sum((samples[:, None, :] - centers[None, :, :]) ** 2, axis=2)
        mse = float(np.min(sq_dists, axis=1).mean())
        score = mse + 0.004 * k
        if score < best_score:
            best_score = score
            best_centers = np.clip(centers, 0.0, 1.0).astype(np.float32)
    if best_centers is None:
        return None
    merged = best_centers
    changed = True
    while changed and len(merged) > 1:
        changed = False
        for i in range(len(merged)):
            for j in range(i + 1, len(merged)):
                if float(np.linalg.norm(merged[i] - merged[j])) < 0.08:
                    merged[i] = 0.5 * (merged[i] + merged[j])
                    merged = np.delete(merged, j, axis=0)
                    changed = True
                    break
            if changed:
                break
    return merged.astype(np.float32)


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
        flat_conf = 1.0 / ((1.0 + (local_var / 0.00025)) ** 2)
        clipped = np.any((roi <= (1.0 / 255.0)) | (roi >= (254.0 / 255.0)), axis=2)
        confs.append((flat_conf * np.where(clipped, 0.1, 1.0)).astype(np.float32))

    b_stack = np.stack(b_hats, axis=0)
    c_map = np.stack(confs, axis=0)
    c_stack = c_map[..., None]

    diff_mag = np.linalg.norm(i_stack - b_stack, axis=3)
    min_pages = max(2, int(np.ceil(0.6 * sample_count)))
    active_pages = (diff_mag > 0.016).sum(axis=0)
    valid_mask = (support > 0) & (active_pages >= min_pages)

    w_irls = c_stack * np.ones((sample_count, h, w, 3), dtype=np.float32)
    ridge = 4e-4
    alpha_irls = np.zeros((h, w), dtype=np.float32)
    cw_irls = np.zeros((h, w, 3), dtype=np.float32)
    var_b = np.zeros((h, w), dtype=np.float32)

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
        alpha_irls = np.where(valid_mask, 1.0 - one_minus_alpha, 0.0).astype(np.float32)
        cw_irls = np.where(
            valid_mask[..., None],
            i_bar - one_minus_alpha[..., None] * b_bar,
            0.0,
        ).astype(np.float32)
        if neutral_color:
            gray_b = cw_irls.mean(axis=2, keepdims=True)
            cw_irls = np.broadcast_to(gray_b, cw_irls.shape).copy()
        cw_irls = np.clip(cw_irls, 0.0, alpha_irls[..., None])
        pred = (1.0 - alpha_irls[None, ..., None]) * b_stack + cw_irls[None]
        resid = np.abs(i_stack - pred)
        w_irls = c_stack / np.maximum(1.0, resid / 0.015)

    alpha = alpha_irls
    color_weighted = cw_irls
    palette_sel = valid_mask & (alpha_irls > 0.08)
    if int(palette_sel.sum()) >= 24:
        w0 = np.clip(
            cw_irls[palette_sel] / np.maximum(alpha_irls[palette_sel, None], 1e-4),
            0.0,
            1.0,
        ).astype(np.float32)
        centers = _fit_color_palette(w0, max_k=3)
        if centers is not None:
            if neutral_color:
                centers = np.repeat(centers.mean(axis=1, keepdims=True), 3, axis=1).astype(
                    np.float32
                )
            best_res = np.full((h, w), np.inf, dtype=np.float32)
            pal_alpha = np.zeros((h, w), dtype=np.float32)
            pal_color = np.zeros((h, w, 3), dtype=np.float32)
            for center in centers:
                raise_if_cancelled()
                wc = np.broadcast_to(center, (h, w, 3)).astype(np.float32)
                delta = wc[None] - b_stack
                nw = c_map.copy()
                ac = np.zeros((h, w), dtype=np.float32)
                for _ in range(4):
                    num = (nw * ((i_stack - b_stack) * delta).sum(axis=-1)).sum(axis=0)
                    den = (nw * (delta * delta).sum(axis=-1)).sum(axis=0) + 1e-4
                    ac = np.clip(num / den, 0.0, max_alpha).astype(np.float32)
                    pr = (1.0 - ac[None, ..., None]) * b_stack + ac[None, ..., None] * wc[None]
                    nw = c_map / np.maximum(1.0, np.linalg.norm(i_stack - pr, axis=-1) / 0.02)
                pr = (1.0 - ac[None, ..., None]) * b_stack + ac[None, ..., None] * wc[None]
                res = (nw * np.linalg.norm(i_stack - pr, axis=-1)).sum(axis=0) / np.maximum(
                    nw.sum(axis=0), 1e-6
                )
                better = res < best_res
                best_res = np.where(better, res, best_res)
                pal_alpha = np.where(better, ac, pal_alpha)
                pal_color = np.where(better[..., None], wc, pal_color)
            data_trust = np.clip(var_b / (var_b + 0.045), 0.0, 1.0).astype(np.float32)
            alpha = np.where(
                valid_mask,
                data_trust * alpha_irls + (1.0 - data_trust) * pal_alpha,
                0.0,
            ).astype(np.float32)
            pal_cw = pal_alpha[..., None] * pal_color
            color_weighted = np.where(
                valid_mask[..., None],
                data_trust[..., None] * cw_irls + (1.0 - data_trust[..., None]) * pal_cw,
                0.0,
            ).astype(np.float32)
            if neutral_color:
                gray_b = color_weighted.mean(axis=2, keepdims=True)
                color_weighted = np.broadcast_to(gray_b, color_weighted.shape).copy()
            color_weighted = np.clip(color_weighted, 0.0, alpha[..., None])

    pred = (1.0 - alpha[None, ..., None]) * b_stack + color_weighted[None]
    err_model = np.median(np.linalg.norm(i_stack - pred, axis=3), axis=0)
    err_null = np.median(diff_mag, axis=0)
    improves = err_model < (0.88 * err_null)
    keep = valid_mask & improves & (alpha >= 0.02)

    alpha = np.where(keep, alpha, 0.0).astype(np.float32)
    color_weighted = np.where(keep[..., None], color_weighted, 0.0).astype(np.float32)
    if sample_count < RECOMMENDED_MIN_SAMPLES and int(keep.sum()) > 16:
        smooth_alpha = cv2.medianBlur(alpha, 3)
        smooth_color = cv2.medianBlur(color_weighted, 3)
        weight = np.clip(0.35 + 4.0 * np.abs(alpha - smooth_alpha), 0.0, 1.0)
        keep |= (smooth_alpha > 0.15) & (support > 0)
        alpha = np.where(keep, alpha + weight * (smooth_alpha - alpha), 0.0)
        color_weighted += weight[..., None] * (smooth_color - color_weighted)
        reliable = alpha[alpha > 0.03]
        if reliable.size >= 60:
            typical_peak = float(np.quantile(reliable, 0.82))
            if typical_peak < 0.62:
                outliers = alpha > typical_peak
                color_weighted[outliers] *= (typical_peak / alpha[outliers])[:, None]
                alpha[outliers] = typical_peak

    color_weighted = np.where(
        keep[..., None],
        np.clip(color_weighted, 0.0, alpha[..., None]),
        0.0,
    ).astype(np.float32)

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


def _crop_at(page: np.ndarray, x: int, y: int, bbox: DewatermarkRoiModel) -> np.ndarray | None:
    page_h, page_w = page.shape[:2]
    if x < 0 or y < 0 or x + bbox.width > page_w or y + bbox.height > page_h:
        return None
    return to_float_rgb(page[y : y + bbox.height, x : x + bbox.width])


def _page_for_box(pages: Sequence[np.ndarray], box: DewatermarkSampleBoxModel) -> np.ndarray:
    if box.pageIndex >= len(pages):
        raise DewatermarkError(
            f"Box page index {box.pageIndex} is outside the {len(pages)} uploaded sample pages."
        )
    return pages[box.pageIndex]


def _automatic_estimate_options(
    pages: Sequence[np.ndarray], options: DewatermarkEstimateOptions
) -> tuple[DewatermarkEstimateOptions, MatchTemplate | None]:
    if options.boxes or options.roi is not None:
        return options.model_copy(update={"alignment": "anywhere"}), None
    by_size: dict[tuple[int, ...], list[int]] = {}
    for index, page in enumerate(pages):
        by_size.setdefault(page.shape, []).append(index)
    indices = max(by_size.values(), key=len)
    if len(indices) * 2 <= len(pages):
        indices = list(range(len(pages)))
    if isinstance(pages, ChapterSamples):
        highest = max(shape[0] * shape[1] for shape in by_size)
        limit = min(MAX_SAMPLE_COUNT, MAX_TOTAL_ESTIMATE_PIXELS // highest)
        if limit < 2:
            raise DewatermarkError("Draw a box around the watermark on these large pages.")
        if len(indices) > limit:
            indices = [indices[round(slot * (len(indices) - 1) / (limit - 1))] for slot in range(limit)]
    candidates = [pages[index] for index in indices]
    try:
        bbox = _detect_auto_bbox(candidates)
    except DewatermarkNoWatermarkFoundError:
        aligned = align_repeating_samples(candidates)
        if aligned is None:
            raise
        reference_index, aligned_pages = aligned
        bbox = _detect_auto_bbox(aligned_pages)
    else:
        if len(indices) == len(pages):
            return options.model_copy(update={"alignment": "fixed", "roi": bbox}), None
        reference_index = 0
        aligned_pages = candidates
    seed = DewatermarkSampleBoxModel(pageIndex=indices[reference_index], **bbox.model_dump())
    _check_matte_budget(bbox, len(aligned_pages))
    cropped = [to_float_rgb(page[bbox.y:bbox.y + bbox.height, bbox.x:bbox.x + bbox.width]) for page in aligned_pages]
    return options.model_copy(update={"alignment": "anywhere", "boxes": [seed]}), template_from_crops(cropped)


def _resolve_reference(
    pages: Sequence[np.ndarray],
    options: DewatermarkEstimateOptions,
) -> tuple[int, DewatermarkRoiModel]:
    if options.boxes:
        first = options.boxes[0]
        page = _page_for_box(pages, first)
        return first.pageIndex, _clamp_roi(first, page.shape[1], page.shape[0])
    if options.alignment == "manual":
        raise DewatermarkError("Manual mode needs the watermark marked in at least 2 places.")
    if options.roi is not None:
        ref_h, ref_w = pages[0].shape[:2]
        return 0, _clamp_roi(options.roi, ref_w, ref_h)
    if options.alignment in ("vertical", "anywhere"):
        raise DewatermarkError(
            "Draw a box around one watermark before searching the page height or the whole page."
        )
    return 0, _detect_auto_bbox(pages)


def _search_page(
    page: np.ndarray,
    template: MatchTemplate,
    bbox: DewatermarkRoiModel,
    options: DewatermarkEstimateOptions | DewatermarkApplyOptions,
    *,
    min_score: float,
    max_count: int,
    offset_x: int = 0,
    offset_y: int = 0,
) -> list[Occurrence]:
    region = search_region(
        options.alignment,
        bbox,
        page_width=page.shape[1],
        page_height=page.shape[0],
        search_radius=options.searchRadius,
        offset_x=offset_x,
        offset_y=offset_y,
    )
    if region is None:
        return []
    found = find_occurrences(page, template, region, min_score=min_score, max_count=max_count)
    if isinstance(options, DewatermarkApplyOptions) and options.alignment in ("vertical", "anywhere"):
        found.extend(find_edge_occurrences(
            page, template, region, min_score=min_score, horizontal=options.alignment == "anywhere"
        ))
        found.sort(key=lambda item: item.score, reverse=True)
        found = merge_occurrences([], found, width=template.width, height=template.height)
    return found[:max_count]


def _collect_occurrences(
    pages: Sequence[np.ndarray],
    reference: tuple[int, DewatermarkRoiModel],
    options: DewatermarkEstimateOptions,
    template: MatchTemplate,
    *,
    refined: bool,
) -> _OccurrenceSet:
    ref_index, bbox = reference
    found: list[_PageOccurrence] = []
    if not refined or not options.boxes:
        found.append(_PageOccurrence(ref_index, Occurrence(x=bbox.x, y=bbox.y, score=1.0, anchor=bbox)))
    skipped: list[int] = []
    anchor_gate = options.minMatchScore if refined else min(0.05, options.minMatchScore)
    for box in (options.boxes if refined else options.boxes[1:]):
        raise_if_cancelled()
        page = _page_for_box(pages, box)
        snapped = snap_anchor(page, template, _clamp_roi(box, page.shape[1], page.shape[0]))
        if snapped is None or snapped.score < anchor_gate:
            skipped.append(box.pageIndex)
            continue
        if not any(
            prior.page_index == box.pageIndex
            and abs(prior.occurrence.x - snapped.x) < bbox.width // 2
            and abs(prior.occurrence.y - snapped.y) < bbox.height // 2
            for prior in found
        ):
            found.append(_PageOccurrence(box.pageIndex, snapped))
    if options.alignment == "manual":
        return _OccurrenceSet(found=found, skipped=skipped)

    boxed_pages = {box.pageIndex for box in options.boxes} | {ref_index}
    gate = options.minMatchScore if refined or options.alignment != "fixed" else _UNGATED_SCORE
    for index in range(len(pages)):
        if index in boxed_pages:
            continue
        raise_if_cancelled()
        page = pages[index]
        matches = _search_page(page, template, bbox, options, min_score=gate, max_count=1)
        if not refined and options.alignment == "anywhere" and (not matches or matches[0].score < 0.30):
            edge = find_padded_sample(page, template, min_score=gate)
            if edge is not None:
                matches = [edge]
        if matches:
            found.append(_PageOccurrence(index, matches[0]))
        else:
            skipped.append(index)
    return _OccurrenceSet(found=found, skipped=skipped)


def _common_sample_area(
    pages: Sequence[np.ndarray], bbox: DewatermarkRoiModel, occurrences: _OccurrenceSet,
) -> tuple[DewatermarkRoiModel, _OccurrenceSet]:
    left, top, right, bottom = 0, 0, bbox.width, bbox.height
    for sample in occurrences.found:
        height, width = pages[sample.page_index].shape[:2]
        hit = sample.occurrence
        left, top = max(left, -hit.x), max(top, -hit.y)
        right, bottom = min(right, width - hit.x), min(bottom, height - hit.y)
    if (left, top, right, bottom) == (0, 0, bbox.width, bbox.height):
        return bbox, occurrences
    visible = DewatermarkRoiModel(x=bbox.x + left, y=bbox.y + top, width=right - left, height=bottom - top)
    shifted = [
        _PageOccurrence(item.page_index, replace(item.occurrence, x=item.occurrence.x + left, y=item.occurrence.y + top))
        for item in occurrences.found
    ]
    return visible, _OccurrenceSet(shifted, occurrences.skipped)


def _check_matte_budget(bbox: DewatermarkRoiModel, count: int) -> None:
    if count * bbox.width * bbox.height > MAX_MATTE_PIXELS:
        raise DewatermarkError(
            "Watermark regions exceed the estimation memory budget. Draw a tighter box or select fewer samples."
        )


def _occurrence_crops(
    pages: Sequence[np.ndarray],
    occurrences: Sequence[_PageOccurrence],
    bbox: DewatermarkRoiModel,
) -> list[np.ndarray]:
    _check_matte_budget(bbox, len(occurrences))
    crops: list[np.ndarray] = []
    for item in occurrences:
        raise_if_cancelled()
        crop = _crop_at(pages[item.page_index], item.occurrence.x, item.occurrence.y, bbox)
        if crop is None:
            raise DewatermarkError("Matched region lies outside the sample page.")
        crops.append(crop)
    if len(crops) < MIN_SAMPLE_COUNT:
        raise DewatermarkNoWatermarkFoundError(
            "Fewer than 2 watermark occurrences matched the selected region. "
            "Mark the watermark on more pages or lower the minimum match score."
        )
    return crops


def _same_occurrences(left: Sequence[_PageOccurrence], right: Sequence[_PageOccurrence]) -> bool:
    def keys(items: Sequence[_PageOccurrence]) -> set[tuple[int, int, int]]:
        return {(item.page_index, item.occurrence.x, item.occurrence.y) for item in items}

    return keys(left) == keys(right)


def _validated_samples(pages: Sequence[RGBImage], options: DewatermarkEstimateOptions) -> list[np.ndarray]:
    if len(pages) < options.minimum_pages:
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
    return validated_pages


@dataclass(frozen=True, slots=True)
class _MatteFit:
    alpha: np.ndarray
    color: np.ndarray
    confidence: float
    preliminary: MatchTemplate
    match: MatchTemplate
    details: np.ndarray | None


def _fit_group(
    crops: Sequence[np.ndarray], options: DewatermarkEstimateOptions,
) -> _MatteFit:
    alpha, color, confidence = _solve_alpha_matte(
        crops, max_alpha=options.maxAlpha, neutral_color=options.neutralColor,
    )
    preliminary = _match_from_matte(crops, alpha)
    details = repeated_detail_mask(crops)
    if details is not None and np.mean(details) > 0.04:
        support = cv2.dilate(details.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
        alpha[~support] = 0.0
        color[~support] = 0.0
    if not options.neutralColor and len(crops) >= 4:
        refine_color_matte(crops, alpha, color, options.maxAlpha)
    elif details is not None and options.neutralColor:
        refine_faint_matte(crops, alpha, color, details, options.maxAlpha)
    match = _match_from_matte(crops, alpha) if len(crops) >= 3 else preliminary
    return _MatteFit(alpha, color, confidence, preliminary, match, details)


def _fit_samples(
    pages: Sequence[np.ndarray], occurrences: Sequence[_PageOccurrence], bbox: DewatermarkRoiModel,
    options: DewatermarkEstimateOptions,
) -> _MatteFit:
    capacity = min(MAX_SAMPLE_COUNT, MAX_MATTE_PIXELS // (bbox.width * bbox.height))
    if capacity < MIN_SAMPLE_COUNT or (capacity == 2 and len(occurrences) % 2):
        _check_matte_budget(bbox, max(MIN_SAMPLE_COUNT, len(occurrences)))
    groups = max(1, (len(occurrences) + capacity - 1) // capacity)
    if groups == 1:
        return _fit_group(_occurrence_crops(pages, occurrences, bbox), options)
    height, width = bbox.height, bbox.width
    alpha, votes, coarse_x, coarse_y, grad_x, grad_y = np.zeros((6, height, width), np.float32)
    color = np.zeros((height, width, 3), np.float32)
    confidence = 0.0
    for index in range(groups):
        raise_if_cancelled()
        group = occurrences[index::groups]
        fit = _fit_group(_occurrence_crops(pages, group, bbox), options)
        weight = len(group) / len(occurrences)
        alpha += fit.alpha * weight
        color += fit.color * weight
        confidence += fit.confidence * weight
        coarse_x += fit.preliminary.gx * weight
        coarse_y += fit.preliminary.gy * weight
        grad_x += fit.match.gx * weight
        grad_y += fit.match.gy * weight
        if fit.details is not None:
            votes += fit.details * weight
    return _MatteFit(alpha, color, confidence, MatchTemplate(coarse_x, coarse_y), MatchTemplate(grad_x, grad_y), votes >= 0.5)

def estimate_dewatermark_template(
    pages: Sequence[RGBImage],
    options: DewatermarkEstimateOptions,
) -> DewatermarkEstimateOutcome:
    validated_pages = pages if isinstance(pages, ChapterSamples) else _validated_samples(pages, options)
    automatic = options.alignment == "auto" and not options.boxes and options.roi is None
    consensus = None
    if options.alignment == "auto":
        options, consensus = _automatic_estimate_options(validated_pages, options)
    reference = _resolve_reference(validated_pages, options)
    ref_index, bbox = reference
    _check_matte_budget(bbox, MIN_SAMPLE_COUNT)
    reference_page = validated_pages[ref_index]
    ref_height, ref_width = reference_page.shape[:2]
    ref_crop = _crop_at(reference_page, bbox.x, bbox.y, bbox)
    del reference_page
    if ref_crop is None:
        raise DewatermarkError("Selected region lies outside the reference image bounds.")

    allow_flip = not options.neutralColor and len(pages) >= 4
    initial_template = replace(consensus or template_from_crops([ref_crop]), allow_contrast_flip=allow_flip)
    if initial_template.is_flat:
        raise DewatermarkNoWatermarkFoundError(
            "The selected region has no visible watermark structure. "
            "Draw the box tightly around a watermark."
        )
    first_pass = _collect_occurrences(
        validated_pages, reference, options, initial_template, refined=False
    )
    if options.alignment == "anywhere":
        bbox, first_pass = _common_sample_area(validated_pages, bbox, first_pass)
        reference = (ref_index, bbox)
    initial = _fit_samples(validated_pages, first_pass.found, bbox, options)
    match = replace(initial.preliminary, allow_contrast_flip=allow_flip)
    occurrence_set = first_pass
    if not match.is_flat:
        occurrence_set = _collect_occurrences(validated_pages, reference, options, match, refined=True)
    kept = occurrence_set.found
    if _same_occurrences(kept, first_pass.found):
        fitted = initial
    else:
        fitted = _fit_samples(validated_pages, kept, bbox, options)
    alpha, color_weighted = fitted.alpha, fitted.color
    match, detail_mask, confidence = fitted.match, fitted.details, fitted.confidence
    active = alpha > 0.02
    active_count = int(active.sum())
    if active_count < 8:
        raise DewatermarkNoWatermarkFoundError(
            "Estimated watermark opacity is too weak inside the selected region. "
            "Check the selection box or provide more pages with varied backgrounds."
        )

    if automatic and np.median(alpha[active]) >= 0.95 * options.maxAlpha:
        raise DewatermarkNoWatermarkFoundError(
            "Repeated content appears opaque. Select the watermark manually to avoid editing page artwork."
        )

    warnings: list[str] = []
    if len(kept) < RECOMMENDED_MIN_SAMPLES:
        warnings.append("low_sample_count")
    used_pages = {item.page_index for item in kept}
    skipped_pages = sorted(
        {index for index in occurrence_set.skipped if index not in used_pages}
    )
    if skipped_pages:
        warnings.append("pages_skipped")

    raise_if_cancelled()
    alpha_url, color_url = _build_previews(alpha, color_weighted)
    raise_if_cancelled()
    template = DewatermarkTemplate(
        template_id=uuid.uuid4().hex,
        bbox=bbox,
        reference_width=int(ref_width),
        reference_height=int(ref_height),
        alpha=alpha,
        color_weighted=color_weighted,
        ref_gx=match.gx,
        ref_gy=match.gy,
        max_alpha_cap=options.maxAlpha,
        created_at=time.monotonic(),
        detail_mask=detail_mask,
        allow_contrast_flip=allow_flip,
    )
    if template.nbytes > MAX_CACHE_BYTES:
        raise DewatermarkError(
            "Estimated watermark template exceeds the cache memory budget. Select a smaller region."
        )
    _TEMPLATE_CACHE.put(template)

    return DewatermarkEstimateOutcome(
        template=template,
        sample_count=len(kept),
        coverage_ratio=round(float(active_count / max(alpha.size, 1)), 4),
        mean_alpha=round(float(alpha[active].mean()), 4),
        max_alpha=round(float(alpha[active].max()), 4),
        confidence=round(confidence, 4),
        alpha_preview_data_url=alpha_url,
        color_preview_data_url=color_url,
        offsets=[
            DewatermarkOffsetModel(
                pageIndex=item.page_index,
                dx=item.occurrence.x - bbox.x,
                dy=item.occurrence.y - bbox.y,
                score=round(item.occurrence.score, 4),
            )
            for item in kept
        ],
        skipped_pages=skipped_pages,
        warnings=warnings,
    )


def _match_from_matte(crops: Sequence[np.ndarray], alpha: np.ndarray) -> MatchTemplate:
    match = template_from_crops(crops)
    outside = cv2.dilate((alpha > 0.02).astype(np.uint8), np.ones((3, 3), np.uint8)) == 0
    match.gx[outside] = 0
    match.gy[outside] = 0
    return match


def _locate_for_apply(
    page: np.ndarray,
    template: DewatermarkTemplate,
    options: DewatermarkApplyOptions,
) -> list[Occurrence]:
    match = template.match
    anchored: list[Occurrence] = []
    for anchor in options.anchors:
        raise_if_cancelled()
        clamped = _clamp_roi(anchor, page.shape[1], page.shape[0])
        snapped = snap_anchor(page, match, clamped)
        if snapped is not None and snapped.score >= options.minMatchScore:
            anchored.append(snapped)
    if options.alignment == "manual":
        return merge_occurrences(anchored, [], width=match.width, height=match.height)
    max_count = MAX_OCCURRENCES_PER_PAGE if options.alignment in ("vertical", "anywhere") else 1
    searched = _search_page(
        page,
        match,
        template.bbox,
        options,
        min_score=options.minMatchScore,
        max_count=max_count,
        offset_x=options.offsetX,
        offset_y=options.offsetY,
    )
    return merge_occurrences(anchored, searched, width=match.width, height=match.height)


def _verify_physical_inversion(
    patch: np.ndarray,
    restored: np.ndarray,
    template: DewatermarkTemplate,
    active_mask: np.ndarray,
    score: float,
) -> bool:
    if score >= 0.55:
        return True
    ax = cv2.Sobel(template.alpha, cv2.CV_32F, 1, 0, ksize=3)
    ay = cv2.Sobel(template.alpha, cv2.CV_32F, 0, 1, ksize=3)
    band = cv2.dilate((np.hypot(ax, ay) > 0.06).astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    if int(band.sum()) < 16:
        band = active_mask
    t_norm2 = float((template.ref_gx[band] ** 2 + template.ref_gy[band] ** 2).sum())
    if t_norm2 <= 1e-6:
        return True
    pgx, pgy = clipped_gradients(patch)
    if score < 0.30:
        reference = cv2.magnitude(template.ref_gx, template.ref_gy)
        supported = cv2.magnitude(pgx, pgy) >= 0.25 * reference
        if reference[supported].sum() < 0.35 * reference.sum():
            return False
    igx, igy = clipped_gradients(restored)
    proj_before = float(
        (pgx[band] * template.ref_gx[band] + pgy[band] * template.ref_gy[band]).sum()
    ) / t_norm2
    proj_after = float(
        (igx[band] * template.ref_gx[band] + igy[band] * template.ref_gy[band]).sum()
    ) / t_norm2
    abs_drop = abs(proj_before) - abs(proj_after)
    if proj_before > 0.04 and abs_drop > 0.01:
        return True
    if not template.allow_contrast_flip or score < 0.25:
        return False
    before = np.hypot(pgx[band], pgy[band]).mean()
    after = np.hypot(igx[band], igy[band]).mean()
    return bool(before > 0.02 and after < 0.82 * before)


def _restore_occurrence(
    out: np.ndarray,
    template: DewatermarkTemplate,
    occurrence: Occurrence,
    options: DewatermarkApplyOptions,
) -> bool:
    height, width = template.alpha.shape
    view = out[max(0, occurrence.y) : occurrence.y + height, max(0, occurrence.x) : occurrence.x + width]
    if view.shape[:2] != (height, width):
        top, left = max(0, -occurrence.y), max(0, -occurrence.x)
        height, width = view.shape[:2]
        visible = np.s_[top : top + height, left : left + width]
        template = replace(
            template,
            alpha=template.alpha[visible],
            color_weighted=template.color_weighted[visible],
            ref_gx=template.ref_gx[visible],
            ref_gy=template.ref_gy[visible],
            detail_mask=template.detail_mask[visible] if template.detail_mask is not None else None,
        )
    active_mask = (template.alpha > 0) & (template.alpha >= options.alphaThreshold)
    if not np.any(active_mask):
        return False

    eff_cap = min(0.92, max(template.max_alpha_cap, OPAQUE_FILL_ALPHA))
    eff_alpha = np.where(
        active_mask,
        np.clip(template.alpha * options.strength, 0.0, eff_cap),
        0.0,
    ).astype(np.float32)
    eff_scale = np.where(
        template.alpha > 1e-6,
        eff_alpha / np.maximum(template.alpha, 1e-6),
        0.0,
    ).astype(np.float32)
    eff_color = np.where(
        active_mask[..., None],
        np.clip(template.color_weighted * eff_scale[..., None], 0.0, eff_alpha[..., None]),
        0.0,
    ).astype(np.float32)

    patch = to_float_rgb(view)
    denom = np.maximum(1.0 - eff_alpha[..., None], 1.0 - eff_cap)
    restored = np.clip((patch - eff_color) / denom, 0.0, 1.0).astype(np.float32)

    if not _verify_physical_inversion(
        patch, restored, template, active_mask, occurrence.score
    ):
        return False

    if options.dehalo > 0.0:
        details = template.detail_mask if options.alphaThreshold <= 0.03 else None
        active_mask = refine_dehalo(patch, restored, active_mask, details, options.dehalo, options.strength)

    restored_u8 = np.clip(np.round(restored * 255.0), 0, 255).astype(np.uint8)
    fill_threshold = max(0.70, min(OPAQUE_FILL_ALPHA, template.max_alpha_cap - 0.02))
    opaque = active_mask & (eff_alpha >= fill_threshold)
    if options.fillOpaque and np.any(opaque):
        fill_mask = cv2.dilate(opaque.astype(np.uint8), np.ones((3, 3), np.uint8)) * 255
        restored_u8 = cv2.inpaint(restored_u8, fill_mask, 3, cv2.INPAINT_TELEA)
        active_mask = active_mask | (fill_mask > 0)
    if occurrence.anchor is not None:
        anchor = occurrence.anchor
        rows, cols = np.ogrid[:height, :width]
        left, top = anchor.x - occurrence.x, anchor.y - occurrence.y
        active_mask &= (rows >= top) & (rows < top + anchor.height)
        active_mask &= (cols >= left) & (cols < left + anchor.width)
    if np.array_equal(view[active_mask], restored_u8[active_mask]):
        return False
    view[active_mask] = restored_u8[active_mask]
    return True


def locate_dewatermark_areas(
    image: RGBImage, options: DewatermarkApplyOptions,
) -> list[DewatermarkRoiModel]:
    template = get_dewatermark_template(options.templateId)
    page = _validate_rgb_image(image, label="Target page")
    height, width = page.shape[:2]
    areas: list[DewatermarkRoiModel] = []
    verification = options.model_copy(update={"strength": 1.0, "dehalo": 0.0, "fillOpaque": False})
    for hit in _locate_for_apply(page, template, verification):
        raise_if_cancelled()
        left, top = max(0, hit.x), max(0, hit.y)
        right, bottom = min(width, hit.x + template.bbox.width), min(height, hit.y + template.bbox.height)
        if right - left < _MIN_ROI_DIM or bottom - top < _MIN_ROI_DIM:
            continue
        patch = page[top:bottom, left:right].copy()
        relative = Occurrence(hit.x - left, hit.y - top, hit.score)
        if _restore_occurrence(patch, template, relative, verification):
            areas.append(DewatermarkRoiModel(x=left, y=top, width=right - left, height=bottom - top))
    if not areas and options.alignment == "anywhere":
        resized = locate_resized_area(page, template.match, options.minMatchScore)
        if resized is not None:
            areas.append(resized)
    return areas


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
            status="skipped",
            matches=0,
            offset_x=options.offsetX,
            offset_y=options.offsetY,
            match_score=0.0,
        )

    raise_if_cancelled()
    occurrences = _locate_for_apply(out, template, options)
    restored: list[Occurrence] = []
    for item in occurrences:
        raise_if_cancelled()
        if _restore_occurrence(out, template, item, options):
            restored.append(item)
    if not restored:
        return DewatermarkApplyOutcome(
            image_rgb=out,
            status="skipped" if options.alignment == "manual" and not options.anchors else "no_match",
            matches=0,
            offset_x=options.offsetX,
            offset_y=options.offsetY,
            match_score=round(max((item.score for item in occurrences), default=0.0), 4),
        )

    best = max(restored, key=lambda item: item.score)
    return DewatermarkApplyOutcome(
        image_rgb=out,
        status="cleaned",
        matches=len(restored),
        offset_x=best.x - template.bbox.x,
        offset_y=best.y - template.bbox.y,
        match_score=round(best.score, 4),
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
