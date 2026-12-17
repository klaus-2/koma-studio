from __future__ import annotations

import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.config import clamp_llm_request_settings
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.factory import is_ocr_model_ready
from models.ocr.hibi_global import (
    HIBI_GLOBAL_MODEL_ID,
    HibiGlobalOcrEngine,
    identify_text_language,
)
from models.ocr.postprocess import (
    is_better_cross_engine_result,
    text_matches_expected_script,
)
from models.ocr.script_router import (
    OSD_ROUTER_MODEL_ID,
    OsdScriptRouter,
    ScriptDetection,
)
from models.translation.base_translator import (
    BaseTranslator,
    TranslationRequest,
    TranslationTextResult,
)
from pipelines.batch.records import OCRSeed, TranslationSeed
from pipelines.cache_manager import CacheManager
from pipelines.ocr_stage import CachedOcrRequest, run_cached_ocr
from pipelines.translation_stage import (
    CachedTranslationRequest,
    resolve_region_source_language,
    run_cached_translation,
)


class _StubLeafOcr(BaseOCR):
    def __init__(
        self,
        key: str,
        answers: dict[str, tuple[str, float]],
        calls: list[tuple[str, str, tuple[str, ...]]],
    ) -> None:
        self.key = key  # type: ignore[misc]
        self._answers = answers
        self._calls = calls

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "en",
    ) -> list[OCRTextResult]:
        _ = image
        self._calls.append((self.key, language, tuple(r.id for r in regions)))
        out: list[OCRTextResult] = []
        for region in regions:
            text, score = self._answers.get(region.id, ("", 0.0))
            out.append(
                OCRTextResult.from_region(
                    region, text=text, score=score, model_key=self.key
                )
            )
        return out


class _StubTranslator(BaseTranslator):
    def __init__(self, key: str) -> None:
        self.key = key  # type: ignore[misc]
        self.calls: list[tuple[str, str, tuple[str, ...]]] = []

    async def _translate(
        self, request: TranslationRequest
    ) -> list[TranslationTextResult]:
        self.calls.append(
            (
                request.source_language,
                request.target_language,
                tuple(r.id for r in request.regions),
            )
        )
        return [
            TranslationTextResult(
                id=r.id,
                source_text=r.text,
                translated_text=f"[{request.source_language}->{request.target_language}] {r.text}",
                source=r.source,
                detector_model_key=r.detector_model_key,
                ocr_model_key=r.ocr_model_key,
                translator_model_key=self.key,
            )
            for r in request.regions
        ]


class TextLanguageIdAndScriptTests(unittest.TestCase):
    def test_identifies_five_languages_independently(self) -> None:
        samples = {
            "pt-br": "Não acredito que você ainda está aqui agora!",
            "es": "¿Qué estás haciendo aquí todavía? ¡Pero mañana vamos!",
            "id": "Aku tidak bisa pergi sekarang karena masih banyak kerjaan.",
            "ja": "それは本当に大丈夫なんですか？",
            "ko": "지금 바로 출발해야 할 것 같아요.",
        }
        for expected, text in samples.items():
            res = identify_text_language(text)
            self.assertEqual(res.language, expected, f"failed on {text!r}: {res}")
            self.assertFalse(res.ambiguous)

    def test_hostile_numeric_short_and_mixed_cjk_latin_never_force_false_language(
        self,
    ) -> None:
        for hostile in (
            "12345",
            "42%",
            "...",
            "OK",
            "NO",
            "HI!",
            "BOOM",
            "Hello 世界 world",
            "Tokyo 東京 2026",
            "A",
        ):
            res = identify_text_language(hostile)
            self.assertIsNone(res.language, f"forced language on {hostile!r}: {res}")
            self.assertTrue(res.ambiguous)

    def test_osd_detect_script_info_separates_script_from_language(self) -> None:
        labels = ["NULL", "Latin", "Cyrillic", "Japanese", "Hangul", "Common"]

        class _FakeInp:
            name = "image"
            shape = [1, 1, 48, "width"]

        class _FakeSess:
            def __init__(self, winning_idx: int) -> None:
                self._winning_idx = winning_idx

            def get_inputs(self) -> list[_FakeInp]:
                return [_FakeInp()]

            def run(self, _out: object, _feed: object) -> list[np.ndarray]:
                arr = np.zeros((3, len(labels)), dtype=np.float32)
                arr[:, self._winning_idx] = 4.0
                return [arr]

        crop = np.full((32, 64, 3), 255, dtype=np.uint8)

        router = OsdScriptRouter(Path("."), providers=["CPUExecutionProvider"])
        router._labels = labels

        router._session = _FakeSess(1)  # type: ignore[assignment]
        latin_info = router.detect_script_info(crop)
        self.assertEqual(latin_info.script, "latin")
        self.assertIsNone(latin_info.unambiguous_language)
        # Legacy detect_script contract stays unchanged
        self.assertEqual(router.detect_script(crop), "en")

        router._session = _FakeSess(2)  # type: ignore[assignment]
        cyr_info = router.detect_script_info(crop)
        self.assertEqual(cyr_info.script, "cyrillic")
        self.assertIsNone(cyr_info.unambiguous_language)
        self.assertEqual(router.detect_script(crop), "ru")

        router._session = _FakeSess(3)  # type: ignore[assignment]
        ja_info = router.detect_script_info(crop)
        self.assertEqual(ja_info.script, "japanese")
        self.assertEqual(ja_info.unambiguous_language, "ja")

    def test_cross_engine_comparison_does_not_compare_incompatible_raw_scores(self) -> None:
        # Provider A (e.g. WinRT) returned clean Japanese with score 0.0;
        # Provider B returned garbage Latin with score 0.99.
        self.assertFalse(
            is_better_cross_engine_result(
                "garbled ascii",
                0.99,
                current_text="こんにちは",
                current_score=0.0,
                expected_script="japanese",
                same_engine=False,
            )
        )
        # Conversely, clean script-compatible text with score 0.0 beats incompatible text with 0.99.
        self.assertTrue(
            is_better_cross_engine_result(
                "こんにちは",
                0.0,
                current_text="garbled ascii",
                current_score=0.99,
                expected_script="japanese",
                same_engine=False,
            )
        )
        self.assertTrue(text_matches_expected_script("12345", expected_language="ja"))


class HibiGlobalRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def test_multilingual_page_preserves_ids_order_and_per_region_languages(
        self,
    ) -> None:
        image = Image.new("RGB", (600, 600), (255, 255, 255))
        regions = [
            OCRInputRegion("r-pt", (10, 10, 200, 80)),
            OCRInputRegion("r-es", (10, 100, 200, 170)),
            OCRInputRegion("r-id", (10, 190, 200, 260)),
            OCRInputRegion("r-ja", (250, 10, 450, 80)),
            OCRInputRegion("r-ko", (250, 100, 450, 170)),
            OCRInputRegion("r-num", (250, 190, 450, 260)),
        ]
        script_by_y = {
            10: ScriptDetection("latin", None),
            100: ScriptDetection("latin", None),
            190: ScriptDetection("latin", None),
        }
        # Differentiate left (x=10) vs right (x=250) by painting a marker pixel
        pixels = image.load()
        assert pixels is not None
        pixels[10, 10] = (1, 0, 0)
        pixels[10, 100] = (2, 0, 0)
        pixels[10, 190] = (3, 0, 0)
        pixels[250, 10] = (4, 0, 0)
        pixels[250, 100] = (5, 0, 0)
        pixels[250, 190] = (6, 0, 0)

        def detect_script(crop: np.ndarray) -> ScriptDetection:
            marker = int(crop[0, 0, 0])
            if marker in (1, 2, 3, 6):
                return script_by_y.get(10, ScriptDetection("latin", None))
            if marker == 4:
                return ScriptDetection("japanese", "ja")
            if marker == 5:
                return ScriptDetection("hangul", "ko")
            return ScriptDetection("unknown", None)

        calls: list[tuple[str, str, tuple[str, ...]]] = []
        latin_engine = _StubLeafOcr(
            "paddleocr_latin_v5",
            {
                "r-pt": ("Não acredito que você está aqui!", 0.91),
                "r-es": ("¿Qué estás haciendo todavía aquí?", 0.90),
                "r-id": ("Aku tidak bisa datang hari ini.", 0.89),
                "r-num": ("2026", 0.95),
            },
            calls,
        )
        ja_engine = _StubLeafOcr("meiki_ocr", {"r-ja": ("それは本当ですか？", 0.94)}, calls)
        ko_engine = _StubLeafOcr("pororo", {"r-ko": ("지금 바로 출발해요.", 0.93)}, calls)
        engines = {
            "paddleocr_latin_v5": latin_engine,
            "meiki_ocr": ja_engine,
            "pororo": ko_engine,
        }

        def resolve(lang: str, has_gpu: bool, model_key: str | None) -> tuple[str, BaseOCR]:
            _ = lang, has_gpu
            assert model_key is not None
            return model_key, engines[model_key]

        router = HibiGlobalOcrEngine(
            use_gpu=False,
            resolve_engine=resolve,
            detect_script_fn=detect_script,
            is_installed_fn=lambda key: key in engines,
            low_vram=True,
        )

        results = await router.recognize(image, regions, language="auto")
        self.assertEqual([r.id for r in results], [r.id for r in regions])
        by_id = {r.id: r for r in results}
        self.assertEqual(by_id["r-pt"].text, "Não acredito que você está aqui!")
        self.assertEqual(by_id["r-es"].text, "¿Qué estás haciendo todavía aquí?")
        self.assertEqual(by_id["r-id"].text, "Aku tidak bisa datang hari ini.")
        self.assertEqual(by_id["r-ja"].text, "それは本当ですか？")
        self.assertEqual(by_id["r-ko"].text, "지금 바로 출발해요.")
        self.assertEqual(by_id["r-num"].text, "2026")
        self.assertEqual(by_id["r-ja"].model_key, "meiki_ocr")
        self.assertEqual(by_id["r-ko"].model_key, "pororo")
        self.assertEqual(by_id["r-pt"].model_key, "paddleocr_latin_v5")

        detected = router.consume_detected_languages()
        self.assertEqual(detected["r-pt"], "pt-br")
        self.assertEqual(detected["r-es"], "es")
        self.assertEqual(detected["r-id"], "id")
        self.assertEqual(detected["r-ja"], "ja")
        self.assertEqual(detected["r-ko"], "ko")
        # Numeric line MUST remain indeterminate (not forced to en or majority lang)
        self.assertNotIn("r-num", detected)

    async def test_absent_osd_and_single_swap_limit_and_no_router_recursion(self) -> None:
        image = Image.new("RGB", (300, 200), (255, 255, 255))
        regions = [
            OCRInputRegion("r-empty", (10, 10, 120, 60)),
            OCRInputRegion("r-ok", (140, 10, 280, 60)),
        ]
        calls: list[tuple[str, str, tuple[str, ...]]] = []
        # Pass 1 engine fails on r-empty, succeeds on r-ok
        e1 = _StubLeafOcr(
            "paddleocr_latin_v5",
            {"r-empty": ("", 0.0), "r-ok": ("OK", 0.90)},
            calls,
        )
        # First alternative returns weak text too — engine must NOT keep swapping!
        e2 = _StubLeafOcr(
            "paddleocr_en_v5",
            {"r-empty": ("Recovered line", 0.72)},
            calls,
        )
        e3 = _StubLeafOcr("easyocr", {"r-empty": ("Should not be called", 0.99)}, calls)
        engines = {
            "paddleocr_latin_v5": e1,
            "paddleocr_en_v5": e2,
            "easyocr": e3,
        }

        def resolve(lang: str, has_gpu: bool, model_key: str | None) -> tuple[str, BaseOCR]:
            _ = lang, has_gpu
            assert model_key is not None
            return model_key, engines[model_key]

        # Simulate OSD unavailable
        with patch("models.ocr.hibi_global.osd_router_runtime_ready", return_value=False):
            router = HibiGlobalOcrEngine(
                use_gpu=False,
                resolve_engine=resolve,
                detect_script_fn=None,
                is_installed_fn=lambda key: key in engines or key in {OSD_ROUTER_MODEL_ID, HIBI_GLOBAL_MODEL_ID},
                low_vram=True,
            )
            results = await router.recognize(image, regions, language="auto")

        self.assertEqual([r.id for r in results], ["r-empty", "r-ok"])
        self.assertEqual(results[0].text, "Recovered line")
        self.assertEqual(results[0].model_key, "paddleocr_en_v5")
        self.assertEqual(results[1].text, "OK")
        # Short "OK" with absent OSD must NOT be forced to "en"
        self.assertNotIn("r-ok", router.consume_detected_languages())
        # Strictly one swap: e3 was never invoked, and no router key was ever invoked
        invoked_keys = [key for key, _, _ in calls]
        self.assertNotIn("easyocr", invoked_keys)
        self.assertNotIn(OSD_ROUTER_MODEL_ID, invoked_keys)
        self.assertNotIn(HIBI_GLOBAL_MODEL_ID, invoked_keys)
        self.assertFalse(is_ocr_model_ready(OSD_ROUTER_MODEL_ID))
        self.assertFalse(is_ocr_model_ready(HIBI_GLOBAL_MODEL_ID))

    async def test_manual_meiki_ja_invariant_through_ocr_stage(self) -> None:
        image = Image.new("RGB", (200, 120), (255, 255, 255))
        calls: list[tuple[str, str, tuple[str, ...]]] = []
        meiki = _StubLeafOcr("meiki_ocr", {"r1": ("こんにちは", 0.96)}, calls)
        seed = OCRSeed(
            id="r1",
            bbox=[10, 15, 180, 90],
            source="manual",
            detector_model_key="manual",
        )
        request = CachedOcrRequest(
            image=image,
            image_bytes=b"fake-png-bytes",
            language="ja",
            model_key="meiki_ocr",
            has_gpu=False,
            seeds=(seed,),
            bypass_cache=True,
        )
        result = await run_cached_ocr(
            request,
            cache=CacheManager(ttl_seconds=60, max_entries=16),
            resolve_engine=lambda **_kwargs: meiki,
        )
        self.assertEqual(result.engine_key, "meiki_ocr")
        self.assertEqual(len(result.records), 1)
        self.assertEqual(result.records[0]["id"], "r1")
        self.assertEqual(result.records[0]["bbox"], [10, 15, 180, 90])
        self.assertEqual(result.records[0]["text"], "こんにちは")
        self.assertEqual(result.records[0]["ocr_model_key"], "meiki_ocr")
        self.assertEqual(result.detected_languages, {})


class TranslationAutoLanguageRoutingTests(unittest.IsolatedAsyncioTestCase):
    def test_resolve_region_source_only_applies_in_auto_mode_for_supported_pairs(
        self,
    ) -> None:
        # Manual source language is NEVER overridden
        self.assertEqual(
            resolve_region_source_language(
                "ja", "pt-br", target_language="en", model_key="google_translate"
            ),
            "ja",
        )
        # Auto mode with supported pair uses detected language
        self.assertEqual(
            resolve_region_source_language(
                "auto", "pt-br", target_language="en", model_key="m2m100_1_2b_ct2"
            ),
            "pt-br",
        )
        # Auto mode with unsupported directional pair (opus-mt-ja-en only supports ja->en) stays auto
        self.assertEqual(
            resolve_region_source_language(
                "auto", "ko", target_language="en", model_key="opus-mt-ja-en"
            ),
            "auto",
        )
        # Same source == target stays auto
        self.assertEqual(
            resolve_region_source_language(
                "auto", "en", target_language="en", model_key="google_translate"
            ),
            "auto",
        )

    async def test_translation_stage_routes_detected_languages_only_in_auto_mode(
        self,
    ) -> None:
        seeds = (
            TranslationSeed(
                id="r-pt",
                text="Você está bem?",
                source="model",
                detector_model_key="det",
                ocr_model_key="hibi_global",
            ),
            TranslationSeed(
                id="r-ja",
                text="元気ですか？",
                source="model",
                detector_model_key="det",
                ocr_model_key="hibi_global",
            ),
            TranslationSeed(
                id="r-unk",
                text="OK",
                source="model",
                detector_model_key="det",
                ocr_model_key="hibi_global",
            ),
        )
        translator = _StubTranslator("google_translate")
        request = CachedTranslationRequest(
            model_key="google_translate",
            source_language="auto",
            target_language="en",
            seeds=seeds,
            translation_mode="default",
            settings=clamp_llm_request_settings(None),
            custom_llm=None,
            bypass_cache=True,
            region_source_languages={"r-pt": "pt-br", "r-ja": "ja"},
        )
        res = await run_cached_translation(
            request,
            cache=CacheManager(ttl_seconds=60, max_entries=16),
            resolve_engine=lambda **_kwargs: translator,
        )
        self.assertEqual([r["id"] for r in res.records], ["r-pt", "r-ja", "r-unk"])
        self.assertEqual(res.records[0]["translated_text"], "[pt-br->en] Você está bem?")
        self.assertEqual(res.records[1]["translated_text"], "[ja->en] 元気ですか？")
        self.assertEqual(res.records[2]["translated_text"], "[auto->en] OK")

        # Manual source mode ignores region_source_languages completely
        manual_translator = _StubTranslator("google_translate")
        manual_req = CachedTranslationRequest(
            model_key="google_translate",
            source_language="es",
            target_language="en",
            seeds=seeds,
            translation_mode="default",
            settings=clamp_llm_request_settings(None),
            custom_llm=None,
            bypass_cache=True,
            region_source_languages={"r-pt": "pt-br", "r-ja": "ja"},
        )
        manual_res = await run_cached_translation(
            manual_req,
            cache=CacheManager(ttl_seconds=60, max_entries=16),
            resolve_engine=lambda **_kwargs: manual_translator,
        )
        self.assertEqual(len(manual_translator.calls), 1)
        self.assertEqual(manual_translator.calls[0][0], "es")
        self.assertTrue(
            all(r["translated_text"].startswith("[es->en]") for r in manual_res.records)
        )


if __name__ == "__main__":
    unittest.main()
