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

    rec_ja_low_vram = recommend_ocr_model_for_region(
        detected_language="ja",
        bbox=(10, 10, 50, 120),
        page_size=(1000, 1000),
        has_gpu=True,
        low_vram=True,
        is_installed_fn=lambda key: key in {"hayai_ocr_v2_7", "baberu_ocr_v1_2"},
    )
    assert rec_ja_low_vram == "baberu_ocr_v1_2"

    rec_ja_manga_over_meiki = recommend_ocr_model_for_region(
        detected_language="ja",
        bbox=(10, 10, 50, 120),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key in {"manga_ocr", "ppocr_v6_manga", "manga_ocr_mobile", "meiki_ocr"},
    )
    assert rec_ja_manga_over_meiki == "manga_ocr"

    rec_ja_mobile_over_meiki = recommend_ocr_model_for_region(
        detected_language="ja",
        bbox=(10, 10, 50, 120),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key in {"manga_ocr_mobile", "meiki_ocr"},
    )
    assert rec_ja_mobile_over_meiki == "manga_ocr_mobile"

    rec_en_winner = recommend_ocr_model_for_region(
        detected_language="en",
        bbox=(10, 10, 120, 60),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key in {"baberu_ocr_v1_2", "paddleocr_en_v5"},
    )
    assert rec_en_winner == "baberu_ocr_v1_2"

    rec_en_fallback = recommend_ocr_model_for_region(
        detected_language="en",
        bbox=(10, 10, 120, 60),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key == "paddleocr_en_v5",
    )
    assert rec_en_fallback == "paddleocr_en_v5"

    rec_en_giant = recommend_ocr_model_for_region(
        detected_language="en",
        bbox=(0, 0, 600, 100),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key in {"ppocr_v6_medium", "baberu_ocr_v1_2"},
    )
    assert rec_en_giant == "ppocr_v6_medium"

    rec_zhtw_primary = recommend_ocr_model_for_region(
        detected_language="zh-tw",
        bbox=(10, 10, 120, 60),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key in {"ppocr_v6_medium", "paddleocr_ch_v5"},
    )
    assert rec_zhtw_primary == "ppocr_v6_medium"

    rec_zhtw_fallback = recommend_ocr_model_for_region(
        detected_language="zh-tw",
        bbox=(10, 10, 120, 60),
        page_size=(1000, 1000),
        has_gpu=False,
        is_installed_fn=lambda key: key == "paddleocr_ch_v5",
    )
    assert rec_zhtw_fallback == "paddleocr_ch_v5"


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
        "osd_script_router",
    ):
        assert key in OCR_MODELS


def test_hayai_ocr_prefers_model_ocr_and_kwarg_build_result(tmp_path: Path) -> None:
    from PIL import Image  # noqa: PLC0415
    from models.ocr.base_ocr import OCRInputRegion  # noqa: PLC0415
    from models.ocr.hayai.engine import HayaiOcrEngine  # noqa: PLC0415

    class _FakeTorch:
        class _Ctx:
            def __enter__(self) -> None:
                return None

            def __exit__(self, *_args: object) -> None:
                return None

        @staticmethod
        def inference_mode() -> _Ctx:
            return _FakeTorch._Ctx()

    class _FakeModel:
        def ocr(self, images, _processor, **_kwargs) -> list[str]:
            return ["テスト" for _ in images]

    engine = HayaiOcrEngine(model_dir=tmp_path, use_gpu=False)
    engine._runtime._value = (_FakeModel(), object(), _FakeTorch(), "cpu", "float32", False, 8)  # type: ignore[attr-defined]
    img = Image.new("RGB", (64, 64), (255, 255, 255))
    results = engine._recognize(img, [OCRInputRegion(id="r1", bbox=(0, 0, 32, 32))])
    assert len(results) == 1
    assert results[0].text == "テスト"
    assert results[0].model_key == "hayai_ocr_v2_7"


def test_manga_ocr_mobile_static_kv_cache_and_position_ids(tmp_path: Path) -> None:
    from PIL import Image  # noqa: PLC0415
    from models.ocr.base_ocr import OCRInputRegion  # noqa: PLC0415
    from models.ocr.manga_ocr_mobile.engine import MangaOcrMobileEngine  # noqa: PLC0415

    seen_positions: list[int] = []

    class _FakeInp:
        def __init__(self, name: str, shape: list[int]) -> None:
            self.name = name
            self.shape = shape

    class _FakeEnc:
        def get_inputs(self):
            return [_FakeInp("img", [1, 3, 224, 224])]

        def run(self, _out, _feed):
            return [np.zeros((1, 196, 256), dtype=np.float32)]

    class _FakeDecInit:
        def get_inputs(self):
            return [_FakeInp("encoder_hidden_states", [1, 196, 256]), _FakeInp("input_ids", [1, 1])]

        def run(self, _out, _feed):
            logits = np.full((1, 6), -10.0, dtype=np.float32)
            logits[0, 4] = 10.0
            return [
                logits,
                np.zeros((1, 1, 1, 1, 4), dtype=np.float32),
                np.zeros((1, 1, 1, 1, 4), dtype=np.float32),
                np.zeros((1, 1, 1, 196, 4), dtype=np.float32),
                np.zeros((1, 1, 1, 196, 4), dtype=np.float32),
            ]

    class _FakeDecStep:
        def get_inputs(self):
            return [
                _FakeInp("encoder_hidden_states", [1, 196, 256]),
                _FakeInp("input_ids", [1, 1]),
                _FakeInp("position_ids", [1, 1]),
                _FakeInp("self_k_cache", [1, 1, 1, 16, 4]),
                _FakeInp("self_v_cache", [1, 1, 1, 16, 4]),
                _FakeInp("cross_k_cache", [1, 1, 1, 196, 4]),
                _FakeInp("cross_v_cache", [1, 1, 1, 196, 4]),
            ]

        def run(self, _out, feed):
            seen_positions.append(int(feed["position_ids"][0, 0]))
            logits = np.full((1, 6), -10.0, dtype=np.float32)
            logits[0, 5 if len(seen_positions) == 1 else 3] = 10.0
            return [
                logits,
                np.zeros((1, 1, 1, 1, 4), dtype=np.float32),
                np.zeros((1, 1, 1, 1, 4), dtype=np.float32),
            ]

    vocab = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "あ", "い"]
    engine = MangaOcrMobileEngine(providers=["CPUExecutionProvider"], model_dir=tmp_path)
    engine._runtime._value = (_FakeEnc(), _FakeDecInit(), _FakeDecStep(), vocab)  # type: ignore[attr-defined]
    img = Image.new("RGB", (64, 64), (255, 255, 255))
    results = engine._recognize(img, [OCRInputRegion(id="r1", bbox=(0, 0, 32, 32))])
    assert results[0].text == "あい"
    assert seen_positions == [2, 3]


def test_charspot_decodes_four_outputs_and_characters_vocab(tmp_path: Path) -> None:
    import json  # noqa: PLC0415
    from PIL import Image  # noqa: PLC0415
    from models.ocr.base_ocr import OCRInputRegion  # noqa: PLC0415
    from models.ocr.charspot.engine import CharspotOcrEngine  # noqa: PLC0415

    class _FakeInp:
        name = "img"

    class _FakeSess:
        def get_inputs(self):
            return [_FakeInp()]

        def run(self, _out, _feed):
            boxes = np.zeros((2, 4), dtype=np.float32)
            scores = np.array([0.8, 0.9], dtype=np.float32)
            ids = np.array([1, 0], dtype=np.int64)
            order = np.array([1, 0], dtype=np.int64)
            return [boxes, scores, ids, order]

    cfg = {"input": {"cell": 16, "budget_cells": 256}}
    vocab = ["あ", "い"]
    engine = CharspotOcrEngine(providers=["CPUExecutionProvider"], model_dir=tmp_path)
    engine._runtime._value = (_FakeSess(), vocab, cfg)  # type: ignore[attr-defined]
    img = Image.new("RGB", (64, 64), (255, 255, 255))
    results = engine._recognize(img, [OCRInputRegion(id="r1", bbox=(0, 0, 40, 40))])
    assert results[0].text == "あい"
    assert abs(results[0].score - 0.85) < 1e-5


def test_osd_router_masks_non_script_classes_over_timesteps(tmp_path: Path) -> None:
    from models.ocr.script_router import OsdScriptRouter, ScriptDetection  # noqa: PLC0415

    labels = ["NULL", "Joined", "Broken", "Japanese", "Latin", "Common", "Common-dn"]

    class _FakeInp:
        name = "image"
        shape = [1, 1, 48, "width"]

    class _FakeSess:
        def __init__(self, out: np.ndarray) -> None:
            self._out = out

        def get_inputs(self):
            return [_FakeInp()]

        def run(self, _out, _feed):
            return [self._out]

    router = OsdScriptRouter(tmp_path, providers=["CPUExecutionProvider"])
    router._labels = labels
    crop = np.full((48, 96, 3), 255, dtype=np.uint8)

    # 1. Non-script classes dominating 5/6 timesteps never beat a winning script frame.
    mixed = np.zeros((6, len(labels)), dtype=np.float32)
    for row, non_script_idx in enumerate((0, 1, 2, 5, 6)):
        mixed[row, non_script_idx] = 0.9
        mixed[row, 4] = 0.4  # residual Latin on non-script frames
    mixed[5, 3] = 0.9  # single Japanese winning frame
    router._session = _FakeSess(mixed)  # type: ignore[assignment]
    assert router.detect_script_info(crop) == ScriptDetection(
        script="japanese",
        unambiguous_language="ja",
        raw_label="Japanese",
        confidence=1.0,
    )
    assert router.detect_script(crop) == "ja"

    # 2. All-blank/control CTC timesteps ignore residual script logits (F1 contract).
    only_blanks = np.zeros((5, len(labels)), dtype=np.float32)
    only_blanks[:, 2] = 0.9  # Broken (CTC blank)
    only_blanks[:, 5] = 0.5  # Common
    only_blanks[:, 3] = 0.3  # residual Japanese logit
    router._session = _FakeSess(only_blanks)  # type: ignore[assignment]
    assert router.detect_script_info(crop) == ScriptDetection(
        script="unknown",
        unambiguous_language=None,
        raw_label="",
        confidence=0.0,
    )
    assert router.detect_script(crop) == "en"

    # 3. Consecutive CTC repeats collapse before blank/non-script removal.
    collapsed = np.zeros((6, len(labels)), dtype=np.float32)
    for row, idx in enumerate((4, 4, 4, 3, 2, 3)):
        collapsed[row, idx] = 0.9
    router._session = _FakeSess(collapsed)  # type: ignore[assignment]
    assert router.detect_script_info(crop) == ScriptDetection(
        script="japanese",
        unambiguous_language="ja",
        raw_label="Japanese",
        confidence=round(2 / 3, 4),
    )
    assert router.detect_script(crop) == "ja"
