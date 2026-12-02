from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Final, Literal

import cv2
import numpy as np
from numpy.typing import NDArray

from utils.image_codec import MaskImage, RGBImage, validate_mask, validate_rgb
from utils.workers import run_native

type InpaintMethod = Literal["no-op", "solid_fill", "hybrid", "model_only"]
type BackgroundComplexity = Literal["simple", "complex"]

MIN_COMPONENT_AREA: Final = 9
RING_RADIUS: Final = 4
MIN_RING_PIXELS: Final = 24
MAX_HEURISTIC_COMPONENTS: Final = 10_000
MAX_ROI_WORK_MULTIPLIER: Final = 4

_RING_KERNEL: Final = cv2.getStructuringElement(
    cv2.MORPH_ELLIPSE,
    (RING_RADIUS * 2 + 1, RING_RADIUS * 2 + 1),
)
_NEIGHBOR_KERNEL: Final = np.ones((3, 3), dtype=np.uint8)
SOLID_FILL_MAX_BORDER_STD: Final[float] = 15.0
NLM_DENOISE_MIN_BORDER_STD: Final[float] = 0.25
MAX_MASK_GROWTH_STEPS: Final[int] = 11
MASK_GROWTH_STEP_PX: Final[int] = 2


def weiszfeld_geometric_median(
    points: NDArray[np.float32],
    *,
    max_iter: int = 25,
    eps: float = 1e-3,
) -> NDArray[np.float32]:
    if points.size == 0:
        return np.zeros(3, dtype=np.float32)
    pts = np.asarray(points, dtype=np.float32)
    if pts.shape[0] == 1:
        return pts[0].copy()
    estimate = np.median(pts, axis=0).astype(np.float32)
    for _ in range(max_iter):
        diff = pts - estimate[np.newaxis, :]
        dists = np.linalg.norm(diff, axis=1)
        weights = 1.0 / np.maximum(dists, eps)
        cand = np.sum(pts * weights[:, np.newaxis], axis=0) / np.sum(weights)
        if float(np.linalg.norm(cand - estimate)) < eps:
            estimate = cand
            break
        estimate = cand
    return np.clip(estimate, 0.0, 255.0).astype(np.float32)


@dataclass(frozen=True, slots=True)
class HeuristicInpaintPreparation:
    image_rgb: RGBImage
    remaining_mask: MaskImage
    filled_components: int
    total_components: int

    @property
    def needs_model_inpaint(self) -> bool:
        return bool(np.any(self.remaining_mask))

    @property
    def method_label(self) -> InpaintMethod:
        if self.total_components == 0:
            return "no-op"
        if not self.needs_model_inpaint:
            return "solid_fill"
        return "hybrid" if self.filled_components else "model_only"


@dataclass(frozen=True, slots=True)
class _RingStatistics:
    fill_rgb: NDArray[np.uint8]
    gray_std: float
    max_channel_std: float
    saturation_mean: float
    channel_span_p90_p10: float


def _validate_inputs(image_rgb: RGBImage, mask: MaskImage) -> None:
    validate_rgb(image_rgb)
    validate_mask(mask)
    if mask.shape != image_rgb.shape[:2]:
        raise ValueError("Mask shape must match the RGB image")


def _validate_thresholds(*values: float) -> None:
    if not all(math.isfinite(value) and value >= 0 for value in values):
        raise ValueError("Thresholds must be finite and nonnegative")


def _ring_statistics(
    roi_rgb: RGBImage,
    roi_component: NDArray[np.bool_],
    roi_mask: MaskImage,
) -> _RingStatistics | None:
    component = roi_component.astype(np.uint8)
    dilated = np.asarray(
        cv2.dilate(
            component,
            _RING_KERNEL,
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        ),
        dtype=np.uint8,
    )
    ring_pixels = roi_rgb[(dilated > 0) & (roi_mask == 0)]
    if ring_pixels.shape[0] < MIN_RING_PIXELS:
        return None

    pixels = ring_pixels.astype(np.float32)
    column = ring_pixels.reshape(-1, 1, 3)
    gray = np.asarray(cv2.cvtColor(column, cv2.COLOR_RGB2GRAY), dtype=np.float32)
    hsv = np.asarray(cv2.cvtColor(column, cv2.COLOR_RGB2HSV), dtype=np.uint8)
    p90 = np.percentile(pixels, 90, axis=0)
    p10 = np.percentile(pixels, 10, axis=0)
    return _RingStatistics(
        fill_rgb=np.rint(weiszfeld_geometric_median(pixels)).astype(np.uint8),
        gray_std=float(np.std(gray)),
        max_channel_std=float(np.max(np.std(pixels, axis=0))),
        saturation_mean=float(np.mean(hsv[:, :, 1])),
        channel_span_p90_p10=float(np.max(p90 - p10)),
    )


def detect_background_complexity(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    gradient_threshold: float = 12.0,
    line_density_threshold: float = 0.15,
) -> BackgroundComplexity:
    """Inspect spatial gradients in observable context surrounding the mask."""
    _validate_inputs(image_rgb, mask)
    _validate_thresholds(gradient_threshold, line_density_threshold)
    if line_density_threshold > 1:
        raise ValueError("Line density threshold must not exceed one")
    if not np.any(mask):
        return "simple"

    binary: MaskImage = (mask > 0).astype(np.uint8)
    x, y, width, height = cv2.boundingRect(binary)
    padding = RING_RADIUS + 2
    x0, y0 = max(0, x - padding), max(0, y - padding)
    x1 = min(mask.shape[1], x + width + padding)
    y1 = min(mask.shape[0], y + height + padding)

    roi_mask = binary[y0:y1, x0:x1]
    surrounding = cv2.dilate(roi_mask, _RING_KERNEL) > 0
    unmasked: MaskImage = (roi_mask == 0).astype(np.uint8)
    valid_neighbors = cv2.erode(
        unmasked,
        _NEIGHBOR_KERNEL,
        borderType=cv2.BORDER_CONSTANT,
        borderValue=0,
    ) > 0
    context = surrounding & valid_neighbors
    if np.count_nonzero(context) < MIN_RING_PIXELS:
        return "complex"

    gray = cv2.cvtColor(image_rgb[y0:y1, x0:x1], cv2.COLOR_RGB2GRAY)
    dx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3, scale=1 / 8)
    dy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3, scale=1 / 8)
    magnitude = np.asarray(cv2.magnitude(dx, dy), dtype=np.float32)
    line_density = float(np.mean(magnitude[context] > gradient_threshold))
    return "complex" if line_density > line_density_threshold else "simple"


def apply_need_inpaint_heuristic(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    background_std_threshold: float = 8.0,
    color_std_threshold: float = 9.0,
    saturation_threshold: float = 18.0,
    flat_color_std_threshold: float = 4.0,
    flat_color_span_threshold: float = 10.0,
) -> HeuristicInpaintPreparation:
    _validate_inputs(image_rgb, mask)
    _validate_thresholds(
        background_std_threshold,
        color_std_threshold,
        saturation_threshold,
        flat_color_std_threshold,
        flat_color_span_threshold,
    )

    binary: MaskImage = (mask > 0).astype(np.uint8)
    binary *= np.uint8(255)
    prepared = image_rgb.copy()
    remaining = binary.copy()
    if not np.any(binary):
        return HeuristicInpaintPreparation(prepared, remaining, 0, 0)

    count, raw_labels, raw_stats, _ = cv2.connectedComponentsWithStats(
        binary,
        connectivity=8,
        ltype=cv2.CV_32S,
    )
    labels: NDArray[np.int32] = np.asarray(raw_labels, dtype=np.int32)
    stats: NDArray[np.int32] = np.asarray(raw_stats, dtype=np.int32)
    total = count - 1
    height, width = binary.shape
    filled = 0
    roi_work = 0
    work_budget = binary.size * MAX_ROI_WORK_MULTIPLIER

    for label in range(1, min(count, MAX_HEURISTIC_COMPONENTS + 1)):
        x, y, component_width, component_height, area = (
            int(value) for value in stats[label]
        )
        if area < MIN_COMPONENT_AREA:
            continue

        y0 = max(0, y - RING_RADIUS)
        y1 = min(height, y + component_height + RING_RADIUS)
        x0 = max(0, x - RING_RADIUS)
        x1 = min(width, x + component_width + RING_RADIUS)
        roi_work += (y1 - y0) * (x1 - x0)
        if roi_work > work_budget:
            break

        component = labels[y0:y1, x0:x1] == label
        ring = _ring_statistics(
            image_rgb[y0:y1, x0:x1],
            component,
            binary[y0:y1, x0:x1],
        )
        if ring is None:
            continue

        is_flat_neutral = (
            ring.saturation_mean <= saturation_threshold
            and ring.gray_std <= background_std_threshold
            and ring.max_channel_std <= color_std_threshold
        )
        is_flat_colored = (
            ring.saturation_mean > saturation_threshold
            and ring.max_channel_std <= flat_color_std_threshold
            and ring.channel_span_p90_p10 <= flat_color_span_threshold
        )
        if not (is_flat_neutral or is_flat_colored):
            continue

        prepared[y0:y1, x0:x1][component] = ring.fill_rgb
        remaining[y0:y1, x0:x1][component] = 0
        filled += 1

    return HeuristicInpaintPreparation(prepared, remaining, filled, total)


async def apply_need_inpaint_heuristic_async(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    background_std_threshold: float = 8.0,
    color_std_threshold: float = 9.0,
    saturation_threshold: float = 18.0,
    flat_color_std_threshold: float = 4.0,
    flat_color_span_threshold: float = 10.0,
) -> HeuristicInpaintPreparation:
    return await run_native(
        apply_need_inpaint_heuristic,
        image_rgb,
        mask,
        background_std_threshold=background_std_threshold,
        color_std_threshold=color_std_threshold,
        saturation_threshold=saturation_threshold,
        flat_color_std_threshold=flat_color_std_threshold,
        flat_color_span_threshold=flat_color_span_threshold,
    )


def probe_best_solid_fill_mask(
    roi_rgb: RGBImage,
    roi_component: NDArray[np.bool_],
    roi_mask: MaskImage,
    *,
    max_steps: int = MAX_MASK_GROWTH_STEPS,
    step_px: int = MASK_GROWTH_STEP_PX,
) -> tuple[NDArray[np.bool_], float, NDArray[np.uint8]] | None:
    best_mask = roi_component.copy()
    best_sigma = float("inf")
    best_fill = np.zeros(3, dtype=np.uint8)
    one_px = np.ones((3, 3), dtype=np.uint8)
    step_ksize = step_px * 2 + 1
    step_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (step_ksize, step_ksize))
    current = roi_component.astype(np.uint8)

    for _ in range(max_steps):
        border = (cv2.dilate(current, one_px, borderType=cv2.BORDER_CONSTANT, borderValue=0) > 0) & (current == 0) & (roi_mask == 0)
        if np.count_nonzero(border) >= 8:
            border_pixels = roi_rgb[border].astype(np.float32)
            gray = cv2.cvtColor(roi_rgb[border].reshape(-1, 1, 3), cv2.COLOR_RGB2GRAY)
            sigma = float(np.std(gray))
            if sigma < best_sigma:
                best_sigma = sigma
                best_mask = current > 0
                best_fill = np.rint(weiszfeld_geometric_median(border_pixels)).astype(np.uint8)
                if sigma <= NLM_DENOISE_MIN_BORDER_STD:
                    break
        current = cv2.dilate(current, step_kernel, borderType=cv2.BORDER_CONSTANT, borderValue=0)

    if not math.isfinite(best_sigma) or best_sigma > SOLID_FILL_MAX_BORDER_STD:
        return None
    return best_mask, best_sigma, best_fill


def apply_localized_nlm_denoise(
    image_rgb: RGBImage,
    component_mask: MaskImage,
    *,
    feather_px: int = 1,
) -> RGBImage:
    support = component_mask > 0
    if not np.any(support):
        return image_rgb
    ys, xs = np.nonzero(support)
    pad = 12
    x0 = max(0, int(xs.min()) - pad)
    y0 = max(0, int(ys.min()) - pad)
    x1 = min(image_rgb.shape[1], int(xs.max()) + pad + 1)
    y1 = min(image_rgb.shape[0], int(ys.max()) + pad + 1)
    crop = image_rgb[y0:y1, x0:x1]
    if crop.shape[0] < 8 or crop.shape[1] < 8:
        return image_rgb
    if np.array_equal(crop[:, :, 0], crop[:, :, 1]) and np.array_equal(crop[:, :, 1], crop[:, :, 2]):
        gray = crop[:, :, 0]
        denoised_gray = cv2.fastNlMeansDenoising(gray, None, h=6, templateWindowSize=7, searchWindowSize=21)
        denoised = np.dstack((denoised_gray, denoised_gray, denoised_gray))
    else:
        denoised = cv2.fastNlMeansDenoisingColored(crop, None, h=6, hColor=6, templateWindowSize=7, searchWindowSize=21)

    sub_support = support[y0:y1, x0:x1]
    dist = cv2.distanceTransform(sub_support.astype(np.uint8), cv2.DIST_L2, 3)
    alpha = np.clip(dist / float(max(1, feather_px)), 0.0, 1.0) * sub_support
    alpha_3 = alpha.astype(np.float32)[:, :, np.newaxis]
    blended = denoised.astype(np.float32) * alpha_3 + crop.astype(np.float32) * (1.0 - alpha_3)
    np.rint(blended, out=blended)
    np.clip(blended, 0.0, 255.0, out=blended)
    out = image_rgb.copy()
    out[y0:y1, x0:x1] = blended.astype(np.uint8)
    return out


def apply_tier1_solid_fill_rgba(
    image_rgba: NDArray[np.uint8],
    mask: MaskImage,
) -> tuple[NDArray[np.uint8], MaskImage]:
    if image_rgba.ndim != 3 or image_rgba.shape[2] != 4:
        raise ValueError("Expected HxWx4 RGBA image")
    out = image_rgba.copy()
    binary = (mask > 0).astype(np.uint8) * 255
    remaining = binary.copy()
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    for lbl in range(1, num_labels):
        x = int(stats[lbl, cv2.CC_STAT_LEFT])
        y = int(stats[lbl, cv2.CC_STAT_TOP])
        w = int(stats[lbl, cv2.CC_STAT_WIDTH])
        h = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        x0, y0 = max(0, x - 6), max(0, y - 6)
        x1, y1 = min(image_rgba.shape[1], x + w + 6), min(image_rgba.shape[0], y + h + 6)
        comp = (labels[y0:y1, x0:x1] == lbl).astype(np.uint8)
        dilated = cv2.dilate(comp, kernel, borderType=cv2.BORDER_CONSTANT, borderValue=0) > 0
        ring = dilated & (binary[y0:y1, x0:x1] == 0)
        if not np.any(ring):
            continue
        ring_rgba = image_rgba[y0:y1, x0:x1][ring]
        if float(np.median(ring_rgba[:, 3])) <= 16.0:
            out[y0:y1, x0:x1][comp > 0] = np.array([0, 0, 0, 0], dtype=np.uint8)
            remaining[y0:y1, x0:x1][comp > 0] = 0
            continue
        ring_rgb = ring_rgba[:, :3].astype(np.float32)
        if float(np.max(np.std(ring_rgb, axis=0))) <= SOLID_FILL_MAX_BORDER_STD:
            fill = np.rint(weiszfeld_geometric_median(ring_rgb)).astype(np.uint8)
            out[y0:y1, x0:x1][comp > 0] = np.array([fill[0], fill[1], fill[2], 255], dtype=np.uint8)
            remaining[y0:y1, x0:x1][comp > 0] = 0
    return out, remaining


def apply_three_tier_preparation(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    tier2_mode: Literal["none", "auto", "harmonic", "shiftmap", "frosted"] = "none",
    bg_type: str | None = None,
    enable_nlm_denoise: bool = True,
) -> HeuristicInpaintPreparation:
    prep = apply_need_inpaint_heuristic(image_rgb, mask)
    prepared = prep.image_rgb
    remaining = prep.remaining_mask
    filled = prep.filled_components

    if enable_nlm_denoise and filled > 0:
        filled_mask = np.where((mask > 0) & (remaining == 0), np.uint8(255), np.uint8(0))
        if np.any(filled_mask):
            prepared = apply_localized_nlm_denoise(prepared, filled_mask, feather_px=1)

    if tier2_mode != "none" and np.any(remaining):
        from models.inpainting.math_inpainters import run_tier2_math_inpaint

        tier2_rgb, new_remaining, tier2_count = run_tier2_math_inpaint(
            prepared,
            remaining,
            mode=tier2_mode,
            bg_type=bg_type,
        )
        prepared = tier2_rgb
        remaining = new_remaining
        filled += tier2_count

    return HeuristicInpaintPreparation(prepared, remaining, filled, prep.total_components)
