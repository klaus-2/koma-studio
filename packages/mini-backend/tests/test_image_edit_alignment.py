from __future__ import annotations

import sys
from pathlib import Path

import cv2
import numpy as np

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from services.image_edit_alignment import (  # noqa: E402
    align_generated_crop,
    is_monochrome_page,
    pad_with_neutral_gray,
    postprocess_generated_crop,
    unpad_crop,
)


def _textured_page(height: int = 160, width: int = 160) -> np.ndarray:
    rng = np.random.default_rng(42)
    base = rng.integers(30, 220, size=(height, width, 3), dtype=np.uint8)
    for y in range(12, height - 12, 18):
        cv2.rectangle(base, (10, y), (width - 10, y + 6), (20, 20, 20), -1)
        cv2.circle(base, (y % (width - 20) + 10, y + 3), 4, (240, 240, 240), -1)
    return base


def test_pad_and_unpad_round_trip() -> None:
    rgb = np.zeros((100, 120, 3), dtype=np.uint8)
    rgb[:, :] = (40, 80, 120)
    mask = np.zeros((100, 120), dtype=np.uint8)
    mask[20:40, 30:50] = 255

    padded_rgb, padded_mask, pad = pad_with_neutral_gray(rgb, mask, ratio=0.05)
    assert padded_rgb.shape == (110, 132, 3)
    assert tuple(padded_rgb[0, 0]) == (127, 127, 127)
    assert int(padded_mask[0, 0]) == 0
    restored = unpad_crop(padded_rgb, pad)
    assert restored.shape == rgb.shape
    assert np.array_equal(restored, rgb)


def test_orb_ransac_aligns_synthetic_pixel_drift() -> None:
    orig = _textured_page(180, 180)
    mask = np.zeros((180, 180), dtype=np.uint8)
    mask[65:115, 65:115] = 255

    shift_matrix = np.array([[1.0, 0.0, 4.0], [0.0, 1.0, -3.0]], dtype=np.float32)
    shifted = cv2.warpAffine(orig, shift_matrix, (180, 180), borderMode=cv2.BORDER_REPLICATE)

    res = align_generated_crop(orig, shifted, mask)
    assert res.applied is True
    assert res.inliers >= 8
    assert abs(res.tx - (-4.0)) < 0.5
    assert abs(res.ty - 3.0) < 0.5

    outside = mask == 0
    interior = np.zeros_like(outside)
    interior[10:-10, 10:-10] = outside[10:-10, 10:-10]
    mae = float(np.mean(np.abs(res.image_rgb[interior].astype(np.float32) - orig[interior].astype(np.float32))))
    assert mae < 4.0


def test_orb_fallback_when_insufficient_features() -> None:
    orig = np.full((120, 120, 3), 240, dtype=np.uint8)
    edited = np.full((120, 120, 3), 210, dtype=np.uint8)
    mask = np.zeros((120, 120), dtype=np.uint8)
    mask[40:80, 40:80] = 255

    res = align_generated_crop(orig, edited, mask)
    assert res.applied is False
    assert np.array_equal(res.image_rgb, edited)


def test_flat_border_guard_and_bw_chroma_clamp() -> None:
    orig = np.full((120, 120, 3), 245, dtype=np.uint8)
    edited = np.full((120, 120, 3), 190, dtype=np.uint8)
    edited[40:80, 40:80] = (230, 180, 210)
    mask = np.zeros((120, 120), dtype=np.uint8)
    mask[40:80, 40:80] = 255

    out = postprocess_generated_crop(orig, edited, mask, page_is_monochrome=True)
    assert tuple(out[60, 60]) == (245, 245, 245)

    textured_bw = _textured_page(120, 120)
    textured_bw[:, :, 1] = textured_bw[:, :, 0]
    textured_bw[:, :, 2] = textured_bw[:, :, 0]
    assert is_monochrome_page(textured_bw) is True

    tinted = textured_bw.copy()
    tinted[:, :, 0] = np.clip(tinted[:, :, 0].astype(np.int16) + 25, 0, 255).astype(np.uint8)
    tinted[:, :, 2] = np.clip(tinted[:, :, 2].astype(np.int16) - 20, 0, 255).astype(np.uint8)
    neutralized = postprocess_generated_crop(textured_bw, tinted, mask, page_is_monochrome=True)
    chroma = np.abs(neutralized.astype(np.int16) - neutralized[:, :, :1].astype(np.int16))
    assert int(np.max(chroma)) <= 2
