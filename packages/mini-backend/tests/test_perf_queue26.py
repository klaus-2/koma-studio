"""PERF-08, PERF-06, and PERF-05 regressions."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path
import sqlite3
import sys
import threading

import cv2
import numpy as np
import pytest
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from pipelines.batch.archive import build_batch_archive  # noqa: E402
from pipelines.batch.orchestrator import CleanedImage  # noqa: E402
from pipelines.batch.progress import BatchProgressRegistry  # noqa: E402
from pipelines.stage_store import _SCHEMA_SQL as STAGE_SCHEMA  # noqa: E402
from pipelines.stage_store import hash_image_array  # noqa: E402
from pipelines.translation_store import _SCHEMA_SQL as TRANSLATION_SCHEMA  # noqa: E402
from routers.segmentation import _image_size  # noqa: E402
from utils.image_codec import dilate_mask  # noqa: E402
from utils.mask import (  # noqa: E402
    MaskRegion,
    _resolve_region_wall_bound,
    apply_anti_mismerge_junction_guard,
    generate_baka_style_mask,
)


def _bubble(shape: tuple[int, int], box: tuple[int, int, int, int]) -> np.ndarray:
    mask = np.zeros(shape, dtype=np.uint8)
    x1, y1, x2, y2 = box
    mask[y1:y2, x1:x2] = 255
    return mask


def _reference_mask(
    width: int,
    height: int,
    regions: list[MaskRegion],
    bubbles: list[np.ndarray],
    radius: int,
) -> np.ndarray:
    shape = (height, width)
    size = (width, height)
    mask = np.zeros(shape, dtype=np.uint8)
    for region in regions:
        raw = np.zeros(shape, dtype=np.uint8)
        x1, y1, x2, y2 = region.bbox
        raw[y1:y2, x1:x2] = 255
        dilated = dilate_mask(raw, radius=radius)
        bound = _resolve_region_wall_bound(raw, region, size, bubbles)
        if bound is not None:
            dilated = cv2.bitwise_and(dilated, bound)
            np.maximum(dilated, raw, out=dilated)
        dilated = apply_anti_mismerge_junction_guard(dilated, raw, bubbles)
        np.maximum(mask, dilated, out=mask)
    return mask


def test_bubble_masks_are_precomputed_once_and_match_direct_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    shape = (80, 90)
    bubbles = [
        _bubble(shape, (5, 5, 40, 40)),
        _bubble(shape, (30, 30, 70, 70)),
        _bubble(shape, (50, 8, 85, 35)),
    ]
    regions = [
        MaskRegion(bbox=(10, 10, 25, 25)),
        MaskRegion(bbox=(36, 36, 48, 48)),
        MaskRegion(bbox=(55, 12, 68, 24)),
        MaskRegion(bbox=(12, 50, 20, 60)),
    ]
    erode_calls = 0
    dilate_calls = 0
    real_erode = cv2.erode
    real_dilate = cv2.dilate

    def _erode(*args: object, **kwargs: object) -> np.ndarray:
        nonlocal erode_calls
        erode_calls += 1
        return real_erode(*args, **kwargs)

    def _dilate(*args: object, **kwargs: object) -> np.ndarray:
        nonlocal dilate_calls
        dilate_calls += 1
        return real_dilate(*args, **kwargs)

    monkeypatch.setattr(cv2, "erode", _erode)
    monkeypatch.setattr(cv2, "dilate", _dilate)
    fast = generate_baka_style_mask(shape[1], shape[0], regions, mask_dilation=2, bubble_masks=bubbles)
    bubble_count = len(bubbles)
    assert erode_calls == bubble_count * 2
    assert dilate_calls == bubble_count + len(regions)
    monkeypatch.undo()
    reference = _reference_mask(shape[1], shape[0], regions, bubbles, 2)
    assert fast.tobytes() == reference.tobytes()


def test_hash_image_array_matches_explicit_tobytes() -> None:
    import hashlib
    import json

    def legacy(array: np.ndarray) -> str:
        payload = {
            "version": 1,
            "shape": list(array.shape),
            "dtype": str(array.dtype),
            "bytes_hash": hashlib.blake2b(
                np.ascontiguousarray(array).tobytes(), digest_size=32
            ).hexdigest(),
        }
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    rgb = np.arange(2 * 3 * 3, dtype=np.uint8).reshape(2, 3, 3)
    sliced = np.zeros((4, 5, 3), dtype=np.uint8)[::2, 1:4]
    for array in (rgb, sliced):
        assert hash_image_array(array) == legacy(array)


def test_store_schemas_index_prune_timestamps() -> None:
    connection = sqlite3.connect(":memory:")
    connection.executescript(STAGE_SCHEMA)
    connection.executescript(TRANSLATION_SCHEMA)
    names = {
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'index'"
        )
    }
    assert {
        "idx_segment_cache_created_at",
        "idx_clean_cache_created_at",
        "idx_detect_cache_created_at",
        "idx_ocr_cache_created_at",
        "idx_translation_cache_created_at",
        "idx_tm_updated_at",
        "idx_compact_memory_updated_at",
    } <= names
    connection.close()


def test_cleaned_pngs_spool_to_disk_and_leave_on_eviction() -> None:
    clock = {"now": 1_000.0}
    registry = BatchProgressRegistry(clock=lambda: clock["now"], ttl_seconds=10, max_entries=4)
    registry.start("batch", 1)
    stored = registry.store_cleaned_page(0, b"png-bytes", batch_id="batch")
    assert stored is not None and stored.is_file()
    assert stored.read_bytes() == b"png-bytes"
    assert registry.get_cleaned_page("batch", 0) == b"png-bytes"
    archive = build_batch_archive(
        [CleanedImage(0, "cleaned/000-a.png", None, stored)],
        {"total_images": 1},
    )
    try:
        import zipfile

        with zipfile.ZipFile(archive) as zipped:
            assert zipped.read("cleaned/000-a.png") == b"png-bytes"
    finally:
        archive.close()
    registry.finish("batch")
    clock["now"] += 11
    assert registry.snapshot("batch") is None
    assert not stored.exists()


def test_segment_size_reads_the_header_only() -> None:
    buffer = BytesIO()
    Image.new("RGB", (12, 7), (1, 2, 3)).save(buffer, format="PNG")
    assert _image_size(buffer.getvalue()) == (12, 7)


def test_concurrent_store_singletons_do_not_race_on_wal_init(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pipelines import stage_store as stage_store_module
    from pipelines import translation_store as translation_store_module

    monkeypatch.setenv("KOMA_APP_DATA_DIR", str(tmp_path))
    stage_store_module.close_stage_store()
    translation_store_module.close_translation_store()

    for getter, closer in (
        (stage_store_module.get_stage_store, stage_store_module.close_stage_store),
        (
            translation_store_module.get_translation_store,
            translation_store_module.close_translation_store,
        ),
    ):
        barrier = threading.Barrier(8)
        results: list[object] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def _open() -> None:
            try:
                barrier.wait(timeout=5)
                store = getter()
                with lock:
                    results.append(store)
            except BaseException as exc:  # noqa: BLE001
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=_open) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)

        try:
            assert errors == []
            assert len(results) == 8
            first = results[0]
            assert all(item is first for item in results)
        finally:
            closer()


def test_cleaned_page_cap_preserves_inflight_files_for_archive_until_eviction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import zipfile
    from pipelines.batch import progress as progress_module

    monkeypatch.setattr(progress_module, "_CLEANED_PAGES_MAX_BYTES", 16)
    clock = {"now": 2_000.0}
    registry = BatchProgressRegistry(clock=lambda: clock["now"], ttl_seconds=10, max_entries=4)
    registry.start("big/batch", 3)

    paths: list[Path] = []
    for idx in range(3):
        stored = registry.store_cleaned_page(idx, f"png-page-{idx}".encode("ascii"), batch_id="big/batch")
        assert stored is not None and stored.is_file()
        paths.append(stored)

    # Even though index 0 was dropped from the preview map by the 16-byte cap,
    # its spooled file remains intact for build_batch_archive while running.
    archive = build_batch_archive(
        [CleanedImage(idx, f"cleaned/{idx:03d}.png", None, paths[idx]) for idx in range(3)],
        {"total_images": 3},
    )
    try:
        with zipfile.ZipFile(archive) as zipped:
            for idx in range(3):
                assert zipped.read(f"cleaned/{idx:03d}.png") == f"png-page-{idx}".encode("ascii")
    finally:
        archive.close()

    registry.finish("big/batch")
    clock["now"] += 11
    assert registry.snapshot("big/batch") is None
    assert all(not path.exists() for path in paths)
    assert not paths[0].parent.exists()
