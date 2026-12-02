from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

import numpy as np

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.image_edit.sdcpp_server import SdCppServerManager
from models.inpainting.base_inpainter import InpaintConfig
from models.inpainting.lama_large_onnx import (
    adaptive_reflect_pad_radius,
    clamp_crop_to_panel,
    joint_reflect_pad,
    unpad_reflect,
)
from models.inpainting.math_inpainters import (
    inpaint_frosted_glass,
    inpaint_harmonic_gradient,
    inpaint_shiftmap_poisson,
    run_tier2_math_inpaint,
)
from models.inpainting.migan import MiGanInpainter
from services.inpainting_execution import build_non_destructive_clean_buffers
from utils.inpaint_heuristics import (
    apply_localized_nlm_denoise,
    apply_three_tier_preparation,
    apply_tier1_solid_fill_rgba,
    weiszfeld_geometric_median,
)


class Phase2CleaningAndSdCppTests(unittest.TestCase):
    def test_weiszfeld_geometric_median_resists_outliers(self) -> None:
        pts = np.array(
            [[250.0, 250.0, 250.0]] * 9 + [[10.0, 10.0, 10.0]],
            dtype=np.float32,
        )
        med = weiszfeld_geometric_median(pts)
        self.assertGreater(float(med[0]), 240.0)

    def test_rgba_solid_fill_and_nlm_denoise(self) -> None:
        rgba = np.zeros((48, 48, 4), dtype=np.uint8)
        rgba[16:32, 16:32] = (10, 10, 10, 255)
        mask = np.zeros((48, 48), dtype=np.uint8)
        mask[16:32, 16:32] = 255
        filled_rgba, rem = apply_tier1_solid_fill_rgba(rgba, mask)
        self.assertEqual(int(np.count_nonzero(rem)), 0)
        self.assertEqual(int(filled_rgba[24, 24, 3]), 0)

        rgb = np.full((48, 48, 3), 240, dtype=np.uint8)
        denoised = apply_localized_nlm_denoise(rgb, mask, feather_px=1)
        self.assertEqual(denoised.shape, rgb.shape)

    def test_tier2_math_inpainters_preserve_unmasked_pixels_bit_for_bit(self) -> None:
        grad = np.tile(np.linspace(60, 220, 64, dtype=np.uint8), (64, 1))
        img = np.dstack((grad, grad, grad))
        img[20:40, 20:44] = (20, 20, 20)
        mask = np.zeros((64, 64), dtype=np.uint8)
        mask[20:40, 20:44] = 255

        for fn in (inpaint_harmonic_gradient, inpaint_shiftmap_poisson, inpaint_frosted_glass):
            out = fn(img, mask)
            self.assertTrue(np.array_equal(out[mask == 0], img[mask == 0]))
            self.assertFalse(np.array_equal(out[mask > 0], img[mask > 0]))

        prep = apply_three_tier_preparation(img, mask, tier2_mode="harmonic", bg_type="Gradient")
        self.assertFalse(prep.needs_model_inpaint)

        cleaned, rem, count = run_tier2_math_inpaint(img, mask, mode="auto", bg_type="Gradient")
        self.assertEqual(count, 1)
        self.assertEqual(int(np.count_nonzero(rem)), 0)
        self.assertTrue(np.array_equal(cleaned[mask == 0], img[mask == 0]))

    def test_reflect_pad_panel_clamp_and_256px_buffer(self) -> None:
        self.assertEqual(adaptive_reflect_pad_radius(0.0), 7)
        self.assertEqual(adaptive_reflect_pad_radius(100.0), 20)

        img = np.arange(32 * 32 * 3, dtype=np.uint8).reshape(32, 32, 3) % 255
        mask = np.zeros((32, 32), dtype=np.uint8)
        p_img, p_mask = joint_reflect_pad(img, mask, 8)
        self.assertEqual(p_img.shape, (48, 48, 3))
        self.assertEqual(p_mask.shape, (48, 48))
        self.assertTrue(np.array_equal(unpad_reflect(p_img, 8), img))

        clamped = clamp_crop_to_panel((50, 50, 350, 350), [(0, 0, 200, 400)], (500, 500))
        self.assertEqual(clamped, (50, 50, 200, 350))

        patches = build_non_destructive_clean_buffers(
            np.full((600, 600, 3), 255, dtype=np.uint8),
            [("r1", (200, 200, 250, 250))],
            buffer_px=256,
        )
        self.assertEqual(len(patches), 1)
        self.assertEqual(patches[0].buffer_bbox, (0, 0, 506, 506))
        self.assertTrue(patches[0].png_base64)

    def test_migan_inpainter_inverts_mask_for_onnx(self) -> None:
        seen_masks: list[np.ndarray] = []

        class _FakeInput:
            def __init__(self, name: str, shape: list[int]) -> None:
                self.name = name
                self.shape = shape

        class _FakeSession:
            def get_inputs(self):
                return [_FakeInput("image", [1, 3, 64, 64]), _FakeInput("mask", [1, 1, 64, 64])]

            def run(self, _outputs, feed):
                seen_masks.append(feed["mask"].copy())
                return [feed["image"]]

        inpainter = MiGanInpainter("migan_pipeline_v2.onnx", ("CPUExecutionProvider",))
        inpainter._session = _FakeSession()
        img = np.full((64, 64, 3), 120, dtype=np.uint8)
        mask = np.zeros((64, 64), dtype=np.uint8)
        mask[16:32, 16:32] = 255
        out = inpainter.forward(img, mask, InpaintConfig())
        self.assertEqual(out.shape, (64, 64, 3))
        self.assertEqual(int(seen_masks[0][0, 0, 20, 20]), 0)
        self.assertEqual(int(seen_masks[0][0, 0, 0, 0]), 255)

    def test_lama_large_onnx_pads_non_mod8_to_8x_and_crops_back(self) -> None:
        from unittest.mock import patch  # noqa: PLC0415
        from models.inpainting.lama_large_onnx import LaMaLargeOnnxInpainter  # noqa: PLC0415

        seen_shapes: list[tuple[int, int]] = []

        def fake_super_forward(_self, padded_img, _padded_mask, _config):
            seen_shapes.append(padded_img.shape[:2])
            return padded_img.copy()

        inpainter = LaMaLargeOnnxInpainter("lama_large.onnx", ("CPUExecutionProvider",))
        img = np.full((113, 137, 3), 180, dtype=np.uint8)
        mask = np.zeros((113, 137), dtype=np.uint8)
        mask[30:60, 40:80] = 255
        with patch("models.inpainting.lama.inpainter.LaMaInpainter.forward", fake_super_forward):
            out = inpainter.forward(img, mask, InpaintConfig())
        self.assertEqual(len(seen_shapes), 1)
        self.assertEqual(seen_shapes[0][0] % 8, 0)
        self.assertEqual(seen_shapes[0][1] % 8, 0)
        self.assertEqual(out.shape, (113, 137, 3))

    def test_sdcpp_manager_stops_cleanly(self) -> None:
        mgr = SdCppServerManager()
        self.assertFalse(mgr.is_running)
        mgr.stop()
        self.assertFalse(mgr.is_running)


if __name__ == "__main__":
    unittest.main()
