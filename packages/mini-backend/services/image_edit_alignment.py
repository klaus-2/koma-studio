from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Final

import cv2
import numpy as np
import numpy.typing as npt

type RGBArray = npt.NDArray[np.uint8]
type MaskArray = npt.NDArray[np.uint8]

_NEUTRAL_GRAY: Final[tuple[int, int, int]] = (127, 127, 127)
_ORB_MAX_FEATURES: Final[int] = 5000
_LOWE_RATIO: Final[float] = 0.70
_RANSAC_REPROJ_THRESHOLD_PX: Final[float] = 5.0
_RANSAC_ITERS: Final[int] = 256
_MIN_INLIERS: Final[int] = 8
_MIN_SCALE: Final[float] = 0.85
_MAX_SCALE: Final[float] = 1.18
_MIN_RING_PIXELS: Final[int] = 64
_FLAT_MAX_DEV: Final[int] = 24
_FLAT_MAX_RMS: Final[float] = 5.0
_MAX_LAB_SHIFT: Final[float] = 25.0


@dataclass(frozen=True, slots=True)
class AlignmentResult:
    image_rgb: RGBArray
    applied: bool
    inliers: int
    scale_x: float
    scale_y: float
    tx: float
    ty: float


def pad_with_neutral_gray(
    rgb: RGBArray,
    mask: MaskArray,
    ratio: float = 0.05,
) -> tuple[RGBArray, MaskArray, tuple[int, int, int, int]]:
    h, w = rgb.shape[:2]
    pad_y = max(2, int(round(h * max(0.0, ratio))))
    pad_x = max(2, int(round(w * max(0.0, ratio))))
    padded_rgb = cv2.copyMakeBorder(
        rgb,
        pad_y,
        pad_y,
        pad_x,
        pad_x,
        cv2.BORDER_CONSTANT,
        value=_NEUTRAL_GRAY,
    )
    padded_mask = cv2.copyMakeBorder(
        mask,
        pad_y,
        pad_y,
        pad_x,
        pad_x,
        cv2.BORDER_CONSTANT,
        value=0,
    )
    return (
        np.ascontiguousarray(padded_rgb, dtype=np.uint8),
        np.ascontiguousarray(padded_mask, dtype=np.uint8),
        (pad_y, pad_y, pad_x, pad_x),
    )


def unpad_crop(
    rgb: RGBArray,
    pad: tuple[int, int, int, int],
) -> RGBArray:
    top, bottom, left, right = pad
    h, w = rgb.shape[:2]
    y1 = min(max(0, top), h)
    y2 = max(y1, h - max(0, bottom))
    x1 = min(max(0, left), w)
    x2 = max(x1, w - max(0, right))
    return np.ascontiguousarray(rgb[y1:y2, x1:x2], dtype=np.uint8)


def is_monochrome_page(
    rgb: RGBArray,
    *,
    threshold: int = 8,
    ratio: float = 0.99,
) -> bool:
    if rgb.size == 0:
        return True
    sample = cv2.resize(rgb, (32, 32), interpolation=cv2.INTER_AREA)
    sample_i16 = sample.astype(np.int16)
    chroma = sample_i16.max(axis=2) - sample_i16.min(axis=2)
    return float(np.mean(chroma <= threshold)) >= ratio


def _fit_axis_aligned_affine(
    src_pts: npt.NDArray[np.float64],
    dst_pts: npt.NDArray[np.float64],
) -> tuple[float, float, float, float] | None:
    if src_pts.shape[0] < 2:
        return None
    dx_src = src_pts[:, 0]
    dx_dst = dst_pts[:, 0]
    dy_src = src_pts[:, 1]
    dy_dst = dst_pts[:, 1]

    var_x = float(np.var(dx_src))
    var_y = float(np.var(dy_src))
    if var_x < 1e-3 or var_y < 1e-3:
        return None

    sx = float(np.cov(dx_src, dx_dst, ddof=0)[0, 1] / var_x)
    sy = float(np.cov(dy_src, dy_dst, ddof=0)[0, 1] / var_y)
    if not (_MIN_SCALE <= sx <= _MAX_SCALE and _MIN_SCALE <= sy <= _MAX_SCALE):
        return None
    tx = float(np.mean(dx_dst - sx * dx_src))
    ty = float(np.mean(dy_dst - sy * dy_src))
    return sx, sy, tx, ty


def align_generated_crop(
    orig_rgb: RGBArray,
    edited_rgb: RGBArray,
    mask: MaskArray,
) -> AlignmentResult:
    target_h, target_w = orig_rgb.shape[:2]
    work_edited = edited_rgb
    if work_edited.shape[:2] != (target_h, target_w):
        work_edited = cv2.resize(
            work_edited,
            (target_w, target_h),
            interpolation=cv2.INTER_LANCZOS4,
        )

    outside = np.where(mask == 0, np.uint8(255), np.uint8(0))
    if int(np.count_nonzero(outside)) < 64:
        return AlignmentResult(work_edited, False, 0, 1.0, 1.0, 0.0, 0.0)

    orig_gray = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2GRAY)
    edited_gray = cv2.cvtColor(work_edited, cv2.COLOR_RGB2GRAY)

    orb = cv2.ORB_create(
        nfeatures=_ORB_MAX_FEATURES,
        scoreType=cv2.ORB_HARRIS_SCORE,
    )
    kp_orig, des_orig = orb.detectAndCompute(orig_gray, outside)
    kp_edit, des_edit = orb.detectAndCompute(edited_gray, outside)
    if des_orig is None or des_edit is None or len(kp_orig) < 2 or len(kp_edit) < 2:
        return AlignmentResult(work_edited, False, 0, 1.0, 1.0, 0.0, 0.0)

    matcher = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)
    knn_matches = matcher.knnMatch(des_edit, des_orig, k=2)
    good_src: list[tuple[float, float]] = []
    good_dst: list[tuple[float, float]] = []
    for pair in knn_matches:
        if len(pair) < 2:
            continue
        m, n = pair[0], pair[1]
        if m.distance < _LOWE_RATIO * n.distance:
            good_src.append(kp_edit[m.queryIdx].pt)
            good_dst.append(kp_orig[m.trainIdx].pt)

    if len(good_src) < _MIN_INLIERS:
        return AlignmentResult(work_edited, False, len(good_src), 1.0, 1.0, 0.0, 0.0)

    src_arr = np.asarray(good_src, dtype=np.float64)
    dst_arr = np.asarray(good_dst, dtype=np.float64)
    rng = np.random.default_rng(0)
    num_pts = src_arr.shape[0]
    best_inliers: npt.NDArray[np.bool_] | None = None
    best_count = 0

    for _ in range(_RANSAC_ITERS):
        idx = rng.choice(num_pts, size=2, replace=False)
        model = _fit_axis_aligned_affine(src_arr[idx], dst_arr[idx])
        if model is None:
            continue
        sx, sy, tx, ty = model
        pred_x = sx * src_arr[:, 0] + tx
        pred_y = sy * src_arr[:, 1] + ty
        err = np.hypot(pred_x - dst_arr[:, 0], pred_y - dst_arr[:, 1])
        inliers_mask = err <= _RANSAC_REPROJ_THRESHOLD_PX
        count = int(np.count_nonzero(inliers_mask))
        if count > best_count:
            best_count = count
            best_inliers = inliers_mask

    if best_inliers is None or best_count < _MIN_INLIERS:
        return AlignmentResult(work_edited, False, best_count, 1.0, 1.0, 0.0, 0.0)

    refined = _fit_axis_aligned_affine(src_arr[best_inliers], dst_arr[best_inliers])
    if refined is None:
        return AlignmentResult(work_edited, False, best_count, 1.0, 1.0, 0.0, 0.0)

    sx, sy, tx, ty = refined
    matrix = np.array([[sx, 0.0, tx], [0.0, sy, ty]], dtype=np.float32)
    warped = cv2.warpAffine(
        work_edited,
        matrix,
        (target_w, target_h),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )
    return AlignmentResult(
        image_rgb=np.ascontiguousarray(warped, dtype=np.uint8),
        applied=True,
        inliers=best_count,
        scale_x=sx,
        scale_y=sy,
        tx=tx,
        ty=ty,
    )


def postprocess_generated_crop(
    orig_rgb: RGBArray,
    edited_rgb: RGBArray,
    mask: MaskArray,
    *,
    page_is_monochrome: bool | None = None,
    apply_flat_border_guard: bool = True,
) -> RGBArray:
    work = np.ascontiguousarray(edited_rgb, dtype=np.uint8)
    binary = np.where(mask > 0, np.uint8(1), np.uint8(0))
    kernel = np.ones((7, 7), dtype=np.uint8)
    dilated = cv2.dilate(binary, kernel, iterations=1)
    ring = (dilated > 0) & (binary == 0)
    ring_count = int(np.count_nonzero(ring))

    if ring_count >= _MIN_RING_PIXELS:
        orig_ring = orig_rgb[ring].astype(np.float32)
        if apply_flat_border_guard:
            median_rgb = np.median(orig_ring, axis=0)
            diffs = orig_ring - median_rgb[np.newaxis, :]
            max_dev = float(np.max(np.abs(diffs)))
            rms = float(math.sqrt(float(np.mean(np.square(diffs)))))
            if max_dev <= _FLAT_MAX_DEV and rms <= _FLAT_MAX_RMS:
                out = work.copy()
                solid = np.clip(np.rint(median_rgb), 0, 255).astype(np.uint8)
                out[binary > 0] = solid
                return out

        orig_ring_std = float(np.max(np.std(orig_ring, axis=0)))
        edited_ring = work[ring].astype(np.float32)
        edited_ring_std = float(np.max(np.std(edited_ring, axis=0)))
        if not (edited_ring_std < 1.0 and orig_ring_std > 25.0):
            orig_lab = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
            edit_lab = cv2.cvtColor(work, cv2.COLOR_RGB2LAB).astype(np.float32)
            delta_l = float(np.median(orig_lab[ring, 0]) - np.median(edit_lab[ring, 0]))
            delta_l = max(-_MAX_LAB_SHIFT, min(_MAX_LAB_SHIFT, delta_l))
            if abs(delta_l) >= 0.5:
                edit_lab[:, :, 0] = np.clip(edit_lab[:, :, 0] + delta_l, 0.0, 255.0)
                work = cv2.cvtColor(edit_lab.astype(np.uint8), cv2.COLOR_LAB2RGB)

    mono = is_monochrome_page(orig_rgb) if page_is_monochrome is None else page_is_monochrome
    if mono:
        lab = cv2.cvtColor(work, cv2.COLOR_RGB2LAB)
        lab[:, :, 1] = 128
        lab[:, :, 2] = 128
        work = cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)

    return np.ascontiguousarray(work, dtype=np.uint8)
