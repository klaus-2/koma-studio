from __future__ import annotations

import asyncio
import os
import sys
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from routers.segmentation import router as segmentation_router
from models.segmentation.hi_sam_glyph import (
    PageGlyphMap,
    build_heuristic_glyph_map,
    compute_tiled_glyph_map,
    detect_residual_ink,
    estimate_osb_tilt_angle,
    shrink_mask_to_glyphs,
)
from models.segmentation.sam2_interactive import InteractivePoint, Sam2TextSegmenter
from services.generative_crop_escalation import escalate_complex_clusters


class Phase2GlyphAndSam2Tests(unittest.TestCase):
    def test_tiled_glyph_map_and_four_reuses(self) -> None:
        img = np.full((64, 64, 3), 255, dtype=np.uint8)
        img[24:40, 16:48] = 15

        glyph_map = compute_tiled_glyph_map(
            img,
            lambda tile: build_heuristic_glyph_map(tile).prob_map,
            tile_size=48,
            stride=32,
        )
        self.assertEqual(glyph_map.prob_map.shape, (64, 64))

        region_mask = np.zeros((64, 64), dtype=np.uint8)
        region_mask[16:48, 12:52] = 255
        shrunk = shrink_mask_to_glyphs(region_mask, glyph_map, high_threshold=0.4, low_threshold=0.15, dilate_px=2)
        self.assertGreater(int(np.count_nonzero(shrunk)), 0)
        self.assertLess(int(np.count_nonzero(shrunk)), int(np.count_nonzero(region_mask)))

        residual = detect_residual_ink(img, img, region_mask, glyph_map, prob_threshold=0.35, delta_threshold=18.0)
        self.assertGreater(int(np.count_nonzero(residual)), 0)

        angle = estimate_osb_tilt_angle(glyph_map, (12, 16, 52, 48))
        self.assertGreaterEqual(angle, -45.0)
        self.assertLessEqual(angle, 45.0)

    def test_glyph_only_compositing_preserves_inter_letter_screentone(self) -> None:
        orig = np.full((128, 128, 3), 200, dtype=np.uint8)
        orig[20:100:4, 20:100:4] = 80
        orig[44:72, 44:72] = 10
        base = orig.copy()
        mask = np.zeros((128, 128), dtype=np.uint8)
        mask[36:84, 36:84] = 255

        prob = np.zeros((128, 128), dtype=np.float32)
        prob[46:70, 46:70] = 0.9
        glyph_map = PageGlyphMap(prob_map=prob, width=128, height=128)

        class _FakeEngine:
            async def edit_image_async(self, *, image, mode, regions, additional_instructions=""):
                del mode, regions, additional_instructions
                out = Image.new("RGB", image.size, (250, 250, 250))
                buf = BytesIO()
                out.save(buf, format="PNG")
                return buf.getvalue()

        res = asyncio.run(
            escalate_complex_clusters(
                orig_rgb=orig,
                base_inpainted_rgb=base,
                mask=mask,
                model_key="local_image_edit:flux2_klein_4b",
                complexity_threshold=0.0,
                engine_loader=lambda _k: _FakeEngine(),
                glyph_map=glyph_map,
                glyph_only_composite=True,
            )
        )
        self.assertEqual(res.escalated_clusters, 1)
        self.assertTrue(np.array_equal(res.image_rgb[36, 36], orig[36, 36]))

    def test_sam2_interactive_fallback_and_endpoint(self) -> None:
        seg = Sam2TextSegmenter()
        img = np.full((64, 64, 3), 245, dtype=np.uint8)
        img[20:40, 20:44] = 20
        res = seg.segment_interactive(
            img,
            points=[InteractivePoint(x=32, y=30, label=1)],
            bbox=(18, 18, 46, 42),
            allow_heuristic_fallback=True,
        )
        self.assertGreater(int(np.count_nonzero(res.mask)), 0)
        self.assertGreater(res.score, 0.0)

        pil = Image.fromarray(img)
        buf = BytesIO()
        pil.save(buf, format="PNG")
        buf.seek(0)

        test_app = FastAPI()
        test_app.include_router(segmentation_router)
        with patch("routers.segmentation.get_segmenter", return_value=seg), patch.object(
            seg, "segment_interactive", return_value=res
        ):
            client = TestClient(test_app)
            resp = client.post(
                "/segment/interactive",
                files={"file": ("page.png", buf.getvalue(), "image/png")},
                data={"points": '[{"x": 32, "y": 30, "label": 1}]', "bbox": "[18, 18, 46, 42]"},
            )
        self.assertEqual(resp.status_code, 200)
        payload = resp.json()
        self.assertEqual(payload["model_used"], "sam2_text")
        self.assertTrue(payload["mask_base64"])


if __name__ == "__main__":
    unittest.main()
