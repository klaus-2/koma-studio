"""OCR disk-cache persistence: restart round-trips through the StageStore,
bbox re-matching from disk rows, merge atomicity, and the clear() doctrine.

Engine/cache fakes mirror ``tests/test_ocr_stage.py``; store-level cases
mirror ``tests/test_stage_store.py``.
"""

from __future__ import annotations

import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from itertools import count
from pathlib import Path

import pytest
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.config import get_config  # noqa: E402
from models.ocr.base_ocr import OCRTextResult  # noqa: E402
from pipelines import stage_store as stage_store_module  # noqa: E402
from pipelines.cache_manager import (  # noqa: E402
    CacheManager,
    match_ocr_blocks,
)
from pipelines.ocr_region_dedup import get_ocr_region_dedup_cache  # noqa: E402
from pipelines.ocr_stage import (  # noqa: E402
    CachedOcrRequest,
    run_cached_ocr,
)
from pipelines.batch.records import OCRSeed  # noqa: E402
from pipelines.stage_store import StageStore  # noqa: E402

_IMAGE_BYTES = b"ocr-persistence-image-bytes"


class _FakeEngine:
    def __init__(self, key: str = "fake-ocr") -> None:
        self.key = key


def _seed(seed_id: str, bbox: list[int]) -> OCRSeed:
    return OCRSeed(
        id=seed_id,
        bbox=bbox,
        source="model",
        detector_model_key="det",
    )


def _seeds() -> tuple[OCRSeed, ...]:
    return (_seed("r1", [0, 0, 10, 10]), _seed("r2", [20, 20, 30, 30]))


def _page() -> Image.Image:
    image = Image.new("RGB", (64, 64), "white")
    image.paste((30, 30, 30), (0, 0, 10, 10))
    return image


def _request() -> CachedOcrRequest:
    return CachedOcrRequest(
        image=_page(),
        image_bytes=_IMAGE_BYTES,
        language="en",
        model_key=None,
        has_gpu=False,
        seeds=_seeds(),
    )


def _new_cache() -> CacheManager:
    return CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5.0)


def _config_key(cache: CacheManager) -> str:
    # Mirror run_cached_ocr: the key carries the working-resolution policy.
    config = get_config()
    return cache.build_ocr_cache_key(
        image_bytes=_IMAGE_BYTES,
        language="en",
        model_key="fake-ocr",
        working_mp=config.working_resolution_megapixels,
        ocr_clean_enabled=config.working_resolution_ocr_clean_enabled,
    )


def _patch_collaborators(
    monkeypatch: pytest.MonkeyPatch, recognize_calls: list[list[str]]
) -> None:
    from pipelines import ocr_stage as ocr_stage_module

    async def _fake_recognize(**kwargs: object) -> list[OCRTextResult]:
        regions = kwargs["regions"]
        recognize_calls.append([region.id for region in regions])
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

    def _mark_enriched(image: Image.Image, record: dict[str, object]) -> dict[str, object]:
        _ = image
        return {**record, "foreground_gradient": None}

    monkeypatch.setattr(ocr_stage_module, "recognize_with_fallbacks", _fake_recognize)
    monkeypatch.setattr(
        ocr_stage_module, "enrich_ocr_record_with_gradient", _mark_enriched
    )


def _fresh_singleton(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("KOMA_APP_DATA_DIR", str(tmp_path))
    stage_store_module.get_stage_store.cache_clear()
    get_ocr_region_dedup_cache.cache_clear()


def _store(tmp_path: Path) -> StageStore:
    return StageStore(tmp_path / "stage-store.sqlite3")


@pytest.mark.anyio
async def test_restart_round_trip_resolves_from_disk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fresh_singleton(monkeypatch, tmp_path)
    recognize_calls: list[list[str]] = []
    _patch_collaborators(monkeypatch, recognize_calls)
    request = _request()

    first = await run_cached_ocr(
        request, cache=_new_cache(), resolve_engine=lambda **_: _FakeEngine()
    )
    assert recognize_calls == [["r1", "r2"]]

    # Force a NEW store/cache-manager view: reopen the sqlite file and drop
    # the in-memory cache — the actual "survives restart" property.
    stage_store_module.get_stage_store.cache_clear()
    get_ocr_region_dedup_cache.cache_clear()
    second = await run_cached_ocr(
        request, cache=_new_cache(), resolve_engine=lambda **_: _FakeEngine()
    )
    assert recognize_calls == [["r1", "r2"]]  # recognition never re-ran
    assert list(second.records) == list(first.records)


@pytest.mark.anyio
async def test_disk_rematch_within_and_beyond_tolerance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fresh_singleton(monkeypatch, tmp_path)
    recognize_calls: list[list[str]] = []
    _patch_collaborators(monkeypatch, recognize_calls)

    await run_cached_ocr(
        _request(), cache=_new_cache(), resolve_engine=lambda **_: _FakeEngine()
    )
    stage_store_module.get_stage_store.cache_clear()
    get_ocr_region_dedup_cache.cache_clear()

    # Shift within the 5 px tolerance: disk hit, no recognition.
    shifted = CachedOcrRequest(
        image=_page(),
        image_bytes=_IMAGE_BYTES,
        language="en",
        model_key=None,
        has_gpu=False,
        seeds=(_seed("r1", [3, 0, 10, 10]),),
    )
    hit = await run_cached_ocr(
        shifted, cache=_new_cache(), resolve_engine=lambda **_: _FakeEngine()
    )
    assert recognize_calls == [["r1", "r2"]]
    assert hit.records[0]["id"] == "r1"
    assert hit.records[0]["text"] == "text-r1"
    assert hit.records[0]["bbox"] == [3, 0, 10, 10]

    # Shift beyond tolerance: miss, recognition runs for the seed.
    far = CachedOcrRequest(
        image=_page(),
        image_bytes=_IMAGE_BYTES,
        language="en",
        model_key=None,
        has_gpu=False,
        seeds=(_seed("r1", [40, 40, 55, 55]),),
    )
    miss = await run_cached_ocr(
        far, cache=_new_cache(), resolve_engine=lambda **_: _FakeEngine()
    )
    assert recognize_calls == [["r1", "r2"], ["r1"]]
    assert miss.records[0]["text"] == "text-r1"


def test_matcher_equidistant_blocks_are_ambiguous() -> None:
    blocks: dict[str, dict[str, object]] = {
        "8_10_30_30": {
            "id": "a",
            "bbox": [8, 10, 30, 30],
            "text": "left",
            "score": 0.9,
            "source": "model",
            "detector_model_key": "det",
            "ocr_model_key": "fake-ocr",
        },
        "12_10_30_30": {
            "id": "b",
            "bbox": [12, 10, 30, 30],
            "text": "right",
            "score": 0.9,
            "source": "model",
            "detector_model_key": "det",
            "ocr_model_key": "fake-ocr",
        },
    }
    seeds = [_seed("r1", [10, 10, 30, 30])]
    hits, misses = match_ocr_blocks(blocks, seeds, bbox_tolerance_px=5.0)
    assert hits == {}
    assert misses == seeds


@pytest.mark.anyio
async def test_blank_text_rows_never_reach_disk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fresh_singleton(monkeypatch, tmp_path)
    from pipelines import ocr_stage as ocr_stage_module

    async def _fake_recognize(**kwargs: object) -> list[OCRTextResult]:
        regions = kwargs["regions"]
        return [
            OCRTextResult(
                id=region.id,
                bbox=region.bbox,
                text="" if region.id == "r1" else "kept",
                score=0.9,
                source=region.source,
                detector_model_key=region.detector_model_key,
                model_key="fake-ocr",
            )
            for region in regions
        ]

    def _mark_enriched(image: Image.Image, record: dict[str, object]) -> dict[str, object]:
        _ = image
        return {**record, "foreground_gradient": None}

    monkeypatch.setattr(ocr_stage_module, "recognize_with_fallbacks", _fake_recognize)
    monkeypatch.setattr(
        ocr_stage_module, "enrich_ocr_record_with_gradient", _mark_enriched
    )

    cache = _new_cache()
    await run_cached_ocr(_request(), cache=cache, resolve_engine=lambda **_: _FakeEngine())
    cache_key = _config_key(cache)
    store = stage_store_module.get_stage_store()
    try:
        blocks = store.get_ocr(cache_key)
        assert blocks is not None
        assert "0_0_10_10" not in blocks  # blank-text record excluded
        assert "20_20_30_30" in blocks
        assert blocks["20_20_30_30"]["text"] == "kept"
    finally:
        store.close()


def test_concurrent_merge_loses_no_blocks(tmp_path: Path) -> None:
    store = _store(tmp_path)
    try:
        key = "ocr::concurrent"

        def merge(index: int) -> bool:
            bbox = [index, index, index + 5, index + 5]
            return store.merge_ocr(
                key=key,
                blocks={
                    "_".join(str(v) for v in bbox): {
                        "id": f"r{index}",
                        "bbox": bbox,
                        "text": f"text-{index}",
                        "score": 0.9,
                        "source": "model",
                        "detector_model_key": "det",
                        "ocr_model_key": "fake-ocr",
                    }
                },
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            assert list(pool.map(merge, range(2))) == [True, True]

        blocks = store.get_ocr(key)
        assert blocks is not None
        assert sorted(blocks) == ["0_0_5_5", "1_1_6_6"]
    finally:
        store.close()


def test_oversize_merged_row_skipped_prior_row_preserved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stage_store_module, "_MAX_ENTRY_BYTES", 100_000)
    store = _store(tmp_path)
    try:
        key = "ocr::oversize"
        first_block = {
            "id": "r1",
            "bbox": [0, 0, 10, 10],
            "text": "first",
            "score": 0.9,
            "source": "model",
            "detector_model_key": "det",
            "ocr_model_key": "fake-ocr",
        }
        assert store.merge_ocr(key=key, blocks={"0_0_10_10": first_block}) is True

        monkeypatch.setattr(stage_store_module, "_MAX_ENTRY_BYTES", 16)
        big_block = dict(first_block, text="x" * 64)
        assert store.merge_ocr(key=key, blocks={"1_1_11_11": big_block}) is False

        blocks = store.get_ocr(key)
        assert blocks is not None
        assert list(blocks) == ["0_0_10_10"]
        assert blocks["0_0_10_10"]["text"] == "first"
    finally:
        store.close()


def test_prune_keeps_newest_rows_across_all_four_tables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tick = count(1)
    monkeypatch.setattr(stage_store_module.time, "time", lambda: float(next(tick)))
    store = _store(tmp_path)
    try:
        for index in range(3):
            store.put_segment(key=f"s{index}", records=[{"id": f"s{index}"}], engine_key="seg")
            store.put_clean(key=f"c{index}", png=b"p", model_used="aot", hd_strategy="resize")
            store.put_detect(key=f"d{index}", records=[], model_used="m")
            store.merge_ocr(
                key=f"ocr::{index}",
                blocks={
                    "0_0_1_1": {
                        "id": f"r{index}",
                        "bbox": [0, 0, 1, 1],
                        "text": "t",
                        "score": 0.9,
                        "source": "model",
                        "detector_model_key": "det",
                        "ocr_model_key": "fake-ocr",
                    }
                },
            )
        removed = store.prune(max_rows=2, max_bytes=1 << 30)
        assert removed == 4  # oldest row pruned from each rows-based table
        for getter, oldest in (
            (store.get_segment, "s0"),
            (store.get_clean, "c0"),
            (store.get_detect, "d0"),
        ):
            assert getter(oldest) is None
        assert store.get_ocr("ocr::0") is None
        assert store.get_segment("s1") is not None
        assert store.get_segment("s2") is not None
        assert store.get_clean("c1") is not None
        assert store.get_clean("c2") is not None
        assert store.get_detect("d1") is not None
        assert store.get_detect("d2") is not None
        assert store.get_ocr("ocr::1") is not None
        assert store.get_ocr("ocr::2") is not None
    finally:
        store.close()


@pytest.mark.anyio
async def test_payload_shape_tolerance_and_reenrichment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fresh_singleton(monkeypatch, tmp_path)
    from pipelines import ocr_stage as ocr_stage_module

    enrich_calls: list[str] = []

    def _mark_enriched(image: Image.Image, record: dict[str, object]) -> dict[str, object]:
        _ = image
        enrich_calls.append(str(record["id"]))
        return {**record, "foreground_gradient": None}

    async def _fail_recognize(**kwargs: object) -> list[OCRTextResult]:
        raise AssertionError("recognition must not run on a full disk hit")

    monkeypatch.setattr(ocr_stage_module, "recognize_with_fallbacks", _fail_recognize)
    monkeypatch.setattr(
        ocr_stage_module, "enrich_ocr_record_with_gradient", _mark_enriched
    )

    # A legacy-shaped disk row without foreground_gradient.
    cache_key = _config_key(_new_cache())
    store = _store(tmp_path)
    try:
        assert (
            store.merge_ocr(
                key=cache_key,
                blocks={
                    "0_0_10_10": {
                        "id": "r1",
                        "bbox": [0, 0, 10, 10],
                        "text": "text-r1",
                        "score": 0.9,
                        "source": "model",
                        "detector_model_key": "det",
                        "ocr_model_key": "fake-ocr",
                    }
                },
            )
            is True
        )
    finally:
        store.close()

    result = await run_cached_ocr(
        CachedOcrRequest(
            image=Image.new("RGB", (64, 64), "white"),
            image_bytes=_IMAGE_BYTES,
            language="en",
            model_key=None,
            has_gpu=False,
            seeds=(_seed("r1", [0, 0, 10, 10]),),
        ),
        cache=_new_cache(),
        resolve_engine=lambda **_: _FakeEngine(),
    )
    assert enrich_calls == ["r1"]  # merge() re-enriched the legacy row
    assert result.records[0]["foreground_gradient"] is None


@pytest.mark.anyio
async def test_cache_manager_clear_leaves_disk_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fresh_singleton(monkeypatch, tmp_path)
    recognize_calls: list[list[str]] = []
    _patch_collaborators(monkeypatch, recognize_calls)
    request = _request()
    cache = _new_cache()

    await run_cached_ocr(request, cache=cache, resolve_engine=lambda **_: _FakeEngine())
    cache.clear()  # memory-only: /memory/clear-caches doctrine
    store = _store(tmp_path)
    try:
        cache_key = _config_key(cache)
        assert store.get_ocr(cache_key) is not None  # disk untouched
    finally:
        store.close()

    stage_store_module.get_stage_store.cache_clear()
    again = await run_cached_ocr(
        request, cache=cache, resolve_engine=lambda **_: _FakeEngine()
    )
    assert recognize_calls == [["r1", "r2"]]  # resolved from disk, no re-run
    assert [record["text"] for record in again.records] == ["text-r1", "text-r2"]


def test_get_ocr_malformed_payload_returns_none(tmp_path: Path) -> None:
    store = _store(tmp_path)
    try:
        assert store.get_ocr("missing") is None
        store.merge_ocr(
            key="k1",
            blocks={
                "0_0_1_1": {
                    "id": "r1",
                    "bbox": [0, 0, 1, 1],
                    "text": "t",
                    "score": 0.9,
                    "source": "model",
                    "detector_model_key": "det",
                    "ocr_model_key": "fake-ocr",
                }
            },
        )
        raw = sqlite3.connect(str(tmp_path / "stage-store.sqlite3"))
        try:
            raw.execute("UPDATE ocr_cache SET payload = ? WHERE key = ?", ("not-json", "k1"))
            raw.commit()
        finally:
            raw.close()
        assert store.get_ocr("k1") is None
    finally:
        store.close()


def _count_ocr_disk_rows(tmp_path: Path) -> int:
    raw = sqlite3.connect(str(tmp_path / "stage-store.sqlite3"))
    try:
        row = raw.execute("SELECT COUNT(*) FROM ocr_cache").fetchone()
        return int(row[0]) if row else 0
    finally:
        raw.close()


@pytest.mark.anyio
async def test_hibi_global_uninstall_and_reinstall_invalidate_memory_and_disk_caches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from models.ocr import factory as ocr_factory
    from models.ocr.base_ocr import BaseOCR, OCRInputRegion
    from models.ocr.hibi_global import HIBI_GLOBAL_MODEL_ID, HibiGlobalOcrEngine
    from models.ocr.script_router import ScriptDetection

    _fresh_singleton(monkeypatch, tmp_path)
    ocr_factory.clear_ocr_cache()

    ready_set: set[str] = {"meiki_ocr"}
    orig_impl = ocr_factory._model_is_implemented

    def _fake_impl(key: str, meta: dict[str, object]) -> bool:
        if key in {ocr_factory.AUTO_KEY, HIBI_GLOBAL_MODEL_ID}:
            return orig_impl(key, meta)
        return key in ready_set

    calls: list[str] = []

    class _MeikiLeaf(BaseOCR):
        key = "meiki_ocr"

        def _recognize(
            self,
            image: Image.Image,
            regions: list[OCRInputRegion],
            language: str = "ja",
        ) -> list[OCRTextResult]:
            del image, language
            calls.append(f"call-{len(calls) + 1}")
            return [
                OCRTextResult.from_region(
                    r, text=f"こんにちは-{len(calls)}", score=0.95, model_key="meiki_ocr"
                )
                for r in regions
            ]

    def _fake_build(model_key: str, device_info: object, language: str) -> BaseOCR:
        del language
        if model_key == HIBI_GLOBAL_MODEL_ID:
            return HibiGlobalOcrEngine(
                use_gpu=False,
                resolve_engine=lambda _l, _g, _k: ("meiki_ocr", _MeikiLeaf()),
                detect_script_fn=lambda _c: ScriptDetection("japanese", "ja"),
                is_ready_fn=ocr_factory.is_ocr_model_ready,
                context_fingerprint_fn=lambda lang: ocr_factory.build_hibi_global_context_fingerprint(
                    lang, has_gpu=False
                ),
                low_vram=True,
            )
        return _MeikiLeaf()

    monkeypatch.setattr(ocr_factory, "_model_is_implemented", _fake_impl)
    monkeypatch.setattr(ocr_factory, "osd_router_runtime_ready", lambda: False)
    monkeypatch.setattr(ocr_factory, "read_model_manifest", lambda _k: None)
    monkeypatch.setattr(ocr_factory, "_build_ocr_engine", _fake_build)

    cache = _new_cache()
    request = CachedOcrRequest(
        image=_page(),
        image_bytes=b"hibi-reinstall-img",
        language="ja",
        model_key=HIBI_GLOBAL_MODEL_ID,
        has_gpu=False,
        seeds=(_seed("r1", [0, 0, 10, 10]),),
    )

    try:
        first = await run_cached_ocr(request, cache=cache)
        assert first.engine_key == HIBI_GLOBAL_MODEL_ID
        assert first.records[0]["ocr_model_key"] == "meiki_ocr"
        assert first.records[0]["text"] == "こんにちは-1"
        assert len(calls) == 1

        # Steady-state repeat hits cache without re-running leaf engine.
        steady_hit = await run_cached_ocr(request, cache=cache)
        assert steady_hit.records[0]["text"] == "こんにちは-1"
        assert len(calls) == 1

        # Simulated uninstall -> readiness drops to unavailable.
        ready_set.remove("meiki_ocr")
        opts = ocr_factory.list_ocr_models(has_gpu=False, language="ja")
        assert not next(o for o in opts if o["key"] == HIBI_GLOBAL_MODEL_ID)["available"]
        with pytest.raises(RuntimeError, match="No installed OCR model is available"):
            await run_cached_ocr(request, cache=cache)

        # Simulated reinstall -> readiness restored AND old memory/disk cache entry invalidated!
        ready_set.add("meiki_ocr")
        opts_reinstalled = ocr_factory.list_ocr_models(has_gpu=False, language="ja")
        assert next(o for o in opts_reinstalled if o["key"] == HIBI_GLOBAL_MODEL_ID)["available"]

        stage_store_module.get_stage_store.cache_clear()
        second = await run_cached_ocr(request, cache=cache)
        assert len(calls) == 2
        assert second.records[0]["text"] == "こんにちは-2"
        assert second.records[0]["ocr_model_key"] == "meiki_ocr"
    finally:
        ocr_factory.clear_ocr_cache()
        stage_store_module.get_stage_store().close()
        stage_store_module.get_stage_store.cache_clear()


@pytest.mark.anyio
async def test_hibi_global_cancel_between_groups_leaves_no_disk_garbage_and_allows_retry_with_other_language(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio
    from core.cancellation import ExecutionCancelledError
    from models.ocr.base_ocr import BaseOCR, OCRInputRegion
    from models.ocr.hibi_global import HIBI_GLOBAL_MODEL_ID, HibiGlobalOcrEngine
    from models.ocr.script_router import ScriptDetection

    _fresh_singleton(monkeypatch, tmp_path)

    page = Image.new("RGB", (200, 100), (255, 255, 255))
    pixels = page.load()
    assert pixels is not None
    pixels[5, 5] = (1, 0, 0)
    pixels[105, 5] = (2, 0, 0)

    cancel_event = asyncio.Event()
    group_calls: list[str] = []

    class _CancellingGroup1Leaf(BaseOCR):
        key = "meiki_ocr"

        def _recognize(
            self,
            image: Image.Image,
            regions: list[OCRInputRegion],
            language: str = "ja",
        ) -> list[OCRTextResult]:
            del image, language
            group_calls.append("meiki_ocr")
            cancel_event.set()  # cancel right after Group 1 before Group 2 starts
            return [
                OCRTextResult.from_region(r, text="こんにちは", score=0.95, model_key="meiki_ocr")
                for r in regions
            ]

    class _Group2Leaf(BaseOCR):
        key = "pororo"

        def _recognize(
            self,
            image: Image.Image,
            regions: list[OCRInputRegion],
            language: str = "ko",
        ) -> list[OCRTextResult]:
            del image, language
            group_calls.append("pororo")
            return [
                OCRTextResult.from_region(r, text="안녕하세요", score=0.95, model_key="pororo")
                for r in regions
            ]

    class _LatinLeaf(BaseOCR):
        key = "paddleocr_latin_v5"

        def _recognize(
            self,
            image: Image.Image,
            regions: list[OCRInputRegion],
            language: str = "es",
        ) -> list[OCRTextResult]:
            del image, language
            group_calls.append("paddleocr_latin_v5")
            return [
                OCRTextResult.from_region(
                    r, text="¿Cómo estás hoy?", score=0.93, model_key="paddleocr_latin_v5"
                )
                for r in regions
            ]

    engines: dict[str, BaseOCR] = {
        "meiki_ocr": _CancellingGroup1Leaf(),
        "pororo": _Group2Leaf(),
        "paddleocr_latin_v5": _LatinLeaf(),
    }

    def _detect_script(crop: object) -> ScriptDetection:
        marker = int(crop[0, 0, 0])  # type: ignore[index]
        return (
            ScriptDetection("japanese", "ja")
            if marker == 1
            else ScriptDetection("hangul", "ko")
        )

    router = HibiGlobalOcrEngine(
        use_gpu=False,
        resolve_engine=lambda _l, _g, key: (key or "", engines[key or ""]),
        detect_script_fn=_detect_script,
        is_ready_fn=lambda key, _lang: key in engines,
        low_vram=True,
    )

    cache = _new_cache()
    seeds = (_seed("r-ja", [5, 5, 80, 60]), _seed("r-ko", [105, 5, 180, 60]))

    try:
        with pytest.raises((ExecutionCancelledError, asyncio.CancelledError)):
            await run_cached_ocr(
                CachedOcrRequest(
                    image=page,
                    image_bytes=b"cancel-between-groups-img",
                    language="auto",
                    model_key=HIBI_GLOBAL_MODEL_ID,
                    has_gpu=False,
                    seeds=seeds,
                    cancellation_event=cancel_event,
                ),
                cache=cache,
                resolve_engine=lambda **_: router,
            )

        # Group 2 never ran, and ZERO partial or empty rows reached memory, disk, or dedup!
        assert group_calls == ["meiki_ocr"]
        assert cache.stats()["entries"] == 0
        assert _count_ocr_disk_rows(tmp_path) == 0
        assert get_ocr_region_dedup_cache().stats()["entries"] == 0

        # Repeat the exact same image with another language ("es") without cancellation.
        retry = await run_cached_ocr(
            CachedOcrRequest(
                image=page,
                image_bytes=b"cancel-between-groups-img",
                language="es",
                model_key=HIBI_GLOBAL_MODEL_ID,
                has_gpu=False,
                seeds=seeds,
            ),
            cache=cache,
            resolve_engine=lambda **_: router,
        )
        assert retry.engine_key == HIBI_GLOBAL_MODEL_ID
        assert [r["text"] for r in retry.records] == ["¿Cómo estás hoy?", "¿Cómo estás hoy?"]
        assert all(r["ocr_model_key"] == "paddleocr_latin_v5" for r in retry.records)
        assert _count_ocr_disk_rows(tmp_path) == 1
    finally:
        stage_store_module.get_stage_store().close()
        stage_store_module.get_stage_store.cache_clear()


@pytest.mark.anyio
async def test_hibi_global_skips_unsafe_cross_page_dedup_and_respects_bypass_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from models.ocr.base_ocr import BaseOCR, OCRInputRegion
    from models.ocr.hibi_global import HIBI_GLOBAL_MODEL_ID, HibiGlobalOcrEngine
    from models.ocr.script_router import ScriptDetection
    from pipelines.ocr_region_dedup import build_dedup_key

    _fresh_singleton(monkeypatch, tmp_path)

    # Dedup key itself isolates distinct context fingerprints while keeping legacy keys unchanged.
    legacy_key = build_dedup_key(
        language="en", model_key="fake-ocr", bbox_width=10, bbox_height=10, crop_hash="ab" * 32
    )
    assert legacy_key == build_dedup_key(
        language="en",
        model_key="fake-ocr",
        bbox_width=10,
        bbox_height=10,
        crop_hash="ab" * 32,
        context_fingerprint="",
    )
    assert build_dedup_key(
        language="en",
        model_key="fake-ocr",
        bbox_width=10,
        bbox_height=10,
        crop_hash="ab" * 32,
        context_fingerprint="ctx-a",
    ) != build_dedup_key(
        language="en",
        model_key="fake-ocr",
        bbox_width=10,
        bbox_height=10,
        crop_hash="ab" * 32,
        context_fingerprint="ctx-b",
    )

    page_runs: list[tuple[tuple[int, int], str]] = []

    class _PageAwareLeaf(BaseOCR):
        key = "paddleocr_en_v5"

        def _recognize(
            self,
            image: Image.Image,
            regions: list[OCRInputRegion],
            language: str = "en",
        ) -> list[OCRTextResult]:
            del language
            page_runs.append((image.size, regions[0].id))
            return [
                OCRTextResult.from_region(
                    r,
                    text=f"page-{image.width}x{image.height}-{r.id}",
                    score=0.94,
                    model_key="paddleocr_en_v5",
                )
                for r in regions
            ]

    router = HibiGlobalOcrEngine(
        use_gpu=False,
        resolve_engine=lambda _l, _g, _k: ("paddleocr_en_v5", _PageAwareLeaf()),
        detect_script_fn=lambda _c: ScriptDetection("latin", None),
        is_ready_fn=lambda key, _lang: key == "paddleocr_en_v5",
        low_vram=True,
    )
    cache = _new_cache()

    try:
        # 1. bypass_cache=True must NOT pollute memory, disk, or dedup caches.
        bypass_res = await run_cached_ocr(
            CachedOcrRequest(
                image=Image.new("RGB", (64, 64), (200, 200, 200)),
                image_bytes=b"bypass-img",
                language="en",
                model_key=HIBI_GLOBAL_MODEL_ID,
                has_gpu=False,
                seeds=(_seed("r-bypass", [0, 0, 20, 20]),),
                bypass_cache=True,
            ),
            cache=cache,
            resolve_engine=lambda **_: router,
        )
        assert bypass_res.records[0]["text"] == "page-64x64-r-bypass"
        assert cache.stats()["entries"] == 0
        assert _count_ocr_disk_rows(tmp_path) == 0
        assert get_ocr_region_dedup_cache().stats()["entries"] == 0

        # 2. Two different pages with identical pixel crops and remapped IDs must NOT contaminate via dedup.
        res_p1 = await run_cached_ocr(
            CachedOcrRequest(
                image=Image.new("RGB", (64, 64), (200, 200, 200)),
                image_bytes=b"page-small",
                language="en",
                model_key=HIBI_GLOBAL_MODEL_ID,
                has_gpu=False,
                seeds=(_seed("p1-box", [0, 0, 20, 20]),),
            ),
            cache=cache,
            resolve_engine=lambda **_: router,
        )
        res_p2 = await run_cached_ocr(
            CachedOcrRequest(
                image=Image.new("RGB", (256, 256), (200, 200, 200)),
                image_bytes=b"page-large",
                language="en",
                model_key=HIBI_GLOBAL_MODEL_ID,
                has_gpu=False,
                seeds=(_seed("p2-box", [0, 0, 20, 20]),),
            ),
            cache=cache,
            resolve_engine=lambda **_: router,
        )
        assert res_p1.records[0]["text"] == "page-64x64-p1-box"
        assert res_p2.records[0]["text"] == "page-256x256-p2-box"
        assert get_ocr_region_dedup_cache().stats()["entries"] == 0
        assert len(page_runs) == 3

        # 3. Legacy model invariant: two identical runs conserve the cache hit.
        legacy_calls: list[list[str]] = []
        _patch_collaborators(monkeypatch, legacy_calls)
        legacy_req = _request()
        legacy_first = await run_cached_ocr(
            legacy_req, cache=cache, resolve_engine=lambda **_: _FakeEngine()
        )
        legacy_second = await run_cached_ocr(
            legacy_req, cache=cache, resolve_engine=lambda **_: _FakeEngine()
        )
        assert legacy_calls == [["r1", "r2"]]
        assert list(legacy_second.records) == list(legacy_first.records)
    finally:
        stage_store_module.get_stage_store().close()
        stage_store_module.get_stage_store.cache_clear()
