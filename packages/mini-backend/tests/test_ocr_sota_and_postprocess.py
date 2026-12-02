from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.ocr.factory import OCR_MODELS  # noqa: E402
from models.ocr.postprocess import (  # noqa: E402
    bucket_crops_by_width,
    collect_reading_tail_bbox,
    filter_japanese_furigana,
    should_trigger_confidence_fallback,
    split_long_line_gaussian,
)
from models.ocr.script_router import (  # noqa: E402
    compute_black_white_crop,
    recommend_ocr_model_for_region,
)


def test_width_bucketing_groups_similar_aspects() -> None:
    narrow = np.zeros((48, 48, 3), dtype=np.uint8)
    wide = np.zeros((48, 320, 3), dtype=np.uint8)
    batches = bucket_crops_by_width([wide, narrow, narrow], target_height=48, max_batch_size=4)
    assert len(batches) == 2
    assert batches[0] == [1, 2]
    assert batches[1] == [0]


def test_filter_japanese_furigana_drops_thin_small_sublines() -> None:
    main_line_1 = (100, 10, 130, 210)
    main_line_2 = (60, 10, 90, 210)
    furigana = (134, 40, 144, 140)
    kept = filter_japanese_furigana([main_line_1, main_line_2, furigana], vertical=True)
    assert furigana not in kept
    assert main_line_1 in kept and main_line_2 in kept


def test_split_long_line_gaussian_cuts_at_blank_valley() -> None:
    strip = np.full((32, 360, 3), 255, dtype=np.uint8)
    strip[6:26, 20:150] = 0
    strip[6:26, 210:340] = 0
    parts = split_long_line_gaussian(strip, vertical=False)
    assert len(parts) >= 2
    assert sum(p.shape[1] for p in parts) == 360


def test_collect_reading_tail_bbox_respects_area_cap() -> None:
    extended = collect_reading_tail_bbox((10, 10, 50, 30), (200, 200), vertical=False)
    assert extended[2] > 50
    area_before = 40 * 20
    area_after = (extended[2] - extended[0]) * (extended[3] - extended[1])
    assert area_after <= area_before * 1.5


def test_confidence_fallback_and_script_router() -> None:
    assert should_trigger_confidence_fallback("", 0.9) is True
    assert should_trigger_confidence_fallback("abc", 0.19) is True
    assert should_trigger_confidence_fallback("abc", 0.25) is False

    dark_bg = np.full((30, 80, 3), 15, dtype=np.uint8)
    dark_bg[8:22, 20:60] = 240
    normalized = compute_black_white_crop(dark_bg)
    assert float(np.mean(normalized[0, :])) > 200.0

    rec_giant = recommend_ocr_model_for_region(
        detected_language="en",
        bbox=(0, 0, 600, 100),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key == "ppocr_v6_medium",
    )
    assert rec_giant == "ppocr_v6_medium"

    rec_ja_gpu = recommend_ocr_model_for_region(
        detected_language="ja",
        bbox=(10, 10, 50, 120),
        page_size=(1000, 1000),
        has_gpu=True,
        is_installed_fn=lambda key: key in {"hayai_ocr_v2_7", "baberu_ocr_v1_2"},
    )
    assert rec_ja_gpu == "hayai_ocr_v2_7"


def test_sota_ocr_models_registered_in_factory() -> None:
    for key in (
        "hayai_ocr_v2_7",
        "baberu_ocr_v1_2",
        "ppocr_v6_manga",
        "ppocr_v6_medium",
        "paddleocr_vl_1_6",
        "hunyuan_ocr_1_5_gguf",
        "qwen3_vl_4b",
        "manga_ocr_mobile",
        "manga_ocr_charspot",
    ):
        assert key in OCR_MODELS
