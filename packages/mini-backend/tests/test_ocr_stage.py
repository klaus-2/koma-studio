"""run_cached_ocr seam tests — inject engines/cache, patch only the
recognize/enrich collaborators."""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from PIL import Image  # noqa: E402

from core.config import MiniBackendConfig  # noqa: E402
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult  # noqa: E402
from pipelines.ocr_stage import (  # noqa: E402
    CachedOcrRequest,
    run_cached_ocr,
)
from pipelines.batch.records import OCRSeed  # noqa: E402
from pipelines.ocr_region_dedup import get_ocr_region_dedup_cache  # noqa: E402
from pipelines.stage_store import StageStore  # noqa: E402
from utils.resolution_policy import (  # noqa: E402
    StageResolutionPlan,
    stage_resolution_plan,
)


class _FakeEngine:
    def __init__(self, key: str = "fake-ocr") -> None:
        self.key = key


class _FakeCache:
    """Records the stage's cache interactions; pre-seeds cached hits.

    ``remember=False`` records writes without serving them again, isolating
    the dedup layer from the page cache on repeat runs.
    """

    def __init__(
        self,
        cached_by_id: dict[str, dict] | None = None,
        *,
        remember: bool = True,
    ) -> None:
        self.cached_by_id = cached_by_id or {}
        self.remember = remember
        self.cache_calls: list[list[dict]] = []
        self.built_keys: list[dict] = []

    def build_ocr_cache_key(self, **kwargs: object) -> str:
        self.built_keys.append(kwargs)
        return f"cache-key-{len(self.built_keys)}"

    def get_cached_ocr_for_regions(self, cache_key: str, seeds: tuple[OCRSeed, ...]):
        _ = cache_key
        missing = [seed for seed in seeds if seed["id"] not in self.cached_by_id]
        return dict(self.cached_by_id), missing

    def cache_ocr_results(self, cache_key: str, records: list[dict]) -> int:
        _ = cache_key
        self.cache_calls.append([dict(record) for record in records])
        if self.remember:
            for record in records:
                self.cached_by_id[record["id"]] = dict(record)
        return len(records)


def _seed(seed_id: str) -> OCRSeed:
    return OCRSeed(
        id=seed_id,
        bbox=[0, 0, 10, 10],
        source="model",
        detector_model_key="det",
    )


def _request(seeds: tuple[OCRSeed, ...], cache: _FakeCache) -> CachedOcrRequest:
    return CachedOcrRequest(
        image=object(),  # only forwarded to the patched collaborators
        image_bytes=b"img",
        language="en",
        model_key=None,
        has_gpu=False,
        seeds=seeds,
    )


def _mark_enriched(record: dict) -> dict:
    return {**record, "foreground_gradient": None}


class _DedupIsolatedTestCase(unittest.IsolatedAsyncioTestCase):
    """Resets the process-wide dedup singleton around each test method."""

    def setUp(self) -> None:
        get_ocr_region_dedup_cache.cache_clear()

    def tearDown(self) -> None:
        get_ocr_region_dedup_cache.cache_clear()


class RunCachedOcrTests(_DedupIsolatedTestCase):
    async def test_cached_hit_skips_recognition_and_caching(self) -> None:
        cached = {
            "r1": {
                "id": "r1",
                "bbox": [0, 0, 10, 10],
                "text": "hi",
                "score": 1.0,
                "source": "model",
                "detector_model_key": "det",
                "ocr_model_key": "old-ocr",
                "foreground_gradient": None,
            }
        }
        cache = _FakeCache(cached_by_id=cached)

        async def _fail_recognize(**kwargs: object) -> list[OCRTextResult]:
            raise AssertionError("recognize must not run on a full cache hit")

        with (
            patch("pipelines.ocr_stage.recognize_with_fallbacks", _fail_recognize),
            patch(
                "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
                lambda image, record: _mark_enriched(record),
            ),
        ):
            result = await run_cached_ocr(
                _request((_seed("r1"),), cache), cache=cache, resolve_engine=lambda **_: _FakeEngine()
            )

        self.assertEqual(result.engine_key, "fake-ocr")
        self.assertEqual([record["id"] for record in result.records], ["r1"])
        self.assertEqual(cache.cache_calls, [])

    async def test_fresh_run_recognizes_missing_and_caches(self) -> None:
        cache = _FakeCache()
        recognized: list[list[str]] = []

        async def _fake_recognize(**kwargs: object) -> list[OCRTextResult]:
            regions = kwargs["regions"]
            recognized.append([region.id for region in regions])
            return [
                OCRTextResult(
                    id=region.id,
                    bbox=(0, 0, 10, 10),
                    text=f"text-{region.id}",
                    score=0.9,
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    model_key="fake-ocr",
                )
                for region in regions
            ]

        with (
            patch("pipelines.ocr_stage.recognize_with_fallbacks", _fake_recognize),
            patch(
                "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
                lambda image, record: _mark_enriched(record),
            ),
        ):
            result = await run_cached_ocr(
                _request((_seed("r1"), _seed("r2")), cache),
                cache=cache,
                resolve_engine=lambda **_: _FakeEngine(),
            )

        self.assertEqual(recognized, [["r1", "r2"]])
        self.assertEqual(
            [record["text"] for record in result.records], ["text-r1", "text-r2"]
        )
        self.assertEqual(result.engine_key, "fake-ocr")
        self.assertEqual(len(cache.cache_calls), 1)
        self.assertEqual([record["id"] for record in cache.cache_calls[0]], ["r1", "r2"])

    async def test_merge_falls_back_to_seed_record_for_unknown_ids(self) -> None:
        cache = _FakeCache()

        async def _recognize_only_r1(**kwargs: object) -> list[OCRTextResult]:
            regions = kwargs["regions"]
            return [
                OCRTextResult(
                    id=region.id,
                    bbox=(0, 0, 10, 10),
                    text=f"text-{region.id}",
                    score=0.9,
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    model_key="fake-ocr",
                )
                for region in regions
                if region.id == "r1"
            ]

        with (
            patch("pipelines.ocr_stage.recognize_with_fallbacks", _recognize_only_r1),
            patch(
                "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
                lambda image, record: _mark_enriched(record),
            ),
        ):
            result = await run_cached_ocr(
                _request((_seed("r1"), _seed("ghost")), cache),
                cache=cache,
                resolve_engine=lambda **_: _FakeEngine(),
            )

        by_id = {record["id"]: record for record in result.records}
        self.assertEqual(by_id["r1"]["text"], "text-r1")
        self.assertEqual(by_id["ghost"]["text"], "")
        self.assertEqual(by_id["ghost"]["ocr_model_key"], "fake-ocr")
        # Empty merge fallbacks still go through the enricher.
        self.assertIn("foreground_gradient", by_id["ghost"])

    async def test_merge_guard_only_enriches_records_without_gradient(self) -> None:
        cached = {
            "with-gradient": {
                "id": "with-gradient",
                "bbox": [0, 0, 10, 10],
                "text": "a",
                "score": 1.0,
                "source": "model",
                "detector_model_key": "det",
                "ocr_model_key": "old-ocr",
                "foreground_gradient": {"start_rgb": [0, 0, 0], "end_rgb": [9, 9, 9], "angle_degrees": 0.0},
            },
            "stale": {
                "id": "stale",
                "bbox": [0, 0, 10, 10],
                "text": "b",
                "score": 1.0,
                "source": "model",
                "detector_model_key": "det",
                "ocr_model_key": "old-ocr",
            },
        }
        cache = _FakeCache(cached_by_id=cached)
        enrich_calls: list[str] = []

        def _fake_enrich(image: object, record: dict) -> dict:
            _ = image
            enrich_calls.append(record["id"])
            return _mark_enriched(record)

        async def _fail_recognize(**kwargs: object) -> list[OCRTextResult]:
            raise AssertionError("recognize must not run when everything is cached")

        with (
            patch("pipelines.ocr_stage.recognize_with_fallbacks", _fail_recognize),
            patch("pipelines.ocr_stage.enrich_ocr_record_with_gradient", _fake_enrich),
        ):
            result = await run_cached_ocr(
                _request((_seed("with-gradient"), _seed("stale")), cache),
                cache=cache,
                resolve_engine=lambda **_: _FakeEngine(),
            )

        by_id = {record["id"]: record for record in result.records}
        self.assertEqual(by_id["with-gradient"]["foreground_gradient"]["start_rgb"], [0, 0, 0])
        self.assertIsNone(by_id["stale"]["foreground_gradient"])
        self.assertEqual(enrich_calls, ["stale"])

    async def test_ocr_finished_log_event_survives_with_device_info(self) -> None:
        cache = _FakeCache()

        async def _fail_recognize(**kwargs: object) -> list[OCRTextResult]:
            return []

        request = CachedOcrRequest(
            image=object(),
            image_bytes=b"img",
            language="en",
            model_key=None,
            has_gpu=False,
            seeds=(),
            device_info=type("DeviceInfoStub", (), {"name": "cpu-test"})(),
        )
        with (
            patch("pipelines.ocr_stage.recognize_with_fallbacks", _fail_recognize),
            patch(
                "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
                lambda image, record: _mark_enriched(record),
            ),
            self.assertLogs("pipelines.ocr_stage", level="INFO") as logs,
        ):
            await run_cached_ocr(
                request, cache=cache, resolve_engine=lambda **_: _FakeEngine()
            )

        self.assertTrue(any("ocr finished" in message for message in logs.output))
        # `extra` fields ride on the LogRecord (structured formatters render
        # them); the default formatter only shows the event name.
        record = next(r for r in logs.records if r.getMessage() == "ocr finished")
        self.assertEqual(record.engine, "fake-ocr")
        self.assertEqual(record.device, "cpu-test")
        self.assertEqual(record.fresh, 0)
        self.assertEqual(record.cached, 0)


class _CountingEngine(BaseOCR):
    """Real fallback path runs against it; records each batch's region ids."""

    def __init__(self, key: str = "fake-ocr") -> None:
        self.key = key
        self.batches: list[list[str]] = []

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "en",
    ) -> list[OCRTextResult]:
        _ = image, language
        self.batches.append([region.id for region in regions])
        return [
            OCRTextResult(
                id=region.id,
                bbox=region.bbox,
                text=f"text-{region.id}",
                score=0.9,
                source=region.source,
                detector_model_key=region.detector_model_key,
                model_key=self.key,
            )
            for region in regions
        ]


def _seed_at(seed_id: str, bbox: list[int]) -> OCRSeed:
    return OCRSeed(id=seed_id, bbox=bbox, source="model", detector_model_key="det")


def _pixel_request(
    seeds: tuple[OCRSeed, ...],
    cache: _FakeCache,
    *,
    image_bytes: bytes = b"img",
    fill: tuple[int, int, int] = (200, 200, 200),
) -> CachedOcrRequest:
    _ = cache
    return CachedOcrRequest(
        # Uniform fill: any two same-sized crops hash identically.
        image=Image.new("RGB", (32, 32), fill),
        image_bytes=image_bytes,
        language="en",
        model_key=None,
        has_gpu=False,
        seeds=seeds,
    )


class DedupReuseTests(_DedupIsolatedTestCase):
    async def test_same_crop_twice_in_one_page_runs_engine_once(self) -> None:
        cache = _FakeCache()
        engine = _CountingEngine()
        seeds = (_seed_at("r1", [0, 0, 10, 10]), _seed_at("r2", [4, 4, 14, 14]))
        with patch(
            "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
            lambda image, record: _mark_enriched(record),
        ):
            result = await run_cached_ocr(
                _pixel_request(seeds, cache),
                cache=cache,
                resolve_engine=lambda **_: engine,
            )

        self.assertEqual(engine.batches, [["r1"]])
        by_id = {record["id"]: record for record in result.records}
        self.assertEqual(by_id["r1"]["bbox"], [0, 0, 10, 10])
        self.assertEqual(by_id["r2"]["bbox"], [4, 4, 14, 14])
        self.assertEqual(by_id["r1"]["text"], "text-r1")
        self.assertEqual(by_id["r2"]["text"], "text-r1")
        stats = get_ocr_region_dedup_cache().stats()
        self.assertEqual(stats["entries"], 1)
        self.assertEqual(stats["misses"], 1)

    async def test_second_call_missing_set_shrinks_via_dedup(self) -> None:
        cache = _FakeCache(remember=False)
        engine = _CountingEngine()
        seeds = (_seed_at("r1", [0, 0, 10, 10]), _seed_at("r2", [4, 4, 14, 14]))
        with patch(
            "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
            lambda image, record: _mark_enriched(record),
        ):
            await run_cached_ocr(
                _pixel_request(seeds, cache, image_bytes=b"img-1"),
                cache=cache,
                resolve_engine=lambda **_: engine,
            )
            self.assertEqual(engine.batches, [["r1"]])
            result = await run_cached_ocr(
                _pixel_request(seeds, cache, image_bytes=b"img-2"),
                cache=cache,
                resolve_engine=lambda **_: engine,
            )

        self.assertEqual(engine.batches, [["r1"]])
        by_id = {record["id"]: record for record in result.records}
        self.assertEqual(by_id["r1"]["text"], "text-r1")
        self.assertEqual(by_id["r2"]["text"], "text-r1")
        self.assertEqual(by_id["r1"]["bbox"], [0, 0, 10, 10])
        self.assertEqual(by_id["r2"]["bbox"], [4, 4, 14, 14])
        self.assertEqual(len(cache.cache_calls[-1]), 2)
        stats = get_ocr_region_dedup_cache().stats()
        self.assertEqual(stats["hits"], 1)
        self.assertEqual(stats["misses"], 1)

    async def test_blank_text_records_are_not_stored(self) -> None:
        cache = _FakeCache()

        async def _blank_recognize(**kwargs: object) -> list[OCRTextResult]:
            regions = kwargs["regions"]
            return [
                OCRTextResult(
                    id=region.id,
                    bbox=region.bbox,
                    text="",
                    score=0.0,
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    model_key="fake-ocr",
                )
                for region in regions
            ]

        with (
            patch("pipelines.ocr_stage.recognize_with_fallbacks", _blank_recognize),
            patch(
                "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
                lambda image, record: _mark_enriched(record),
            ),
        ):
            await run_cached_ocr(
                _pixel_request((_seed_at("r1", [0, 0, 10, 10]),), cache),
                cache=cache,
                resolve_engine=lambda **_: _FakeEngine(),
            )

        self.assertEqual(get_ocr_region_dedup_cache().stats()["entries"], 0)

    async def test_out_of_bounds_bbox_shares_clipped_crop_group(self) -> None:
        cache = _FakeCache()
        engine = _CountingEngine()
        seeds = (
            _seed_at("r1", [0, 0, 10, 10]),
            _seed_at("r2", [-10, -10, 10, 10]),
        )
        with patch(
            "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
            lambda image, record: _mark_enriched(record),
        ):
            result = await run_cached_ocr(
                _pixel_request(seeds, cache),
                cache=cache,
                resolve_engine=lambda **_: engine,
            )

        self.assertEqual(engine.batches, [["r1"]])
        by_id = {record["id"]: record for record in result.records}
        self.assertEqual(by_id["r2"]["text"], "text-r1")
        self.assertEqual(by_id["r2"]["bbox"], [-10, -10, 10, 10])

    async def test_dedup_hit_never_carries_another_region_gradient(self) -> None:
        cache = _FakeCache(remember=False)
        engine = _CountingEngine()

        def _color_enrich(image: Image.Image, record: dict) -> dict:
            r, g, b = image.convert("RGB").getpixel((0, 0))
            return {
                **record,
                "foreground_gradient": {
                    "start_rgb": [r, g, b],
                    "end_rgb": [r, g, b],
                    "angle_degrees": 0.0,
                },
            }

        seeds = (_seed_at("r1", [0, 0, 10, 10]),)
        # Pure red and (0, 130, 0) grayscale to the same luminance: same dedup
        # hash, different chroma.
        with patch(
            "pipelines.ocr_stage.enrich_ocr_record_with_gradient", _color_enrich
        ):
            await run_cached_ocr(
                _pixel_request(seeds, cache, image_bytes=b"img-red", fill=(255, 0, 0)),
                cache=cache,
                resolve_engine=lambda **_: engine,
            )
            result = await run_cached_ocr(
                _pixel_request(seeds, cache, image_bytes=b"img-green", fill=(0, 130, 0)),
                cache=cache,
                resolve_engine=lambda **_: engine,
            )

        self.assertEqual(engine.batches, [["r1"]])
        by_id = {record["id"]: record for record in result.records}
        gradient = by_id["r1"]["foreground_gradient"]
        self.assertEqual(gradient["start_rgb"], [0, 130, 0])
        self.assertEqual(gradient["end_rgb"], [0, 130, 0])
        stats = get_ocr_region_dedup_cache().stats()
        self.assertEqual(stats["hits"], 1)
        self.assertEqual(stats["misses"], 1)


type _EngineBatch = tuple[tuple[int, int], list[tuple[int, int, int, int]]]


def _policy_config(*, enabled: bool, megapixels: float) -> MiniBackendConfig:
    return MiniBackendConfig(
        environment="test",
        default_detection_model="det",
        detection_conf_threshold=0.5,
        detection_nms_threshold=0.5,
        detection_input_size=1024,
        pipeline_cache_ttl_seconds=1800,
        pipeline_cache_max_entries=64,
        pipeline_cache_bbox_tolerance_px=8.0,
        batch_default_concurrency=2,
        batch_max_concurrency=4,
        batch_max_images=8,
        engine_idle_timeout_seconds=0,
        working_resolution_megapixels=megapixels,
        working_resolution_ocr_clean_enabled=enabled,
    )


def _large_request(
    seeds: tuple[OCRSeed, ...], cache: _FakeCache, page: Image.Image
) -> CachedOcrRequest:
    _ = cache
    return CachedOcrRequest(
        image=page,
        image_bytes=b"img",
        language="en",
        model_key=None,
        has_gpu=False,
        seeds=seeds,
    )


def _expected_working_bbox(
    bbox: list[int], plan: StageResolutionPlan
) -> tuple[int, int, int, int]:
    x1, y1, x2, y2 = bbox
    return (
        min(plan.working_width, max(0, round(x1 * plan.scale_x))),
        min(plan.working_height, max(0, round(y1 * plan.scale_y))),
        min(plan.working_width, max(0, round(x2 * plan.scale_x))),
        min(plan.working_height, max(0, round(y2 * plan.scale_y))),
    )


class WorkingResolutionOCRTests(_DedupIsolatedTestCase):
    PAGE_SIZE = (4600, 8000)

    def _page(self) -> Image.Image:
        page = Image.new("RGB", self.PAGE_SIZE, (200, 200, 200))
        page.paste((40, 40, 40), (0, 0, 500, 500))
        return page

    def _seeds(self) -> tuple[OCRSeed, ...]:
        return (
            _seed_at("r1", [0, 0, 2000, 3000]),
            _seed_at("r2", [1000, 2000, 3000, 5000]),
        )

    async def _run_arm(
        self,
        *,
        enabled: bool,
        page: Image.Image,
        seeds: tuple[OCRSeed, ...],
        cache: _FakeCache,
        batches: list[_EngineBatch],
        store_dir: Path,
    ) -> CachedOcrResult:
        config = _policy_config(enabled=enabled, megapixels=24.0)
        arm_store = StageStore(store_dir / "stage-store.sqlite3")

        def _resolve_store() -> StageStore:
            return arm_store

        async def _recognize(**kwargs: object) -> list[OCRTextResult]:
            image = kwargs["image"]
            assert isinstance(image, Image.Image)
            regions = kwargs["regions"]
            batches.append((image.size, [region.bbox for region in regions]))
            return [
                OCRTextResult(
                    id=region.id,
                    bbox=region.bbox,
                    text=f"text-{region.id}",
                    score=0.9,
                    source=region.source,
                    detector_model_key=region.detector_model_key,
                    model_key="fake-ocr",
                )
                for region in regions
            ]

        try:
            with (
                patch("pipelines.ocr_stage.get_config", lambda: config),
                patch("pipelines.ocr_stage.recognize_with_fallbacks", _recognize),
                patch(
                    "pipelines.ocr_stage.enrich_ocr_record_with_gradient",
                    lambda image, record: _mark_enriched(record),
                ),
                patch("pipelines.ocr_stage.get_stage_store", _resolve_store),
            ):
                return await run_cached_ocr(
                    _large_request(seeds, cache, page),
                    cache=cache,
                    resolve_engine=lambda **_: _FakeEngine(),
                )
        finally:
            arm_store.close()

    async def test_flag_on_downscales_engine_input_keeps_original_records(
        self,
    ) -> None:
        page = self._page()
        seeds = self._seeds()
        plan = stage_resolution_plan("ocr", *self.PAGE_SIZE, 24.0)
        self.assertTrue(plan.downscaled)

        on_cache = _FakeCache()
        on_batches: list[_EngineBatch] = []
        with tempfile.TemporaryDirectory() as tmp:
            on_result = await self._run_arm(
                enabled=True,
                page=page,
                seeds=seeds,
                cache=on_cache,
                batches=on_batches,
                store_dir=Path(tmp) / "on",
            )
        self.assertEqual(on_batches[0][0], (plan.working_width, plan.working_height))
        self.assertEqual(
            on_batches[0][1],
            [_expected_working_bbox(list(seed["bbox"]), plan) for seed in seeds],
        )

        get_ocr_region_dedup_cache.cache_clear()

        off_cache = _FakeCache()
        off_batches: list[_EngineBatch] = []
        with tempfile.TemporaryDirectory() as tmp:
            off_result = await self._run_arm(
                enabled=False,
                page=page,
                seeds=seeds,
                cache=off_cache,
                batches=off_batches,
                store_dir=Path(tmp) / "off",
            )
        self.assertEqual(off_batches[0][0], self.PAGE_SIZE)
        self.assertEqual(off_batches[0][1], [tuple(seed["bbox"]) for seed in seeds])

        off_by_id = {record["id"]: record for record in off_result.records}
        for record in on_result.records:
            baseline = off_by_id[record["id"]]
            for got, want in zip(record["bbox"], baseline["bbox"]):
                self.assertLessEqual(abs(got - want), 1)
            self.assertEqual(record["text"], baseline["text"])
            self.assertEqual(record["score"], baseline["score"])
        # The policy rides in the key: same MP target, toggled enabled flag.
        self.assertEqual(
            on_cache.built_keys[0]["working_mp"],
            off_cache.built_keys[0]["working_mp"],
        )
        self.assertNotEqual(
            on_cache.built_keys[0]["ocr_clean_enabled"],
            off_cache.built_keys[0]["ocr_clean_enabled"],
        )
        self.assertEqual(len(on_cache.cache_calls), 1)
        for cached in on_cache.cache_calls[0]:
            baseline = off_by_id[cached["id"]]
            for got, want in zip(cached["bbox"], baseline["bbox"]):
                self.assertLessEqual(abs(got - want), 1)

    async def test_flag_off_keeps_full_resolution_path(self) -> None:
        page = self._page()
        seeds = self._seeds()
        cache = _FakeCache()
        batches: list[_EngineBatch] = []
        with tempfile.TemporaryDirectory() as tmp:
            result = await self._run_arm(
                enabled=False,
                page=page,
                seeds=seeds,
                cache=cache,
                batches=batches,
                store_dir=Path(tmp) / "off",
            )

        self.assertEqual(batches[0][0], self.PAGE_SIZE)
        self.assertEqual(batches[0][1], [tuple(seed["bbox"]) for seed in seeds])
        by_id = {record["id"]: record for record in result.records}
        for seed in seeds:
            self.assertEqual(by_id[seed["id"]]["bbox"], seed["bbox"])


class HibiSeedDiscoveryTests(_DedupIsolatedTestCase):
    async def test_explicit_seeds_are_preserved_without_calling_discovery(self) -> None:
        from pipelines.detection_seeds import resolve_ocr_seeds

        explicit = (_seed_at("manual-1", [10, 10, 90, 40]),)
        detect_called = False
        bubble_called = False
        structured_called = False

        async def _unexpected_detect(*_args: object, **_kwargs: object) -> list[OCRSeed]:
            nonlocal detect_called
            detect_called = True
            return []

        def _unexpected_bubbles(*_args: object, **_kwargs: object) -> list[OCRSeed]:
            nonlocal bubble_called
            bubble_called = True
            return []

        async def _unexpected_structured(*_args: object, **_kwargs: object) -> list[object]:
            nonlocal structured_called
            structured_called = True
            return []

        with (
            patch("pipelines.detection_seeds.hibi_bubble_seeds", side_effect=_unexpected_bubbles),
            patch(
                "pipelines.detection_seeds.discover_structured_page_lines",
                side_effect=_unexpected_structured,
            ),
        ):
            resolved = await resolve_ocr_seeds(
                Image.new("RGB", (200, 200), (255, 255, 255)),
                model_key="hibi_global",
                language="auto",
                has_gpu=False,
                default_detection_model="det",
                explicit_seeds=explicit,
                detect_fn=_unexpected_detect,
            )

        self.assertEqual(resolved, list(explicit))
        self.assertFalse(detect_called)
        self.assertFalse(bubble_called)
        self.assertFalse(structured_called)

    async def test_only_hibi_global_recovers_empty_detector_with_bubbles_then_structured_lines(
        self,
    ) -> None:
        from models.ocr.hibi_geometry import HibiLine
        from pipelines.detection_seeds import resolve_ocr_seeds

        # Non-blank page (contains dark text-like stroke so blank-page guard does not trip)
        page = Image.new("RGB", (300, 200), (255, 255, 255))
        page.paste((20, 20, 20), (30, 40, 150, 70))

        detect_calls = 0

        async def _empty_detect(*_args: object, **_kwargs: object) -> list[OCRSeed]:
            nonlocal detect_calls
            detect_calls += 1
            return []

        # 1. Legacy model keeps empty result without invoking Hibi discovery.
        with (
            patch(
                "pipelines.detection_seeds.hibi_bubble_seeds",
                side_effect=AssertionError("legacy model must not run hibi bubbles"),
            ),
            patch(
                "pipelines.detection_seeds.discover_structured_page_lines",
                side_effect=AssertionError("legacy model must not run structured discovery"),
            ),
        ):
            legacy = await resolve_ocr_seeds(
                page,
                model_key="manga_ocr",
                language="ja",
                has_gpu=False,
                default_detection_model="det",
                detect_fn=_empty_detect,
            )
        self.assertEqual(legacy, [])
        self.assertEqual(detect_calls, 1)

        # 2. hibi_global with detector_already_ran=True skips re-running detector,
        # falls through empty bubbles to real structured lines and groups orphan lines.
        orphan_lines = [
            HibiLine("Não acredito", (30, 40, 140, 56)),
            HibiLine("que você veio!", (32, 58, 148, 72)),
        ]
        with (
            patch("pipelines.detection_seeds.hibi_bubble_seeds", return_value=[]),
            patch(
                "pipelines.detection_seeds.discover_structured_page_lines",
                return_value=orphan_lines,
            ),
        ):
            recovered = await resolve_ocr_seeds(
                page,
                model_key="hibi_global",
                language="auto",
                has_gpu=False,
                default_detection_model="det",
                detector_already_ran=True,
                detect_fn=_empty_detect,
            )
        self.assertEqual(detect_calls, 1)  # detector was NOT called a second time
        self.assertEqual(len(recovered), 1)
        self.assertEqual(recovered[0]["id"], "hibi-text-30-40-148-72")
        self.assertEqual(recovered[0]["detector_model_key"], "hibi_global")

        # 3. Blank white page returns empty seeds (never fabricates a full-page box).
        blank = Image.new("RGB", (300, 200), (255, 255, 255))
        blank_seeds = await resolve_ocr_seeds(
            blank,
            model_key="hibi_global",
            language="auto",
            has_gpu=False,
            default_detection_model="det",
            detector_already_ran=True,
        )
        self.assertEqual(blank_seeds, [])

    async def test_detector_error_propagates_without_hibi_fallback_and_cancellation_stops(
        self,
    ) -> None:
        import asyncio
        from core.cancellation import ExecutionCancelledError
        from pipelines.detection_seeds import resolve_ocr_seeds

        page = Image.new("RGB", (200, 200), (255, 255, 255))
        page.paste((10, 10, 10), (20, 20, 80, 60))

        async def _broken_detect(*_args: object, **_kwargs: object) -> list[OCRSeed]:
            raise RuntimeError("detector crashed")

        with (
            patch(
                "pipelines.detection_seeds.hibi_bubble_seeds",
                side_effect=AssertionError("must not fall back after detector failure"),
            ),
            self.assertRaisesRegex(RuntimeError, "detector crashed"),
        ):
            await resolve_ocr_seeds(
                page,
                model_key="hibi_global",
                language="auto",
                has_gpu=False,
                default_detection_model="det",
                detect_fn=_broken_detect,
            )

        cancelled = asyncio.Event()
        cancelled.set()
        with self.assertRaises(ExecutionCancelledError):
            await resolve_ocr_seeds(
                page,
                model_key="hibi_global",
                language="auto",
                has_gpu=False,
                default_detection_model="det",
                detector_already_ran=True,
                cancellation_event=cancelled,
            )

    async def test_cached_hibi_global_auto_run_recovers_detected_languages_on_cache_hit(
        self,
    ) -> None:
        cached = {
            "hibi-text-10-10-100-40": {
                "id": "hibi-text-10-10-100-40",
                "bbox": [10, 10, 100, 40],
                "text": "Não acredito que você está aqui!",
                "score": 0.94,
                "source": "model",
                "detector_model_key": "hibi_global",
                "ocr_model_key": "paddleocr_latin_v5",
                "foreground_gradient": None,
            }
        }
        cache = _FakeCache(cached_by_id=cached)
        seed = OCRSeed(
            id="hibi-text-10-10-100-40",
            bbox=[10, 10, 100, 40],
            source="model",
            detector_model_key="hibi_global",
        )
        request = CachedOcrRequest(
            image=Image.new("RGB", (200, 100), (255, 255, 255)),
            image_bytes=b"cached-hibi-auto",
            language="auto",
            model_key="hibi_global",
            has_gpu=False,
            seeds=(seed,),
        )
        result = await run_cached_ocr(
            request,
            cache=cache,
            resolve_engine=lambda **_: _FakeEngine(key="hibi_global"),
        )
        self.assertEqual(result.engine_key, "hibi_global")
        self.assertEqual(result.detected_languages, {"hibi-text-10-10-100-40": "pt-br"})


if __name__ == "__main__":
    unittest.main()
