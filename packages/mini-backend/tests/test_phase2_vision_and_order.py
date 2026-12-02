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

from models.detection import factory as detection_factory
from models.detection.koharu_rfdetr.detector import decode_koharu_layout_outputs
from models.detection.reading_order import (
    filter_margin_page_numbers,
    order_panels_magi,
    panel_first_reading_order,
)
from models.detection.split_detector.detector import half_width_trim_boxes
from models.detection.style_classifier import decode_8head_outputs
from models.detection.ysgyolo_obb.detector import decode_obb_predictions
from utils.mask import (
    JUNCTION_ADJACENCY_MARGIN,
    JUNCTION_MIN_SHRINK,
    apply_anti_mismerge_junction_guard,
)


class Phase2VisionAndOrderTests(unittest.TestCase):
    def test_koharu_layout_decodes_four_classes_and_maps_sfx(self) -> None:
        dets = np.array(
            [
                [0.75, 0.25, 0.2, 0.1],
                [0.25, 0.25, 0.2, 0.1],
                [0.75, 0.25, 0.3, 0.3],
                [0.25, 0.25, 0.3, 0.3],
                [0.75, 0.5, 0.45, 0.9],
                [0.25, 0.5, 0.45, 0.9],
            ],
            dtype=np.float32,
        )
        labels = np.full((6, 5), -10.0, dtype=np.float32)
        labels[0, 0] = 5.0
        labels[1, 1] = 5.0
        labels[2, 2] = 5.0
        labels[3, 2] = 5.0
        labels[4, 3] = 5.0
        labels[5, 3] = 5.0
        masks = np.ones((6, 32, 32), dtype=np.float32)

        out = decode_koharu_layout_outputs(dets, labels, masks, img_w=400, img_h=400)
        self.assertEqual(len(out.panel_bboxes), 2)
        self.assertEqual(len(out.bubble_bboxes), 2)
        self.assertEqual(len(out.text_detections), 2)
        self.assertEqual(out.text_detections[0].label, "text")
        self.assertEqual(out.text_detections[1].label, "sfx")
        self.assertEqual(out.text_detections[1].structural_type, "sfx")

    def test_half_width_trim_boxes_shrinks_block_halfway_to_lines(self) -> None:
        blocks = [(0, 0, 100, 100)]
        lines = [(20, 20, 60, 60)]
        trimmed = half_width_trim_boxes(blocks, lines)
        self.assertEqual(trimmed, [(10, 10, 80, 80)])

    def test_ysgyolo_obb_decodes_rotated_boxes(self) -> None:
        raw = np.zeros((1, 6, 2), dtype=np.float32)
        raw[0, :, 0] = [512.0, 512.0, 100.0, 40.0, 0.9, 0.0]
        raw[0, :, 1] = [100.0, 100.0, 40.0, 20.0, 0.1, 0.0]
        dets = decode_obb_predictions(raw, img_w=1024, img_h=1024, conf_threshold=0.5)
        self.assertEqual(len(dets), 1)
        self.assertEqual(dets[0].bbox, (462, 492, 562, 532))

    def test_decode_8head_outputs_parses_flags_bg_and_colors(self) -> None:
        outputs = [
            np.array([[3.0, -3.0, 3.0, -3.0, -3.0]], dtype=np.float32),
            np.array([[0.1, 5.0, 0.2]], dtype=np.float32),
            np.array([[1.0, 0.0, 0.0]], dtype=np.float32),
            np.array([[0.0, 1.0, 0.0]], dtype=np.float32),
            np.array([[1.0, 1.0, 1.0]], dtype=np.float32),
            np.array([[0.0, 0.0, 1.0]], dtype=np.float32),
            np.array([[1.0, 1.0, 0.0]], dtype=np.float32),
            np.array([[1.0, 0.0]], dtype=np.float32),
        ]
        preds = decode_8head_outputs(outputs)
        self.assertEqual(len(preds), 1)
        p = preds[0]
        self.assertTrue(p.is_bold)
        self.assertFalse(p.is_italic)
        self.assertTrue(p.has_stroke)
        self.assertEqual(p.bg_type, "Gradient")
        self.assertEqual(p.text_color, (255, 0, 0))
        self.assertAlmostEqual(p.gradient_angle_deg, 90.0, places=1)

    def test_order_panels_magi_handles_bled_panels_with_erosion(self) -> None:
        panels = [
            (0, 0, 204, 204),
            (196, 0, 400, 204),
            (0, 196, 400, 400),
        ]
        order = order_panels_magi(panels, direction="rtl", erosion_step=0.05)
        self.assertEqual(order, [1, 0, 2])

    def test_panel_first_reading_order_and_margin_filter(self) -> None:
        panels = [(0, 0, 200, 300), (210, 0, 410, 300)]
        boxes = [(20, 20, 80, 60), (230, 20, 290, 60), (190, 286, 215, 298)]
        keep = filter_margin_page_numbers(
            boxes,
            texts=["Hello", "World", "- 20 -"],
            image_size=(410, 300),
        )
        self.assertEqual(keep, [0, 1])
        order = panel_first_reading_order([boxes[i] for i in keep], panels, direction="rtl")
        self.assertEqual(order, [1, 0])

    def test_anti_mismerge_junction_guard_shrinks_inter_bubble_bridge(self) -> None:
        self.assertEqual(JUNCTION_ADJACENCY_MARGIN, 10)
        self.assertEqual(JUNCTION_MIN_SHRINK, 1.0)
        b1 = np.zeros((64, 64), dtype=np.uint8)
        b1[10:50, 8:28] = 255
        b2 = np.zeros((64, 64), dtype=np.uint8)
        b2[10:50, 32:54] = 255
        raw = np.zeros((64, 64), dtype=np.uint8)
        raw[20:30, 20:42] = 255
        dilated = np.zeros((64, 64), dtype=np.uint8)
        dilated[15:35, 15:47] = 255

        guarded = apply_anti_mismerge_junction_guard(dilated, raw, [b1, b2])
        self.assertLessEqual(int(np.count_nonzero(guarded)), int(np.count_nonzero(dilated)))
        self.assertTrue(np.all(guarded[raw > 0] == 255))

    def test_detector_caches_use_non_exempt_lru(self) -> None:
        self.assertFalse(detection_factory._CACHE._exempt_mru)
        self.assertFalse(detection_factory._BUBBLE_SEG_CACHE._exempt_mru)


if __name__ == "__main__":
    unittest.main()
