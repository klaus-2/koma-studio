from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unicodedata
import unittest
from unittest.mock import patch


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.config import LLMRequestSettings, clamp_llm_request_settings  # noqa: E402
from models.translation import fallback as translation_fallback  # noqa: E402
from models.translation.base_translator import (  # noqa: E402
    TranslationInputRegion,
    TranslationRequest,
    TranslationTextResult,
)
from models.translation.errors import BlankRunTranslationError, TranslatorUnavailableError  # noqa: E402
from models.translation.factory import TranslationModelOption  # noqa: E402
from models.translation.local_base import LocalTranslatorBase  # noqa: E402
from pipelines.cache_manager import CacheManager  # noqa: E402
from pipelines.translation_masking import (  # noqa: E402
    plan_masked_segment,
    reassemble_masked,
)
from pipelines.translation_stage import (  # noqa: E402
    CachedTranslationRequest,
    run_cached_translation,
    seed_from_request,
)
from pipelines.translation_store import (  # noqa: E402
    CacheRow,
    TranslationStore,
    glossary_hash,
    normalize_source_text,
    persistent_cache_key,
)
from schemas.translation import TranslationRegionRequest  # noqa: E402


def _plan(
    text: str,
    terms: list[str],
    *,
    replacements: dict[str, str] | None = None,
):
    return plan_masked_segment(text, terms, replacements=replacements)


class MaskPlanTests(unittest.TestCase):
    def test_longest_term_wins_overlapping_matches(self) -> None:
        segment = _plan("Nao Bisco run", ["Nao", "Nao Bisco"])
        kinds = [step.kind for step in segment.steps]
        self.assertEqual(kinds, ["term", "run"])
        self.assertEqual(segment.steps[0].text, "Nao Bisco")
        self.assertEqual(segment.run_texts, ("run",))

    def test_whitespace_parity_is_preserved_end_to_end(self) -> None:
        segment = _plan("  Hello WORLD  ", ["world"])
        self.assertEqual(segment.steps[0].kind, "run")
        self.assertEqual(segment.steps[0].text, "Hello")
        self.assertEqual(segment.steps[0].pre, "  ")
        self.assertEqual(segment.steps[0].post, " ")
        self.assertEqual(segment.steps[1].text, "WORLD")
        self.assertEqual(segment.steps[2].kind, "literal")
        reassembled = reassemble_masked(segment.steps, ["TRADUCIDO"])
        self.assertEqual(reassembled, "  TRADUCIDO WORLD  ")

    def test_free_runs_without_alnum_become_literals(self) -> None:
        segment = _plan("Word, ... Term end", ["Word", "Term"])
        kinds = [step.kind for step in segment.steps]
        self.assertEqual(kinds, ["term", "literal", "term", "run"])
        self.assertEqual(segment.steps[1].text, ", ... ")
        self.assertEqual(segment.run_texts, ("end",))

    def test_runs_are_deduplicated_by_first_index(self) -> None:
        segment = _plan("dog A dog B dog", ["A", "B"])
        self.assertEqual(segment.run_texts, ("dog",))
        reassembled = reassemble_masked(segment.steps, ["CANINE"])
        self.assertEqual(reassembled, "CANINE A CANINE B CANINE")

    def test_term_keeps_the_original_occurrence_casing(self) -> None:
        segment = _plan("kaito said", ["Kaito"])
        self.assertEqual(segment.steps[0].kind, "term")
        self.assertEqual(segment.steps[0].text, "kaito")
        self.assertEqual(reassemble_masked(segment.steps, ["X"]), "kaito X")

    def test_no_terms_plans_a_single_run(self) -> None:
        segment = _plan("plain text", [])
        self.assertEqual(segment.run_texts, ("plain text",))
        self.assertEqual(
            reassemble_masked(segment.steps, ["out"]), "out"
        )

    def test_enforce_handles_longest_terms_particles_punctuation_and_repeats(self) -> None:
        segment = _plan(
            "선배가 왔다! 선배, 선배님과 senior",
            ["선배", "선배님"],
            replacements={"선배": "sunbae", "선배님": "seonbaenim"},
        )

        self.assertEqual(segment.run_texts, ("왔다!", "senior"))
        self.assertEqual(
            reassemble_masked(segment.steps, ["came!", "senior"]),
            "sunbae came! sunbae, seonbaenim senior",
        )

    def test_never_translate_keeps_korean_particle_on_the_protected_term(self) -> None:
        segment = _plan("선배가 왔다", ["선배"])
        self.assertEqual(segment.run_texts, ("왔다",))
        self.assertEqual(reassemble_masked(segment.steps, ["came"]), "선배가 came")

    def test_cjk_terms_match_inside_japanese_prose_while_latin_keeps_word_boundaries(self) -> None:
        jp_segment = _plan(
            "先輩が来た。山田さん。",
            ["先輩", "山田"],
            replacements={"先輩": "senpai", "山田": "Yamada"},
        )
        self.assertEqual(jp_segment.run_texts, ("が来た。", "さん。"))
        self.assertEqual(
            reassemble_masked(jp_segment.steps, [" arrived. ", "-san."]),
            "senpai arrived. Yamada-san.",
        )

        latin_segment = _plan(
            "category cat",
            ["cat"],
            replacements={"cat": "feline"},
        )
        self.assertEqual(latin_segment.run_texts, ("category",))
        self.assertEqual(
            reassemble_masked(latin_segment.steps, ["category"]),
            "category feline",
        )


class _FakeLocalEngine(LocalTranslatorBase):
    key = "fake_local"

    def __init__(self) -> None:
        super().__init__(key="fake_local", model_dir=Path(tempfile.mkdtemp()))
        self.received_texts: list[str] = []

    def _ensure_runtime(self) -> None:
        return None

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        self.received_texts.extend(region.text for region in request.regions)
        return [self._result(region, f"tr[{region.text}]") for region in request.regions]


class _BlankRunLocalEngine(_FakeLocalEngine):

    def __init__(self, blank_text: str) -> None:
        super().__init__()
        self.blank_text = blank_text

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        self.received_texts.extend(region.text for region in request.regions)
        return [
            self._result(
                region,
                "" if region.text == self.blank_text else f"tr[{region.text}]",
            )
            for region in request.regions
        ]


class _FakeCloudEngine:
    key = "fake_cloud"

    def __init__(self, *, error: Exception | None = None) -> None:
        self.error = error
        self.received_texts: list[str] = []
        self.calls = 0

    async def translate(
        self,
        regions: list[TranslationInputRegion],
        source_language: str,
        target_language: str,
        extra_context: str = "",
        translation_notes_enabled: bool = True,
        translation_mode: str = "default",
    ) -> list[TranslationTextResult]:
        _ = source_language, target_language, extra_context
        _ = translation_notes_enabled, translation_mode
        self.calls += 1
        if self.error is not None:
            raise self.error
        self.received_texts.extend(region.text for region in regions)
        return [
            TranslationTextResult(
                id=region.id,
                source_text=region.text.strip(),
                translated_text=f"cloud[{region.text}]",
                source=region.source,
                detector_model_key=region.detector_model_key,
                ocr_model_key=region.ocr_model_key,
                translator_model_key=self.key,
            )
            for region in regions
        ]


class _BlankRunCloudEngine(_FakeCloudEngine):
    def __init__(self, blank_text: str) -> None:
        super().__init__()
        self.blank_text = blank_text

    async def translate(
        self,
        regions: list[TranslationInputRegion],
        source_language: str,
        target_language: str,
        extra_context: str = "",
        translation_notes_enabled: bool = True,
        translation_mode: str = "default",
    ) -> list[TranslationTextResult]:
        _ = source_language, target_language, extra_context
        _ = translation_notes_enabled, translation_mode
        self.calls += 1
        self.received_texts.extend(region.text for region in regions)
        return [
            TranslationTextResult(
                id=region.id,
                source_text=region.text.strip(),
                translated_text=(
                    "" if region.text == self.blank_text else f"cloud[{region.text}]"
                ),
                source=region.source,
                detector_model_key=region.detector_model_key,
                ocr_model_key=region.ocr_model_key,
                translator_model_key=self.key,
            )
            for region in regions
        ]


def _option(key: str) -> TranslationModelOption:
    return {
        "key": key,
        "name": key,
        "device": "cpu",
        "use_case": "test",
        "implemented": True,
        "available": True,
    }


def _settings() -> object:
    return clamp_llm_request_settings(
        {
            "glossary": [
                {"source": "Kaito", "target": "Kaito", "never_translate": True},
                {"source": "Nao", "target": "Nao", "never_translate": True},
                {"source": "Bisco", "target": "Bisco", "never_translate": True},
            ]
        }
    )


def _enforce_settings(*pairs: tuple[str, str]) -> LLMRequestSettings:
    return clamp_llm_request_settings(
        {
            "glossary": [
                {"source": source, "target": target, "enforce": True}
                for source, target in pairs
            ]
        }
    )


def _request(
    *,
    settings: object = None,
    mode: str = "default",
    text: str = "Kaito, Nao e Bisco juntos",
    texts: tuple[str, ...] | None = None,
    model_key: str = "fake_local",
) -> CachedTranslationRequest:
    region_texts = texts if texts is not None else (text,)
    seeds = tuple(
        seed_from_request(
            TranslationRegionRequest(
                id=f"r{index}",
                text=region_text,
                source="model",
                detector_model_key="det",
                ocr_model_key="ocr",
            )
        )
        for index, region_text in enumerate(region_texts, start=1)
    )
    return CachedTranslationRequest(
        model_key=model_key,
        source_language="ja",
        target_language="pt-br",
        seeds=seeds,
        translation_mode=mode,
        settings=(
            settings
            if settings is not None
            else clamp_llm_request_settings({})
        ),
        custom_llm=None,
    )


def _run(
    request: CachedTranslationRequest,
    engine: object,
    store: TranslationStore,
    *,
    cache: CacheManager | None = None,
):
    import asyncio

    return asyncio.run(
        run_cached_translation(
            request,
            cache=(
                cache
                if cache is not None
                else CacheManager(ttl_seconds=60, max_entries=8, bbox_tolerance_px=2)
            ),
            resolve_engine=lambda model_key=None: engine,
            store=store,
        )
    )


class MaskingStageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = TranslationStore(Path(self.tmp.name) / "store.sqlite3")
        self.addCleanup(self.store.close)

    def test_local_engine_receives_only_runs_and_terms_survive(self) -> None:
        engine = _FakeLocalEngine()
        result = _run(_request(settings=_settings()), engine, self.store)

        self.assertEqual(engine.received_texts, ["e", "juntos"])
        record = result.records[0]
        self.assertEqual(record["translated_text"], "Kaito, Nao tr[e] Bisco tr[juntos]")
        for term in ("Kaito", "Nao", "Bisco"):
            self.assertIn(term, record["translated_text"])

    def test_no_masking_without_never_translate_terms(self) -> None:
        engine = _FakeLocalEngine()
        result = _run(_request(), engine, self.store)

        self.assertEqual(engine.received_texts, ["Kaito, Nao e Bisco juntos"])
        self.assertEqual(
            result.records[0]["translated_text"],
            "tr[Kaito, Nao e Bisco juntos]",
        )

    def test_sfx_mode_still_masks(self) -> None:
        engine = _FakeLocalEngine()
        result = _run(
            _request(settings=_settings(), mode="sfx"), engine, self.store
        )

        self.assertEqual(engine.received_texts, ["e", "juntos"])
        self.assertIn("Kaito", result.records[0]["translated_text"])
        self.assertIn("Nao", result.records[0]["translated_text"])
        self.assertIn("Bisco", result.records[0]["translated_text"])

    def test_cloud_engine_is_never_masked(self) -> None:
        engine = _FakeCloudEngine()
        result = _run(_request(settings=_settings()), engine, self.store)

        self.assertEqual(engine.received_texts, ["Kaito, Nao e Bisco juntos"])
        self.assertEqual(
            result.records[0]["translated_text"],
            "cloud[Kaito, Nao e Bisco juntos]",
        )

    def test_fallback_chain_masks_whichever_local_engine_answers(self) -> None:
        cloud = _FakeCloudEngine(error=TranslatorUnavailableError("cloud_a", "down"))
        local = _FakeLocalEngine()
        engines = {"cloud_a": cloud, "fake_local": local}
        request = _request(
            settings=clamp_llm_request_settings(
                {
                    "glossary": [
                        {
                            "source": "Kaito",
                            "target": "Kaito",
                            "never_translate": True,
                        }
                    ],
                    "translation_fallback_chain": ["cloud_a", "fake_local"],
                }
            )
        )

        with patch.object(
            translation_fallback,
            "list_translation_models",
            return_value=[_option("cloud_a"), _option("fake_local")],
        ):
            import asyncio

            result = asyncio.run(
                run_cached_translation(
                    request,
                    cache=CacheManager(ttl_seconds=60, max_entries=8, bbox_tolerance_px=2),
                    resolve_engine=lambda model_key=None: engines[
                        (model_key or "").strip()
                    ],
                    store=self.store,
                )
            )

        self.assertEqual(cloud.received_texts, [])
        self.assertEqual(local.received_texts, [", Nao e Bisco juntos"])
        self.assertIn("Kaito", result.records[0]["translated_text"])
        self.assertEqual(result.records[0]["translator_model_key"], "fake_local")

    def test_local_hit_missing_term_is_discarded_and_rerun_masked(self) -> None:
        request = _request(settings=_settings())
        gloss = glossary_hash(
            [
                (term.source, term.target, term.never_translate)
                for term in request.settings.glossary
            ]
        )
        key = persistent_cache_key(
            "fake_local",
            "ja",
            "pt-br",
            "default",
            normalize_source_text("Kaito, Nao e Bisco juntos"),
            gloss,
        )
        self.store.put_cached(
            [
                CacheRow(
                    key=key,
                    translated_text="traducao sem os termos protegidos",
                    notes=(),
                    engine_key="sugoi_v4_ja_en_ct2",
                )
            ]
        )
        engine = _FakeLocalEngine()

        result = _run(request, engine, self.store)

        self.assertEqual(engine.received_texts, ["e", "juntos"])
        record = result.records[0]
        self.assertIn("Kaito", record["translated_text"])
        self.assertIn("Nao", record["translated_text"])
        self.assertIn("Bisco", record["translated_text"])
        rows = self.store.get_cached([key])
        self.assertEqual(rows[key].engine_key, "fake_local")
        self.assertIn("Kaito", rows[key].translated_text)

    def test_all_content_protected_succeeds_without_engine_call(self) -> None:
        settings = clamp_llm_request_settings(
            {
                "glossary": [
                    {"source": "Kaito", "target": "Kaito", "never_translate": True}
                ]
            }
        )
        engine = _FakeLocalEngine()

        result = _run(_request(settings=settings, text="Kaito"), engine, self.store)

        self.assertEqual(engine.received_texts, [])
        self.assertEqual(result.records[0]["translated_text"], "Kaito")
        self.assertEqual(result.records[0]["translator_model_key"], "fake_local")

    def test_blank_run_translation_fails_over_to_the_next_engine(self) -> None:
        blank_local = _BlankRunLocalEngine("juntos")
        cloud = _FakeCloudEngine()
        engines = {"blank_local": blank_local, "fake_cloud": cloud}
        request = _request(
            settings=clamp_llm_request_settings(
                {
                    "glossary": [
                        {"source": name, "target": name, "never_translate": True}
                        for name in ("Kaito", "Nao", "Bisco")
                    ],
                    "translation_fallback_chain": ["blank_local", "fake_cloud"],
                }
            ),
            model_key="blank_local",
        )

        with patch.object(
            translation_fallback,
            "list_translation_models",
            return_value=[_option("blank_local"), _option("fake_cloud")],
        ):
            import asyncio

            result = asyncio.run(
                run_cached_translation(
                    request,
                    cache=CacheManager(ttl_seconds=60, max_entries=8, bbox_tolerance_px=2),
                    resolve_engine=lambda model_key=None: engines[
                        (model_key or "").strip()
                    ],
                    store=self.store,
                )
            )

        self.assertEqual(blank_local.received_texts, ["e", "juntos"])
        self.assertEqual(
            result.records[0]["translated_text"],
            "cloud[Kaito, Nao e Bisco juntos]",
        )
        self.assertEqual(result.records[0]["translator_model_key"], "fake_cloud")
        key = persistent_cache_key(
            "blank_local",
            "ja",
            "pt-br",
            "default",
            normalize_source_text("Kaito, Nao e Bisco juntos"),
            glossary_hash(
                [
                    (term.source, term.target, term.never_translate)
                    for term in request.settings.glossary
                ]
            ),
        )
        rows = self.store.get_cached([key])
        self.assertEqual(rows[key].translated_text, "cloud[Kaito, Nao e Bisco juntos]")
        self.assertEqual(rows[key].engine_key, "fake_cloud")

    def test_local_engine_remounts_enforced_terms_with_particle_punctuation_and_name(self) -> None:
        engine = _FakeLocalEngine()
        result = _run(
            _request(
                settings=_enforce_settings(("선배", "sunbae")),
                text="선배가 왔다! senior 선배.",
            ),
            engine,
            self.store,
        )

        self.assertEqual(engine.received_texts, ["왔다! senior"])
        translated = result.records[0]["translated_text"]
        self.assertEqual(translated, "sunbae tr[왔다! senior] sunbae.")
        self.assertNotIn("선배", translated)
        self.assertEqual(translated.count("sunbae"), 2)
        self.assertIn("senior", translated)

    def test_batch_seeds_mask_and_remount_for_local_and_cloud(self) -> None:
        for engine in (_FakeLocalEngine(), _FakeCloudEngine()):
            with self.subTest(engine=type(engine).__name__):
                store = TranslationStore(
                    Path(self.tmp.name) / f"{type(engine).__name__}.sqlite3"
                )
                self.addCleanup(store.close)
                result = _run(
                    _request(
                        settings=_enforce_settings(("선배", "sunbae")),
                        texts=("선배가 왔다", "선배가 또 왔다"),
                    ),
                    engine,
                    store,
                )

                self.assertEqual(engine.received_texts, ["왔다", "또 왔다"])
                if isinstance(engine, _FakeCloudEngine):
                    self.assertEqual(engine.calls, 1)
                prefix = "tr" if isinstance(engine, _FakeLocalEngine) else "cloud"
                self.assertEqual(
                    [record["translated_text"] for record in result.records],
                    [f"sunbae {prefix}[왔다]", f"sunbae {prefix}[또 왔다]"],
                )

    def test_all_enforced_content_preserves_punctuation_and_repeats_without_engine(self) -> None:
        engine = _FakeCloudEngine()
        result = _run(
            _request(
                settings=_enforce_settings(("선배", "sunbae")),
                text="선배, 선배!",
                model_key="fake_cloud",
            ),
            engine,
            self.store,
        )

        self.assertEqual(engine.calls, 0)
        self.assertEqual(result.records[0]["translated_text"], "sunbae, sunbae!")

    def test_enforced_literal_is_not_collapsed_or_interpreted_as_regex(self) -> None:
        engine = _FakeCloudEngine()
        result = _run(
            _request(
                settings=_enforce_settings(("/abc/", "Echo Echo Echo")),
                texts=("/abc/!", "abc"),
                model_key="fake_cloud",
            ),
            engine,
            self.store,
        )
        self.assertEqual(engine.received_texts, ["abc"])
        self.assertEqual(result.records[0]["translated_text"], "Echo Echo Echo!")
        self.assertEqual(result.records[1]["translated_text"], "cloud[abc]")

    def test_never_translate_wins_case_insensitive_conflicts(self) -> None:
        settings = clamp_llm_request_settings({"glossary": [
            {"source": "Alice", "target": "Alice", "never_translate": True},
            {"source": "alice", "target": "Alicia", "enforce": True},
        ]})
        result = _run(_request(settings=settings, text="Alice, alice!"), _FakeLocalEngine(), self.store)
        self.assertEqual(result.records[0]["translated_text"], "Alice, alice!")

    def test_enforcement_matches_normalized_batch_keys_in_either_order(self) -> None:
        settings = _enforce_settings(("김 민수", "Kim Min-su"), ("선배", "sunbae"))
        names = ("김  민수", "김 민수")
        titles = (unicodedata.normalize("NFD", "선배"), "선배")
        for index in (0, 1):
            texts = (names[index], names[1 - index], titles[index], titles[1 - index])
            request = _request(settings=settings, texts=texts, model_key=f"local_{index}")
            engine = _FakeLocalEngine()
            result = _run(request, engine, self.store)
            self.assertEqual(engine.received_texts, [])
            self.assertEqual(
                [row["translated_text"] for row in result.records],
                ["Kim Min-su", "Kim Min-su", "sunbae", "sunbae"],
            )

    def test_partial_local_batch_stops_after_one_failed_retry(self) -> None:
        engine = _BlankRunLocalEngine("왔다")
        request = _request(
            settings=_enforce_settings(("선배", "sunbae")),
            texts=("선배가 왔다", "안녕하세요"),
        )
        with self.assertRaises(BlankRunTranslationError):
            _run(request, engine, self.store)
        self.assertEqual(engine.received_texts, ["왔다", "안녕하세요", "왔다"])

    def test_partial_local_batch_retries_only_missing_prose(self) -> None:
        class PartialEngine(_FakeLocalEngine):
            def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
                return super()._infer(request)[:1]

        engine = PartialEngine()
        result = _run(
            _request(
                settings=_enforce_settings(("선배", "sunbae")),
                texts=("선배가 왔다", "안녕하세요", "선배!"),
            ),
            engine,
            self.store,
        )
        self.assertEqual(engine.received_texts, ["왔다", "안녕하세요", "안녕하세요"])
        self.assertEqual(
            [record["translated_text"] for record in result.records],
            ["sunbae tr[왔다]", "tr[안녕하세요]", "sunbae!"],
        )

    def test_enforce_cache_is_isolated_per_work_glossary(self) -> None:
        cache = CacheManager(ttl_seconds=60, max_entries=8, bbox_tolerance_px=2)
        first_engine = _FakeCloudEngine()
        second_engine = _FakeCloudEngine()
        first_request = _request(
            settings=_enforce_settings(("선배", "sunbae")),
            text="선배가 왔다",
            model_key="fake_cloud",
        )
        second_request = _request(
            settings=_enforce_settings(("선배", "seonbae")),
            text="선배가 왔다",
            model_key="fake_cloud",
        )

        first = _run(first_request, first_engine, self.store, cache=cache)
        second = _run(second_request, second_engine, self.store, cache=cache)

        self.assertEqual(first_engine.received_texts, ["왔다"])
        self.assertEqual(second_engine.received_texts, ["왔다"])
        self.assertEqual(first.records[0]["translated_text"], "sunbae cloud[왔다]")
        self.assertEqual(second.records[0]["translated_text"], "seonbae cloud[왔다]")

    def test_incompatible_enforce_cache_hit_is_discarded_and_replaced(self) -> None:
        settings = _enforce_settings(("Rin", "Linn"))
        request = _request(
            settings=settings,
            text="Rin is here",
            model_key="fake_cloud",
        )
        key = persistent_cache_key(
            "fake_cloud",
            "ja",
            "pt-br",
            "default",
            normalize_source_text("Rin is here"),
            glossary_hash(
                [
                    (term.source, term.target, term.never_translate, term.enforce)
                    for term in request.settings.glossary
                ]
            ),
        )
        self.store.put_cached(
            [
                CacheRow(
                    key=key,
                    translated_text="cloud[veio sem o alvo]",
                    notes=(),
                    engine_key="fake_cloud",
                )
            ]
        )
        engine = _FakeCloudEngine()

        result = _run(request, engine, self.store)

        self.assertEqual(engine.calls, 1)
        self.assertEqual(result.records[0]["translated_text"], "Linn cloud[is here]")
        rows = self.store.get_cached([key])
        self.assertEqual(rows[key].translated_text, "Linn cloud[is here]")

        plain_engine = _FakeCloudEngine()
        plain = _run(
            _request(
                settings=clamp_llm_request_settings({}),
                text="Rin is here",
                model_key="fake_cloud",
            ),
            plain_engine,
            self.store,
        )
        self.assertEqual(plain_engine.received_texts, ["Rin is here"])
        self.assertEqual(plain.records[0]["translated_text"], "cloud[Rin is here]")

    def test_enforced_translation_memory_is_namespaced_from_plain_entries(self) -> None:
        store = TranslationStore(Path(self.tmp.name) / "tm.sqlite3")
        self.addCleanup(store.close)
        enforced_settings = clamp_llm_request_settings(
            {
                "translation_memory_enabled": True,
                "glossary": [
                    {"source": "선배", "target": "sunbae", "enforce": True}
                ],
            }
        )
        writer = _FakeLocalEngine()
        writer_result = _run(
            _request(
                settings=enforced_settings,
                text="선배가 왔다",
                model_key="fake_writer",
            ),
            writer,
            store,
        )
        self.assertEqual(writer_result.records[0]["translated_text"], "sunbae tr[왔다]")

        reader = _FakeLocalEngine()
        hit = _run(
            _request(
                settings=enforced_settings,
                text="선배가 왔다",
                model_key="fake_reader",
            ),
            reader,
            store,
        )
        self.assertEqual(reader.received_texts, [])
        self.assertEqual(hit.records[0]["translated_text"], "sunbae tr[왔다]")
        self.assertEqual(hit.records[0]["translation_source"], "tm")

        plain_engine = _FakeLocalEngine()
        plain = _run(
            _request(
                settings=clamp_llm_request_settings(
                    {"translation_memory_enabled": True}
                ),
                text="선배가 왔다",
                model_key="fake_plain",
            ),
            plain_engine,
            store,
        )
        self.assertEqual(plain_engine.received_texts, ["선배가 왔다"])
        self.assertEqual(plain.records[0]["translated_text"], "tr[선배가 왔다]")

    def test_enforce_cloud_blank_run_falls_back_and_remounts(self) -> None:
        blank_cloud = _BlankRunCloudEngine("왔다")
        local = _FakeLocalEngine()
        engines = {"blank_cloud": blank_cloud, "fake_local": local}
        request = _request(
            settings=clamp_llm_request_settings(
                {
                    "glossary": [
                        {"source": "선배", "target": "sunbae", "enforce": True}
                    ],
                    "translation_fallback_chain": ["blank_cloud", "fake_local"],
                }
            ),
            text="선배가 왔다",
            model_key="blank_cloud",
        )

        with patch.object(
            translation_fallback,
            "list_translation_models",
            return_value=[_option("blank_cloud"), _option("fake_local")],
        ):
            import asyncio

            result = asyncio.run(
                run_cached_translation(
                    request,
                    cache=CacheManager(
                        ttl_seconds=60, max_entries=8, bbox_tolerance_px=2
                    ),
                    resolve_engine=lambda model_key=None: engines[
                        (model_key or "").strip()
                    ],
                    store=self.store,
                )
            )

        self.assertEqual(blank_cloud.received_texts, ["왔다"])
        self.assertEqual(local.received_texts, ["왔다"])
        self.assertEqual(result.records[0]["translated_text"], "sunbae tr[왔다]")
        self.assertEqual(result.records[0]["translator_model_key"], "fake_local")


if __name__ == "__main__":
    unittest.main()
