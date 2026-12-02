from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.detection.font_style.detector import (  # noqa: E402
    TOTAL_OUTPUT,
    YuzuFontStyleDetector,
    estimate_stroke_width,
    refine_page_font_styles,
)
from models.detection.font_style.types import FontCandidate, FontLabel, FontStylePrediction  # noqa: E402


class _FakeMultiCropBackend:
    def __init__(self) -> None:
        self.calls = 0

    def run(self, tensor: np.ndarray) -> np.ndarray:
        self.calls += 1
        batch = tensor.shape[0]
        out = np.zeros((batch, TOTAL_OUTPUT), dtype=np.float32)
        for idx in range(batch):
            out[idx, 0] = 4.0 + (0.5 if idx == 0 else -0.2)
            out[idx, 1] = 2.0
            out[idx, 6150] = 1.0
            out[idx, 6152 + 3] = 0.25
        return out


def test_five_crop_detector_averages_variants() -> None:
    detector = object.__new__(YuzuFontStyleDetector)
    detector._backend = _FakeMultiCropBackend()
    detector._font_labels = [
        FontLabel(path="GothicFont", language="ja", serif=False),
        FontLabel(path="MinchoFont", language="ja", serif=True),
    ]

    img = Image.new("RGB", (64, 64), (255, 255, 255))
    preds = detector.detect([img], top_k=2, multi_crop=True)
    assert len(preds) == 1
    assert preds[0].font_candidates[0].name == "GothicFont"
    assert detector._backend.calls == 1


def test_empirical_bayes_kanji_mincho_and_stroke_bold() -> None:
    thin = np.full((60, 120, 3), 255, dtype=np.uint8)
    thin[28:30, 10:110] = 0
    thick = np.full((60, 120, 3), 255, dtype=np.uint8)
    thick[22:34, 10:110] = 0

    w_thin = estimate_stroke_width(thin)
    w_thick = estimate_stroke_width(thick)
    assert w_thick >= w_thin * 1.3

    p1 = FontStylePrediction(
        font_candidates=[
            FontCandidate(index=1, name="Mincho", probability=0.501, language="ja", serif=True),
            FontCandidate(index=0, name="Gothic", probability=0.499, language="ja", serif=False),
        ]
    )
    p2 = FontStylePrediction(
        font_candidates=[
            FontCandidate(index=0, name="Gothic", probability=0.90, language="ja", serif=False),
            FontCandidate(index=1, name="Mincho", probability=0.10, language="ja", serif=True),
        ]
    )

    refined = refine_page_font_styles(
        [p1, p2],
        ocr_texts=["漢字漢", "あいう"],
        stroke_widths=[w_thick, w_thin],
    )
    assert len(refined) == 2
    ref_p1, bold1 = refined[0]
    ref_p2, bold2 = refined[1]
    assert ref_p1.font_candidates[0].name == "Gothic"
    assert bold1 is True
    assert bold2 is False
