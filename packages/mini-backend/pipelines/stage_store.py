"""Persistent segment/clean stage store — sqlite-backed disk cache (D3).

Persistence doctrine cloned from ``pipelines.translation_store``: one
connection (``check_same_thread=False``) behind one lock, WAL journal,
``PRAGMA user_version`` schema pin with a typed error on foreign versions,
prune at open, the file under ``KOMA_APP_DATA_DIR`` (dev fallback
``~/.koma-studio``, never under the models root), a ``@cache`` singleton
closed only at lifespan shutdown. Key doctrine cloned from
``pipelines.cache_manager``: version-pinned sha256 over canonical JSON;
images hashed with blake2b(32); blank/empty results are never cached.
Documented deviation: the ``detect_cache`` table DOES store empty detection
results — the detector genuinely finding nothing is a legitimate expensive
result worth caching.

Image-hash basis (decided — do not re-derive): ``run_segment_stage`` receives
raw image bytes, so its keys hash the bytes via ``hash_image_bytes``. The
orchestrator hands ``run_clean_stage`` the DECODED image (``image=``, not
bytes), so clean keys hash the decoded RGB array via ``hash_image_array`` —
blake2b(32) over ``rgb.tobytes()`` with shape and dtype folded into the
payload so the digest is stable across processes and shape-sensitive.

Documented deviation from the translation store's prune: besides the
newest-N-per-table retention, clean PNGs (~2-5 MB blobs, three orders larger
than translated texts) are bounded by a total-bytes cap, oldest-first — a
rows-only cap cannot bound disk growth. Entries whose serialized value
exceeds 32 MiB are skipped at write time; the put returns False (skipped).

Payload compression (schema v2): the segment/detect/ocr ``payload`` columns
store ``encode_payload(canonical_json)`` bytes; ``str`` rows are legacy v1
plain JSON and stay readable. Downgrade scope: only a v1-flagged database
downgrades gracefully on a pre-v2 build (v2 rows decode as misses,
non-crashing); a database created fresh by this build is stamped
``user_version=2``, which the pre-v2 build's pin rejects with
``StageStoreError`` at open until the user deletes ``stage-store.sqlite3``.
The clean ``png`` BLOB and ``meta`` stay uncompressed; the 32 MiB
entry-size bound applies to the compressed byte length of v2 rows.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import threading
import time
from types import SimpleNamespace

import numpy as np
from numpy.typing import NDArray

from pipelines.cache_usage import CacheStoreUsage, CacheTableUsage
from pipelines.stage_payload_codec import decode_payload, encode_payload
from utils.mask import MaskRegion

logger = logging.getLogger(__name__)

_SCHEMA_VERSION = 2
_DEFAULT_MAX_ROWS = 2_000
_DEFAULT_MAX_TOTAL_BYTES = 1 << 30  # 1 GiB of clean PNG bytes
_MAX_ENTRY_BYTES = 32 << 20  # 32 MiB per serialized entry

_CLEAN_SETTINGS_FIELDS: tuple[str, ...] = (
    "model_key",
    "mask_dilation",
    "hd_strategy",
    "hd_strategy_resize_limit",
    "hd_strategy_crop_margin",
    "hd_strategy_crop_trigger_size",
)

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS segment_cache (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    engine_key TEXT,
    created_at REAL
);
CREATE TABLE IF NOT EXISTS clean_cache (
    key TEXT PRIMARY KEY,
    png BLOB NOT NULL,
    meta TEXT NOT NULL,
    model_used TEXT,
    created_at REAL
);
CREATE TABLE IF NOT EXISTS detect_cache (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    model_used TEXT,
    created_at REAL
);
CREATE TABLE IF NOT EXISTS ocr_cache (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    created_at REAL
);
CREATE INDEX IF NOT EXISTS idx_segment_cache_created_at ON segment_cache(created_at);
CREATE INDEX IF NOT EXISTS idx_clean_cache_created_at ON clean_cache(created_at);
CREATE INDEX IF NOT EXISTS idx_detect_cache_created_at ON detect_cache(created_at);
CREATE INDEX IF NOT EXISTS idx_ocr_cache_created_at ON ocr_cache(created_at);
"""


class StageStoreError(RuntimeError):
    """The on-disk store exists at a schema version this build cannot read."""


@dataclass(frozen=True)
class SegmentCacheHit:
    engine_key: str
    records: list[dict[str, object]]


@dataclass(frozen=True)
class CleanCacheHit:
    model_used: str
    png: bytes
    hd_strategy: str


@dataclass(frozen=True)
class DetectCacheHit:
    model_used: str
    records: list[dict[str, object]]


# ----------------------------------------------------------------- key helpers


def _canonical_json(payload: object) -> str:
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _sha256(canonical: str) -> str:
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def hash_image_bytes(image_bytes: bytes | memoryview) -> str:
    # Identical doctrine to cache_manager._hash_image_bytes.
    return hashlib.blake2b(image_bytes, digest_size=32).hexdigest()


def hash_image_array(rgb: NDArray[np.uint8]) -> str:
    """blake2b(32) over the decoded array's bytes; shape+dtype in the payload."""
    contiguous = np.ascontiguousarray(rgb)
    payload: dict[str, object] = {
        "version": 1,
        "shape": list(rgb.shape),
        "dtype": str(rgb.dtype),
        "bytes_hash": hash_image_bytes(memoryview(contiguous).cast("B")),
    }
    return _sha256(_canonical_json(payload))


def fingerprint_seeds(seeds: Sequence[Mapping[str, object]]) -> str:
    """sha256 over the canonical JSON of the full seed dicts (order matters)."""
    payload = {"version": 1, "seeds": list(seeds)}
    return _sha256(_canonical_json(payload))


def fingerprint_mask_regions(regions: Sequence[MaskRegion]) -> str:
    """sha256 over the canonical JSON of ``mask_regions_from_records`` output."""
    payload = {"version": 1, "regions": [asdict(region) for region in regions]}
    return _sha256(_canonical_json(payload))


def fingerprint_clean_settings(
    fields: Mapping[str, object],
    *,
    working_megapixels: float,
    ocr_clean_enabled: bool,
) -> str:
    """sha256 over the canonical JSON of the CleanSettings fields, field-for-field."""
    settings: dict[str, object] = {
        name: fields.get(name) for name in _CLEAN_SETTINGS_FIELDS
    }
    settings["working_megapixels"] = working_megapixels
    settings["ocr_clean_enabled"] = ocr_clean_enabled
    payload: dict[str, object] = {"version": 1, "settings": settings}
    return _sha256(_canonical_json(payload))


def build_segment_cache_key(
    *, image_hash: str, model_key: str, seeds_fingerprint: str
) -> str:
    payload: dict[str, object] = {
        "version": 1,
        "image_hash": image_hash,
        "model_key": model_key,
        "seeds_fingerprint": seeds_fingerprint,
    }
    return f"segment::{_sha256(_canonical_json(payload))}"


def build_clean_cache_key(
    *,
    image_hash: str,
    mask_fingerprint: str,
    settings_fingerprint: str,
    default_detection_model: str,
) -> str:
    payload: dict[str, object] = {
        "version": 1,
        "image_hash": image_hash,
        "mask_fingerprint": mask_fingerprint,
        "settings_fingerprint": settings_fingerprint,
        "default_detection_model": default_detection_model,
    }
    return f"clean::{_sha256(_canonical_json(payload))}"


def fingerprint_detect_settings(
    *,
    conf_threshold: float,
    nms_threshold: float,
    input_size: int,
    working_megapixels: float,
) -> str:
    """sha256 over the canonical JSON of the resolved detection settings."""
    payload: dict[str, object] = {
        "version": 1,
        "settings": {
            "conf_threshold": conf_threshold,
            "nms_threshold": nms_threshold,
            "input_size": input_size,
            "working_megapixels": working_megapixels,
        },
    }
    return _sha256(_canonical_json(payload))


def build_detect_cache_key(
    *, image_hash: str, model_key: str, settings_fingerprint: str
) -> str:
    payload: dict[str, object] = {
        "version": 1,
        "image_hash": image_hash,
        "model_key": model_key,
        "settings_fingerprint": settings_fingerprint,
    }
    return f"detect::{_sha256(_canonical_json(payload))}"


# ------------------------------------------------------------------ the store


def _parse_segment_records(raw: object) -> list[dict[str, object]] | None:
    if not isinstance(raw, str):
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, list):
        return None
    records: list[dict[str, object]] = []
    for entry in parsed:
        if not isinstance(entry, dict):
            return None
        records.append({str(name): value for name, value in entry.items()})
    return records


def _parse_clean_hd_strategy(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    strategy = parsed.get("hd_strategy")
    return strategy if isinstance(strategy, str) and strategy else None


def _parse_detect_records(raw: object) -> list[dict[str, object]] | None:
    # An empty parsed list IS a valid hit: an empty detection result is cached
    # (documented deviation from the segment parser).
    if not isinstance(raw, str):
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, list):
        return None
    records: list[dict[str, object]] = []
    for entry in parsed:
        if not isinstance(entry, dict):
            return None
        records.append({str(name): value for name, value in entry.items()})
    return records


class StageStore:
    """sqlite persistence for segment and clean stage outputs.

    All access is serialized through a single lock around the single shared
    connection (``check_same_thread=False``): the shared inference executor
    can interleave stage calls from different HTTP requests.
    """

    def __init__(self, db_path: Path) -> None:
        self._lock = threading.Lock()
        self._closed = False
        self._db_path = db_path
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        try:
            self._conn.execute("PRAGMA journal_mode=WAL")
            row = self._conn.execute("PRAGMA user_version").fetchone()
            version = int(row[0]) if row is not None else 0
            if version not in (0, 1, _SCHEMA_VERSION):
                raise StageStoreError(
                    f"stage store schema version {version} is not supported"
                )
            self._conn.executescript(_SCHEMA_SQL)
            if version == 0:
                self._conn.execute(f"PRAGMA user_version = {_SCHEMA_VERSION}")
            self._conn.commit()
        except Exception:
            self._conn.close()
            raise
        logger.info("stage_store.opened", extra={"path": str(db_path)})

    # ---------------------------------------------------------------- segment

    def get_segment(self, key: str) -> SegmentCacheHit | None:
        if not key:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT payload, engine_key FROM segment_cache WHERE key = ?", (key,)
            ).fetchone()
        if row is None:
            return None
        records = _parse_segment_records(decode_payload(row[0]))
        if records is None:
            return None
        engine_key = row[1]
        return SegmentCacheHit(
            records=records,
            engine_key=engine_key if isinstance(engine_key, str) else "",
        )

    def put_segment(
        self, *, key: str, records: Sequence[Mapping[str, object]], engine_key: str
    ) -> bool:
        if not key or not records:
            return False
        payload = encode_payload(_canonical_json(list(records)))
        if len(payload) > _MAX_ENTRY_BYTES:
            return False
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO segment_cache"
                " (key, payload, engine_key, created_at) VALUES (?, ?, ?, ?)",
                (key, payload, engine_key, time.time()),
            )
            self._conn.commit()
        return True

    # ------------------------------------------------------------------ clean

    def get_clean(self, key: str) -> CleanCacheHit | None:
        if not key:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT png, meta, model_used FROM clean_cache WHERE key = ?", (key,)
            ).fetchone()
        if row is None:
            return None
        png, meta_raw, model_used = row[0], row[1], row[2]
        if not isinstance(png, bytes):
            return None
        hd_strategy = _parse_clean_hd_strategy(meta_raw)
        if hd_strategy is None:
            return None
        return CleanCacheHit(
            model_used=model_used if isinstance(model_used, str) else "",
            png=png,
            hd_strategy=hd_strategy,
        )

    def put_clean(
        self, *, key: str, png: bytes, model_used: str, hd_strategy: str
    ) -> bool:
        if not key or not png:
            return False
        if len(png) > _MAX_ENTRY_BYTES:
            return False
        meta = json.dumps({"hd_strategy": hd_strategy}, separators=(",", ":"))
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO clean_cache"
                " (key, png, meta, model_used, created_at) VALUES (?, ?, ?, ?, ?)",
                (key, png, meta, model_used, time.time()),
            )
            self._conn.commit()
        return True

    # ----------------------------------------------------------------- detect

    def get_detect(self, key: str) -> DetectCacheHit | None:
        if not key:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT payload, model_used FROM detect_cache WHERE key = ?", (key,)
            ).fetchone()
        if row is None:
            return None
        records = _parse_detect_records(decode_payload(row[0]))
        if records is None:
            return None
        model_used = row[1]
        return DetectCacheHit(
            model_used=model_used if isinstance(model_used, str) else "",
            records=records,
        )

    def put_detect(
        self, *, key: str, records: Sequence[Mapping[str, object]], model_used: str
    ) -> bool:
        """Persist detection records; empty ``records`` IS cached.

        Documented deviation from ``put_segment`` (and the module docstring's
        blank/empty doctrine): an empty detection result is a legitimate
        expensive result — the detector genuinely found nothing.
        """
        if not key:
            return False
        payload = encode_payload(_canonical_json(list(records)))
        if len(payload) > _MAX_ENTRY_BYTES:
            return False
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO detect_cache"
                " (key, payload, model_used, created_at) VALUES (?, ?, ?, ?)",
                (key, payload, model_used, time.time()),
            )
            self._conn.commit()
        return True

    # -------------------------------------------------------------------- ocr

    def get_ocr(self, key: str) -> dict[str, dict[str, object]] | None:
        if not key:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT payload FROM ocr_cache WHERE key = ?", (key,)
            ).fetchone()
        if row is None:
            return None
        payload_text = decode_payload(row[0])
        if payload_text is None:
            return None
        try:
            parsed = json.loads(payload_text)
        except json.JSONDecodeError:
            return None
        if not isinstance(parsed, dict):
            return None
        blocks: dict[str, dict[str, object]] = {}
        for block_key, value in parsed.items():
            if not isinstance(value, dict):
                return None
            blocks[str(block_key)] = {str(name): item for name, item in value.items()}
        return blocks

    def merge_ocr(
        self, *, key: str, blocks: Mapping[str, Mapping[str, object]]
    ) -> bool:
        """Read-modify-write one ``ocr_cache`` row under a single lock
        acquisition: SELECT the existing payload, merge ``blocks`` over it
        (new keys overwriting old), then INSERT OR REPLACE.

        The atomic merge prevents lost block updates versus separate
        read/put round-trips. Disk rows are permanent until pruned — no TTL
        (documented deviation from the in-memory CacheManager TTL).
        """
        if not key:
            return False
        with self._lock:
            row = self._conn.execute(
                "SELECT payload FROM ocr_cache WHERE key = ?", (key,)
            ).fetchone()
            merged: dict[str, dict[str, object]] = {}
            if row is not None:
                existing_text = decode_payload(row[0])
                if existing_text is None:
                    logger.warning(
                        "stage_store.ocr_payload_undecodable", extra={"key": key}
                    )
                else:
                    try:
                        existing = json.loads(existing_text)
                    except json.JSONDecodeError:
                        existing = None
                    if isinstance(existing, dict):
                        for block_key, value in existing.items():
                            if isinstance(value, dict):
                                merged[str(block_key)] = {
                                    str(name): item for name, item in value.items()
                                }
            for block_key, record in blocks.items():
                merged[str(block_key)] = {
                    str(name): item for name, item in record.items()
                }
            payload = encode_payload(_canonical_json(merged))
            if len(payload) > _MAX_ENTRY_BYTES:
                return False
            self._conn.execute(
                "INSERT OR REPLACE INTO ocr_cache"
                " (key, payload, created_at) VALUES (?, ?, ?)",
                (key, payload, time.time()),
            )
            self._conn.commit()
        return True

    # -------------------------------------------------------------- lifecycle

    def usage(self) -> CacheStoreUsage:
        stage_tables: tuple[tuple[str, str], ...] = (
            ("segment_cache", "COALESCE(SUM(LENGTH(payload)), 0)"),
            ("clean_cache", "COALESCE(SUM(LENGTH(png)), 0)"),
            ("detect_cache", "COALESCE(SUM(LENGTH(payload)), 0)"),
            ("ocr_cache", "COALESCE(SUM(LENGTH(payload)), 0)"),
        )
        tables: dict[str, CacheTableUsage] = {}
        with self._lock:
            page_row = self._conn.execute("PRAGMA page_count").fetchone()
            freelist_row = self._conn.execute("PRAGMA freelist_count").fetchone()
            page_count = int(page_row[0]) if page_row is not None else 0
            freelist_count = int(freelist_row[0]) if freelist_row is not None else 0
            for table, size_expr in stage_tables:
                row = self._conn.execute(
                    f"SELECT COUNT(*), {size_expr} FROM {table}"
                ).fetchone()
                tables[table] = CacheTableUsage(
                    row_count=int(row[0]) if row is not None else 0,
                    logical_bytes=int(row[1]) if row is not None else 0,
                )
        return CacheStoreUsage(
            file_size_bytes=self._db_path.stat().st_size,
            page_count=page_count,
            freelist_count=freelist_count,
            tables=tables,
        )

    def vacuum(self) -> tuple[int, int]:
        before = self._db_path.stat().st_size
        with self._lock:
            self._conn.commit()
            self._conn.execute("VACUUM")
        return (before, self._db_path.stat().st_size)

    def prune(
        self,
        max_rows: int = _DEFAULT_MAX_ROWS,
        max_bytes: int = _DEFAULT_MAX_TOTAL_BYTES,
    ) -> int:
        """Keep the newest ``max_rows`` per table, then bound clean PNG bytes.

        The byte bound is this store's documented deviation from the
        translation store's rows-only prune (clean PNGs are multi-MB blobs);
        it deletes oldest-first while the newest-first cumulative size exceeds
        ``max_bytes``. Returns the removed row count.
        """
        bounded_rows = max(0, max_rows)
        bounded_bytes = max(0, max_bytes)
        with self._lock:
            removed_segment = self._conn.execute(
                "DELETE FROM segment_cache WHERE key IN ("
                " SELECT key FROM segment_cache"
                " ORDER BY created_at DESC LIMIT -1 OFFSET ?)",
                (bounded_rows,),
            ).rowcount
            removed_clean_rows = self._conn.execute(
                "DELETE FROM clean_cache WHERE key IN ("
                " SELECT key FROM clean_cache"
                " ORDER BY created_at DESC LIMIT -1 OFFSET ?)",
                (bounded_rows,),
            ).rowcount
            removed_clean_bytes = self._conn.execute(
                "DELETE FROM clean_cache WHERE key IN ("
                " SELECT key FROM ("
                "  SELECT key, SUM(LENGTH(png)) OVER ("
                "   ORDER BY created_at DESC, rowid DESC) AS running_bytes"
                "  FROM clean_cache"
                " ) WHERE running_bytes > ?)",
                (bounded_bytes,),
            ).rowcount
            removed_detect = self._conn.execute(
                "DELETE FROM detect_cache WHERE key IN ("
                " SELECT key FROM detect_cache"
                " ORDER BY created_at DESC LIMIT -1 OFFSET ?)",
                (bounded_rows,),
            ).rowcount
            removed_ocr = self._conn.execute(
                "DELETE FROM ocr_cache WHERE key IN ("
                " SELECT key FROM ocr_cache"
                " ORDER BY created_at DESC LIMIT -1 OFFSET ?)",
                (bounded_rows,),
            ).rowcount
            self._conn.commit()
        return (
            int(removed_segment)
            + int(removed_clean_rows)
            + int(removed_clean_bytes)
            + int(removed_detect)
            + int(removed_ocr)
        )

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                self._conn.close()
            except sqlite3.Error:
                logger.warning("stage_store.close_failed", exc_info=True)


class _StageStoreAccessor:
    """Thread-safe lazy singleton preserving ``functools.cache`` test hooks."""

    __slots__ = ("_lock", "_instance")

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._instance: StageStore | None = None

    def __call__(self) -> StageStore:
        """Lazy process-wide store under KOMA_APP_DATA_DIR (dev: ~/.koma-studio)."""
        instance = self._instance
        if instance is not None:
            return instance
        with self._lock:
            if self._instance is None:
                data_dir = os.getenv("KOMA_APP_DATA_DIR") or os.path.join(
                    os.path.expanduser("~"), ".koma-studio"
                )
                store = StageStore(Path(data_dir) / "stage-store.sqlite3")
                pruned = store.prune()
                logger.info("stage_store.ready", extra={"pruned": pruned})
                self._instance = store
            return self._instance

    def close(self) -> None:
        with self._lock:
            instance = self._instance
            self._instance = None
        if instance is not None:
            instance.close()

    def cache_clear(self) -> None:
        with self._lock:
            self._instance = None

    def cache_info(self) -> SimpleNamespace:
        with self._lock:
            return SimpleNamespace(currsize=1 if self._instance is not None else 0)


get_stage_store = _StageStoreAccessor()


def close_stage_store() -> None:
    """Close the process-wide store (lifespan shutdown); no-op when unopened."""
    get_stage_store.close()
