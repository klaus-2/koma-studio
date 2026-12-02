from __future__ import annotations

from typing import Literal

import cv2
import numpy as np
from numpy.typing import NDArray

from core.cancellation import raise_if_cancelled
from utils.image_codec import MaskImage, RGBImage, validate_mask, validate_rgb

type Tier2Mode = Literal["auto", "harmonic", "shiftmap", "frosted"]


def _ring_points_and_values(
    image_rgb: RGBImage,
    component_mask: MaskImage,
    *,
    ring_px: int = 8,
) -> tuple[NDArray[np.float32], NDArray[np.float32]] | None:
    binary = (component_mask > 0).astype(np.uint8)
    ksize = max(3, ring_px * 2 + 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize))
    dilated = cv2.dilate(binary, kernel, iterations=1)
    ring = (dilated > 0) & (binary == 0)
    ys, xs = np.nonzero(ring)
    if xs.size < 6:
        return None
    coords = np.column_stack(
        (xs.astype(np.float32), ys.astype(np.float32), np.ones(xs.size, dtype=np.float32))
    )
    vals = image_rgb[ys, xs].astype(np.float32)
    return coords, vals


def inpaint_harmonic_gradient(image_rgb: RGBImage, mask: MaskImage) -> RGBImage:
    validate_rgb(image_rgb)
    validate_mask(mask)
    if not np.any(mask):
        return image_rgb.copy()

    binary = np.where(mask > 0, np.uint8(255), np.uint8(0))
    telea = cv2.inpaint(image_rgb, binary, 5.0, cv2.INPAINT_TELEA)
    out = image_rgb.copy()
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)

    for lbl in range(1, num_labels):
        raise_if_cancelled()
        x = int(stats[lbl, cv2.CC_STAT_LEFT])
        y = int(stats[lbl, cv2.CC_STAT_TOP])
        w = int(stats[lbl, cv2.CC_STAT_WIDTH])
        h = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        pad = 10
        x0, y0 = max(0, x - pad), max(0, y - pad)
        x1, y1 = min(image_rgb.shape[1], x + w + pad), min(image_rgb.shape[0], y + h + pad)
        comp = (labels[y0:y1, x0:x1] == lbl).astype(np.uint8)
        ring = _ring_points_and_values(image_rgb[y0:y1, x0:x1], comp)
        if ring is None:
            out[y0:y1, x0:x1][comp > 0] = telea[y0:y1, x0:x1][comp > 0]
            continue

        coords, vals = ring
        coeffs, _, _, _ = np.linalg.lstsq(coords, vals, rcond=None)
        gy, gx = np.nonzero(comp > 0)
        query = np.column_stack(
            (gx.astype(np.float32), gy.astype(np.float32), np.ones(gx.size, dtype=np.float32))
        )
        plane = np.clip(query @ coeffs, 0.0, 255.0)
        telea_vals = telea[y0:y1, x0:x1][gy, gx].astype(np.float32)
        blended = np.rint(0.65 * plane + 0.35 * telea_vals).astype(np.uint8)
        out[y0:y1, x0:x1][gy, gx] = blended

    return out


def inpaint_shiftmap_poisson(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    patch_size: int = 7,
    search_radius: int = 40,
) -> RGBImage:
    validate_rgb(image_rgb)
    validate_mask(mask)
    if not np.any(mask):
        return image_rgb.copy()

    binary = np.where(mask > 0, np.uint8(255), np.uint8(0))
    base = cv2.inpaint(image_rgb, binary, 4.0, cv2.INPAINT_NS)
    img_h, img_w = image_rgb.shape[:2]
    half = max(2, patch_size // 2)
    out = image_rgb.copy()

    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
    for lbl in range(1, num_labels):
        raise_if_cancelled()
        x = int(stats[lbl, cv2.CC_STAT_LEFT])
        y = int(stats[lbl, cv2.CC_STAT_TOP])
        w = int(stats[lbl, cv2.CC_STAT_WIDTH])
        h = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        x0 = max(0, x - search_radius)
        y0 = max(0, y - search_radius)
        x1 = min(img_w, x + w + search_radius)
        y1 = min(img_h, y + h + search_radius)

        roi_img = base[y0:y1, x0:x1]
        roi_mask = binary[y0:y1, x0:x1] > 0
        comp_roi = labels[y0:y1, x0:x1] == lbl
        known_mask = (~roi_mask).astype(np.uint8)
        eroded_known = cv2.erode(
            known_mask,
            np.ones((half * 2 + 1, half * 2 + 1), dtype=np.uint8),
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        ky, kx = np.nonzero(eroded_known > 0)
        if kx.size == 0:
            out[y0:y1, x0:x1][comp_roi] = roi_img[comp_roi]
            continue

        ry, rx = np.nonzero(comp_roi)
        cy = int(np.mean(ry))
        cx = int(np.mean(rx))
        best_dy = int(ky[0]) - cy
        best_dx = int(kx[0]) - cx
        best_dist = float("inf")
        step = max(1, kx.size // 48)
        for idx in range(0, kx.size, step):
            sx = int(kx[idx])
            sy = int(ky[idx])
            dist = float((sx - cx) ** 2 + (sy - cy) ** 2)
            if dist < best_dist:
                best_dist = dist
                best_dy = sy - cy
                best_dx = sx - cx

        shifted = roi_img.copy()
        for py, px in zip(ry.tolist(), rx.tolist(), strict=True):
            sy = max(0, min(roi_img.shape[0] - 1, py + best_dy))
            sx = max(0, min(roi_img.shape[1] - 1, px + best_dx))
            if not roi_mask[sy, sx]:
                shifted[py, px] = roi_img[sy, sx]

        dist_map = cv2.distanceTransform(comp_roi.astype(np.uint8), cv2.DIST_L2, 3)
        alpha = np.clip(dist_map / 3.0, 0.0, 1.0) * comp_roi
        alpha_3 = alpha.astype(np.float32)[:, :, np.newaxis]
        blended = (
            shifted.astype(np.float32) * alpha_3
            + roi_img.astype(np.float32) * (1.0 - alpha_3)
        )
        np.rint(blended, out=blended)
        np.clip(blended, 0.0, 255.0, out=blended)
        out[y0:y1, x0:x1][comp_roi] = blended.astype(np.uint8)[comp_roi]

    return out


def inpaint_frosted_glass(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    blur_sigma: float = 6.0,
) -> RGBImage:
    validate_rgb(image_rgb)
    validate_mask(mask)
    if not np.any(mask):
        return image_rgb.copy()

    binary = np.where(mask > 0, np.uint8(255), np.uint8(0))
    telea = cv2.inpaint(image_rgb, binary, 5.0, cv2.INPAINT_TELEA)
    ksize = max(3, int(round(blur_sigma * 2.0)) | 1)
    blurred = cv2.GaussianBlur(telea, (ksize, ksize), blur_sigma)
    dist = cv2.distanceTransform((binary > 0).astype(np.uint8), cv2.DIST_L2, 3)
    ramp = np.clip(dist / 4.0, 0.0, 1.0)
    cosine_alpha = 0.5 * (1.0 - np.cos(np.pi * ramp))
    support = (binary > 0).astype(np.float32)
    alpha = (cosine_alpha * support)[:, :, np.newaxis].astype(np.float32)

    out = image_rgb.copy()
    blended = (
        blurred.astype(np.float32) * alpha
        + image_rgb.astype(np.float32) * (1.0 - alpha)
    )
    np.rint(blended, out=blended)
    np.clip(blended, 0.0, 255.0, out=blended)
    out[binary > 0] = blended.astype(np.uint8)[binary > 0]
    return out


def run_tier2_math_inpaint(
    image_rgb: RGBImage,
    mask: MaskImage,
    *,
    mode: Tier2Mode = "auto",
    bg_type: str | None = None,
) -> tuple[RGBImage, MaskImage, int]:
    validate_rgb(image_rgb)
    validate_mask(mask)
    if not np.any(mask):
        return image_rgb.copy(), np.zeros_like(mask), 0

    resolved_mode = mode
    if resolved_mode == "auto":
        if bg_type == "Gradient":
            resolved_mode = "harmonic"
        elif bg_type == "Artwork":
            resolved_mode = "shiftmap"
        else:
            resolved_mode = "harmonic"

    if resolved_mode == "frosted":
        cleaned = inpaint_frosted_glass(image_rgb, mask)
    elif resolved_mode == "shiftmap":
        cleaned = inpaint_shiftmap_poisson(image_rgb, mask)
    else:
        cleaned = inpaint_harmonic_gradient(image_rgb, mask)

    num_labels, _ = cv2.connectedComponents((mask > 0).astype(np.uint8), connectivity=8)
    return cleaned, np.zeros_like(mask), max(0, num_labels - 1)
