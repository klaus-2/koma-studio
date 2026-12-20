from __future__ import annotations

import asyncio
from pathlib import Path
import sys
from types import SimpleNamespace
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

    def test_osd_ignores_residual_scores_when_only_ctc_blanks_win(self) -> None:
        router = OsdScriptRouter(Path("."))
        labels = ["NULL", "Joined", "Broken", "Arabic", "Latin"]
        blank = [0.0, 0.0, 0.95, 0.04, 0.01]
        arabic = [0.0, 0.0, 0.0, 1.0, 0.0]
        latin = [0.0, 0.0, 0.0, 0.0, 1.0]
        crop = np.full((48, 64, 3), 255, dtype=np.uint8)
        with patch.object(router, "_ensure_loaded") as load:
            session = load.return_value[0]
            session.get_inputs.return_value = [SimpleNamespace(name="image", shape=[1, 1, 48, "width"])]
            load.return_value = session, labels
            session.run.return_value = [np.array([blank, blank])]
            self.assertEqual(router.detect_script_info(crop), ScriptDetection("unknown", None))
            session.run.return_value = [np.array([arabic, arabic, arabic, latin, blank, latin])]
            info = router.detect_script_info(crop)
            self.assertEqual(info.script, "latin")
            self.assertAlmostEqual(info.confidence, 2 / 3, places=4)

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


class HibiGlobalRegistrationAndCacheIsolationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        from models.ocr import factory as ocr_factory

        ocr_factory.clear_ocr_cache()

    def tearDown(self) -> None:
        from models.ocr import factory as ocr_factory

        ocr_factory.clear_ocr_cache()

    def test_registry_readiness_refusal_without_fake_weights(self) -> None:
        from models.manifests import model_entry
        from models.ocr import factory as ocr_factory

        self.assertIn(HIBI_GLOBAL_MODEL_ID, ocr_factory.OCR_MODELS)
        self.assertTrue(ocr_factory.OCR_MODELS[HIBI_GLOBAL_MODEL_ID]["implemented"])
        self.assertIn("multi", ocr_factory.OCR_MODELS[HIBI_GLOBAL_MODEL_ID]["languages"])
        # Composite mode must NOT forge a model-assets manifest entry.
        self.assertIsNone(model_entry(HIBI_GLOBAL_MODEL_ID))

        ready_set: set[str] = set()
        orig_impl = ocr_factory._model_is_implemented

        def _fake_impl(key: str, meta: dict[str, object]) -> bool:
            if key in {ocr_factory.AUTO_KEY, HIBI_GLOBAL_MODEL_ID}:
                return orig_impl(key, meta)
            return key in ready_set

        with (
            patch.object(ocr_factory, "_model_is_implemented", side_effect=_fake_impl),
            patch.object(ocr_factory, "osd_router_runtime_ready", return_value=True),
            patch.object(ocr_factory, "read_model_manifest", return_value=None),
        ):
            # Even with osd_script_router ready, zero leaf executors -> unavailable & refused.
            ready_set.add(OSD_ROUTER_MODEL_ID)
            opts_none = ocr_factory.list_ocr_models(has_gpu=False, language="ja")
            hibi_none = next(item for item in opts_none if item["key"] == HIBI_GLOBAL_MODEL_ID)
            self.assertFalse(hibi_none["available"])
            self.assertFalse(hibi_none["implemented"])

            with self.assertRaises(RuntimeError) as ctx:
                ocr_factory.get_ocr_engine("ja", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            self.assertIn("No installed OCR model is available for this language.", str(ctx.exception))

            # Only Korean leaf installed -> ready for ko & auto, refused for ja.
            ready_set.add("pororo")
            opts_ko = ocr_factory.list_ocr_models(has_gpu=False, language="ko")
            opts_ja = ocr_factory.list_ocr_models(has_gpu=False, language="ja")
            opts_auto = ocr_factory.list_ocr_models(has_gpu=False, language=None)
            self.assertTrue(next(i for i in opts_ko if i["key"] == HIBI_GLOBAL_MODEL_ID)["available"])
            self.assertFalse(next(i for i in opts_ja if i["key"] == HIBI_GLOBAL_MODEL_ID)["available"])
            self.assertTrue(next(i for i in opts_auto if i["key"] == HIBI_GLOBAL_MODEL_ID)["available"])

            engine_ko = ocr_factory.get_ocr_engine("ko", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            self.assertIsInstance(engine_ko, HibiGlobalOcrEngine)
            with self.assertRaises(RuntimeError) as ctx_ja:
                ocr_factory.get_ocr_engine("ja", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            self.assertIn("No installed OCR model is available for this language.", str(ctx_ja.exception))

    def test_engine_cache_isolates_language_deps_and_uninstall_reinstall(self) -> None:
        from models.ocr import factory as ocr_factory

        ready_set: set[str] = {"meiki_ocr", "paddleocr_en_v5"}
        orig_impl = ocr_factory._model_is_implemented

        def _fake_impl(key: str, meta: dict[str, object]) -> bool:
            if key in {ocr_factory.AUTO_KEY, HIBI_GLOBAL_MODEL_ID}:
                return orig_impl(key, meta)
            return key in ready_set

        with (
            patch.object(ocr_factory, "_model_is_implemented", side_effect=_fake_impl),
            patch.object(ocr_factory, "osd_router_runtime_ready", return_value=False),
            patch.object(ocr_factory, "read_model_manifest", return_value=None),
        ):
            eng_ja_1 = ocr_factory.get_ocr_engine("ja", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            eng_ja_2 = ocr_factory.get_ocr_engine("ja", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            eng_en = ocr_factory.get_ocr_engine("en", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            eng_auto = ocr_factory.get_ocr_engine("auto", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)
            self.assertIs(eng_ja_1, eng_ja_2)
            self.assertIsNot(eng_ja_1, eng_en)
            self.assertIsNot(eng_ja_1, eng_auto)
            self.assertIsNot(eng_en, eng_auto)

            current_auto = eng_auto.get_cache_context_fingerprint("auto")
            with patch.object(ocr_factory, "HIBI_GLOBAL_STRATEGY_VERSION", "hibi-global-v1"):
                before_osd_fix = ocr_factory.build_hibi_global_context_fingerprint("auto", has_gpu=False)
            self.assertNotEqual(current_auto, before_osd_fix)

            fp_before = eng_ja_1.get_cache_context_fingerprint("ja")

            # Simulated uninstall of meiki_ocr -> ja becomes unavailable.
            ready_set.remove("meiki_ocr")
            opts_after_uninstall = ocr_factory.list_ocr_models(has_gpu=False, language="ja")
            self.assertFalse(
                next(i for i in opts_after_uninstall if i["key"] == HIBI_GLOBAL_MODEL_ID)["available"]
            )
            with self.assertRaises(RuntimeError):
                ocr_factory.get_ocr_engine("ja", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID)

            # Simulated reinstall of meiki_ocr -> ja ready again, new engine instance & fingerprint!
            ready_set.add("meiki_ocr")
            eng_ja_reinstalled = ocr_factory.get_ocr_engine(
                "ja", has_gpu=False, model_key=HIBI_GLOBAL_MODEL_ID
            )
            fp_after = eng_ja_reinstalled.get_cache_context_fingerprint("ja")
            self.assertIsNot(eng_ja_1, eng_ja_reinstalled)
            self.assertNotEqual(fp_before, fp_after)

            # Strategy version bump also changes fingerprint.
            with patch.object(ocr_factory, "HIBI_GLOBAL_STRATEGY_VERSION", "hibi-global-v2"):
                fp_v2 = ocr_factory.build_hibi_global_context_fingerprint("ja", has_gpu=False)
            self.assertNotEqual(fp_after, fp_v2)

    async def test_no_router_recursion_via_factory_or_malicious_resolver(self) -> None:
        from models.errors import ModelNotInstalledError
        from models.ocr import factory as ocr_factory

        # Factory router resolver must NEVER recurse back into a router when no leaf is installed.
        with patch.object(ocr_factory, "_resolve_auto_model", return_value=None):
            for router_key in (HIBI_GLOBAL_MODEL_ID, OSD_ROUTER_MODEL_ID):
                with self.assertRaises(ModelNotInstalledError):
                    ocr_factory._resolve_engine_for_router("ja", False, router_key)

        # Injected resolver returning a router must fail loudly (not swallowed!).
        class _BadRouterLeaf(BaseOCR):
            key = OSD_ROUTER_MODEL_ID

            def _recognize(
                self,
                image: Image.Image,
                regions: list[OCRInputRegion],
                language: str = "en",
            ) -> list[OCRTextResult]:
                del image, regions, language
                return []

        bad_router = HibiGlobalOcrEngine(
            use_gpu=False,
            resolve_engine=lambda _l, _g, _k: (OSD_ROUTER_MODEL_ID, _BadRouterLeaf()),
            detect_script_fn=lambda _crop: ScriptDetection("japanese", "ja"),
            is_ready_fn=lambda key, _lang: key == "meiki_ocr",
        )
        with self.assertRaisesRegex(RuntimeError, "Router recursion blocked"):
            await bad_router.recognize(
                Image.new("RGB", (100, 100), (255, 255, 255)),
                [OCRInputRegion("r1", (10, 10, 80, 50))],
                language="ja",
            )

    async def test_competing_leaf_models_released_on_switch(self) -> None:
        image = Image.new("RGB", (300, 200), (255, 255, 255))
        pixels = image.load()
        assert pixels is not None
        pixels[10, 10] = (1, 0, 0)
        pixels[150, 10] = (2, 0, 0)

        events: list[str] = []

        class _TrackedLeaf(BaseOCR):
            def __init__(self, key: str, text: str) -> None:
                self.key = key  # type: ignore[misc]
                self._text = text

            def _recognize(
                self,
                image: Image.Image,
                regions: list[OCRInputRegion],
                language: str = "en",
            ) -> list[OCRTextResult]:
                del image, language
                events.append(f"run:{self.key}")
                return [
                    OCRTextResult.from_region(r, text=self._text, score=0.95, model_key=self.key)
                    for r in regions
                ]

            def release(self) -> None:
                events.append(f"release:{self.key}")

        engines = {
            "meiki_ocr": _TrackedLeaf("meiki_ocr", "こんにちは"),
            "pororo": _TrackedLeaf("pororo", "안녕하세요"),
        }

        def detect_script(crop: np.ndarray) -> ScriptDetection:
            return (
                ScriptDetection("japanese", "ja")
                if int(crop[0, 0, 0]) == 1
                else ScriptDetection("hangul", "ko")
            )

        router = HibiGlobalOcrEngine(
            use_gpu=True,
            resolve_engine=lambda _l, _g, key: (key or "", engines[key or ""]),
            detect_script_fn=detect_script,
            is_ready_fn=lambda key, _lang: key in engines,
            release_competing_fn=lambda prev, nxt: events.append(f"evict:{prev}->{nxt}"),
            low_vram=True,
        )
        results = await router.recognize(
            image,
            [
                OCRInputRegion("r-ja", (10, 10, 120, 60)),
                OCRInputRegion("r-ko", (150, 10, 270, 60)),
            ],
            language="auto",
        )
        self.assertEqual([r.model_key for r in results], ["meiki_ocr", "pororo"])
        # Previous leaf engine MUST be released before the competing leaf engine runs.
        self.assertEqual(
            events,
            ["run:meiki_ocr", "release:meiki_ocr", "evict:meiki_ocr->pororo", "run:pororo"],
        )

    async def test_cpu_fallback_and_real_failure_identify_true_leaf_executor(self) -> None:
        from core.device import DeviceInfo
        from models.errors import GpuOutOfMemoryError
        from models.execution import InferenceBusyError
        from services.device_fallback import CpuFallbackFailedError, run_with_cpu_fallback

        gpu_device = DeviceInfo(
            name="GTX 1050 Ti",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=4.0,
            acceleration_profile="nvidia-cuda",
            torch_gpu_available=True,
            onnx_gpu_available=True,
        )
        image = Image.new("RGB", (120, 80), (255, 255, 255))
        seed = OCRSeed(id="r1", bbox=[10, 10, 100, 60], source="model", detector_model_key="det")

        class _OomOnGpuLeaf(BaseOCR):
            key = "meiki_ocr"

            def __init__(self, use_gpu: bool, fail_cpu: bool = False) -> None:
                self._use_gpu = use_gpu
                self._fail_cpu = fail_cpu

            def _recognize(
                self,
                image: Image.Image,
                regions: list[OCRInputRegion],
                language: str = "ja",
            ) -> list[OCRTextResult]:
                del image, language
                if self._use_gpu:
                    raise GpuOutOfMemoryError("CUDA out of memory")
                if self._fail_cpu:
                    raise RuntimeError("CPU runtime error")
                return [
                    OCRTextResult.from_region(r, text="こんにちは", score=0.95, model_key="meiki_ocr")
                    for r in regions
                ]

        async def _op(op_device: DeviceInfo, use_gpu_flag: bool):
            router = HibiGlobalOcrEngine(
                use_gpu=use_gpu_flag,
                device_info=op_device,
                resolve_engine=lambda _l, gpu, _k: ("meiki_ocr", _OomOnGpuLeaf(gpu)),
                detect_script_fn=lambda _c: ScriptDetection("japanese", "ja"),
                is_ready_fn=lambda key, _lang: key == "meiki_ocr",
                low_vram=True,
            )
            return await run_cached_ocr(
                CachedOcrRequest(
                    image=image,
                    image_bytes=b"cpu-fallback-img",
                    language="ja",
                    model_key=HIBI_GLOBAL_MODEL_ID,
                    has_gpu=use_gpu_flag,
                    device_info=op_device,
                    seeds=(seed,),
                    bypass_cache=True,
                ),
                cache=CacheManager(ttl_seconds=60, max_entries=8),
                resolve_engine=lambda **_kw: router,
            )

        with (
            patch("services.device_fallback.run_oom_transition_releasers"),
            patch("services.device_fallback.release_gpu_memory"),
        ):
            outcome = await run_with_cpu_fallback(_op, device=gpu_device, use_gpu=True, stage="ocr")

        self.assertTrue(outcome.fell_back_to_cpu)
        # model_used identifies the composition; ocr_model_key identifies the true leaf executor.
        self.assertEqual(outcome.result.engine_key, HIBI_GLOBAL_MODEL_ID)
        self.assertEqual(outcome.result.records[0]["ocr_model_key"], "meiki_ocr")
        self.assertEqual(outcome.result.records[0]["text"], "こんにちは")

        # When CPU retry also fails, error attribution must name the true leaf executor (meiki_ocr).
        async def _op_both_fail(op_device: DeviceInfo, use_gpu_flag: bool):
            router = HibiGlobalOcrEngine(
                use_gpu=use_gpu_flag,
                device_info=op_device,
                resolve_engine=lambda _l, gpu, _k: ("meiki_ocr", _OomOnGpuLeaf(gpu, fail_cpu=True)),
                detect_script_fn=lambda _c: ScriptDetection("japanese", "ja"),
                is_ready_fn=lambda key, _lang: key == "meiki_ocr",
                low_vram=True,
            )
            return await run_cached_ocr(
                CachedOcrRequest(
                    image=image,
                    image_bytes=b"cpu-fallback-fail-img",
                    language="ja",
                    model_key=HIBI_GLOBAL_MODEL_ID,
                    has_gpu=use_gpu_flag,
                    device_info=op_device,
                    seeds=(seed,),
                    bypass_cache=True,
                ),
                cache=CacheManager(ttl_seconds=60, max_entries=8),
                resolve_engine=lambda **_kw: router,
            )

        with (
            patch("services.device_fallback.run_oom_transition_releasers"),
            patch("services.device_fallback.release_gpu_memory"),
            self.assertRaises(CpuFallbackFailedError) as fail_ctx,
        ):
            await run_with_cpu_fallback(_op_both_fail, device=gpu_device, use_gpu=True, stage="ocr")
        self.assertEqual(getattr(fail_ctx.exception.gpu_error, "model_key", None), "meiki_ocr")
        self.assertEqual(getattr(fail_ctx.exception.cpu_error, "model_key", None), "meiki_ocr")

        # InferenceBusyError must propagate untouched (never swallowed as empty text).
        class _BusyLeaf(BaseOCR):
            key = "meiki_ocr"

            def _recognize(
                self,
                image: Image.Image,
                regions: list[OCRInputRegion],
                language: str = "ja",
            ) -> list[OCRTextResult]:
                del image, regions, language
                raise InferenceBusyError("busy")

        busy_router = HibiGlobalOcrEngine(
            use_gpu=False,
            resolve_engine=lambda _l, _g, _k: ("meiki_ocr", _BusyLeaf()),
            detect_script_fn=lambda _c: ScriptDetection("japanese", "ja"),
            is_ready_fn=lambda key, _lang: key == "meiki_ocr",
        )
        with self.assertRaises(InferenceBusyError):
            await busy_router.recognize(
                image,
                [OCRInputRegion("r1", (10, 10, 100, 60))],
                language="ja",
            )


if __name__ == "__main__":
    unittest.main()
