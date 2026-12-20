from __future__ import annotations

import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

from models.detection.base_detector import TextDetection
from models.detection.comic_text_detector.detector import suppress_overlapping_detections
from models.detection.font.detector import FontRTDetrV2Detector
from models.detection.split_detector.detector import SplitDetectorCpu


def _det(bbox: tuple[int, int, int, int], score: float) -> TextDetection:
    return TextDetection(bbox=bbox, score=score)


class NmsTests(unittest.TestCase):
    def test_font_threshold_keeps_stronger_box_and_its_score(self) -> None:
        image = Image.new("RGB", (180, 140), "white")
        outputs = (
            np.empty((0, 4), dtype=int),
            np.array([[10, 10, 110, 110], [50, 10, 150, 110]]),
            np.array([0.6, 0.9]),
            np.array([1, 2]),
        )
        detector = FontRTDetrV2Detector(providers=["CPUExecutionProvider"], nms_threshold=0.35)
        with (
            patch.object(detector, "_ensure_session"),
            patch.object(detector, "_detect_single_image_detailed", return_value=outputs),
        ):
            strict = detector._detect(image)
            detector.nms_threshold = 0.55
            permissive = detector._detect(image)
        self.assertEqual([d.bbox for d in strict], [(50, 10, 150, 110)])
        self.assertAlmostEqual(strict[0].score, 0.9)
        self.assertEqual(len(permissive), 2)

    def test_split_threshold_resolves_overlaps_after_trimming(self) -> None:
        image = Image.new("RGB", (180, 140), "white")
        blocks = [((10, 10, 110, 110), 0.6), ((50, 10, 150, 110), 0.9)]
        with (
            patch.object(SplitDetectorCpu, "_ensure_sessions", return_value=(object(), object())),
            patch.object(SplitDetectorCpu, "_run_block_detector", return_value=blocks),
            patch.object(SplitDetectorCpu, "_run_line_detector", return_value=[]),
        ):
            strict = SplitDetectorCpu(nms_threshold=0.35)._detect(image)
            permissive = SplitDetectorCpu(nms_threshold=0.55)._detect(image)
        self.assertEqual([(d.bbox, d.score) for d in strict], [blocks[1]])
        self.assertCountEqual([(d.bbox, d.score) for d in permissive], blocks)

    def test_indices_map_to_eligible_boxes_not_original_list(self) -> None:
        tiny = _det((0, 0, 3, 3), 0.99)  # dropped by min size, but first in the list
        strong = _det((10, 10, 110, 110), 0.9)
        weak_overlap = _det((15, 15, 115, 115), 0.5)

        kept = suppress_overlapping_detections(
            [tiny, strong, weak_overlap], min_box_size_px=6, nms_threshold=0.4
        )
        self.assertEqual(kept, [strong])

    def test_low_scores_survive_when_not_overlapping(self) -> None:
        # score_threshold=0 inside the NMS: the recall pass keeps low-score boxes.
        a = _det((0, 0, 50, 50), 0.06)
        b = _det((200, 200, 260, 260), 0.07)
        kept = suppress_overlapping_detections([a, b], min_box_size_px=6, nms_threshold=0.4)
        self.assertEqual(set(map(id, kept)), {id(a), id(b)})

    def test_all_too_small_returns_empty(self) -> None:
        self.assertEqual(
            suppress_overlapping_detections(
                [_det((0, 0, 2, 2), 1.0)], min_box_size_px=6, nms_threshold=0.4
            ),
            [],
        )


if __name__ == "__main__":
    unittest.main()
