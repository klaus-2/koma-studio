from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
import contextlib
import hashlib
import json
import os
from pathlib import Path
import sqlite3
from uuid import uuid4
from typing import Any
import zlib

import numpy as np

SPARSE_TILE_SIZE = 64
KOMA_SQLITE_SCHEMA_VERSION = "2"


@dataclass(slots=True)
class KomaSqlitePageInput:
    page_id: str
    width: int
    height: int
    original_bytes: bytes | None = None
    cleaned_bytes: bytes | None = None
    sparse_layers: dict[str, np.ndarray] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class KomaSqliteSaveStats:
    unique_blobs: int
    deduplicated_hits: int
    stored_tiles: int
    skipped_empty_tiles: int


@dataclass(slots=True)
class KomaSqlitePageRecord:
    page_index: int
    page_id: str
    width: int
    height: int
    original_sha256: str | None
    cleaned_sha256: str | None
    metadata: dict[str, Any]


@dataclass(slots=True)
class KomaSqliteProject:
    document_meta: dict[str, Any]
    pages: list[KomaSqlitePageRecord]


def encode_sparse_tiles_64(
    rgba: np.ndarray,
) -> tuple[dict[tuple[int, int], bytes], int]:
    if rgba.ndim != 3 or rgba.shape[2] != 4:
        raise ValueError("Expected HxWx4 RGBA array")
    height, width = rgba.shape[:2]
    tiles: dict[tuple[int, int], bytes] = {}
    skipped = 0
    for ty in range(0, height, SPARSE_TILE_SIZE):
        for tx in range(0, width, SPARSE_TILE_SIZE):
            tile = rgba[ty : min(height, ty + SPARSE_TILE_SIZE), tx : min(width, tx + SPARSE_TILE_SIZE)]
            if not np.any(tile):
                skipped += 1
                continue
            tiles[(tx // SPARSE_TILE_SIZE, ty // SPARSE_TILE_SIZE)] = zlib.compress(
                np.ascontiguousarray(tile).tobytes(), level=6
            )
    return tiles, skipped


def decode_sparse_tiles_64(
    width: int,
    height: int,
    tiles_by_coord: dict[tuple[int, int], bytes],
) -> np.ndarray:
    canvas = np.zeros((height, width, 4), dtype=np.uint8)
    for (tile_x, tile_y), compressed in tiles_by_coord.items():
        x0 = tile_x * SPARSE_TILE_SIZE
        y0 = tile_y * SPARSE_TILE_SIZE
        th = min(SPARSE_TILE_SIZE, height - y0)
        tw = min(SPARSE_TILE_SIZE, width - x0)
        if th <= 0 or tw <= 0:
            continue
        raw = zlib.decompress(compressed)
        arr = np.frombuffer(raw, dtype=np.uint8).reshape((th, tw, 4))
        canvas[y0 : y0 + th, x0 : x0 + tw] = arr
    return canvas


def _init_schema(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS blobs ("
        "sha256 TEXT PRIMARY KEY, mime_type TEXT NOT NULL, byte_length INTEGER NOT NULL, data BLOB NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS pages ("
        "page_index INTEGER PRIMARY KEY, page_id TEXT NOT NULL, width INTEGER NOT NULL, "
        "height INTEGER NOT NULL, original_sha256 TEXT, cleaned_sha256 TEXT, metadata_json TEXT NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS sparse_tiles ("
        "page_id TEXT NOT NULL, layer TEXT NOT NULL, tile_x INTEGER NOT NULL, "
        "tile_y INTEGER NOT NULL, blob_sha256 TEXT NOT NULL, "
        "PRIMARY KEY (page_id, layer, tile_x, tile_y))"
    )


def save_koma_sqlite_project(
    path: Path,
    document_meta: dict[str, Any],
    pages: Sequence[KomaSqlitePageInput],
) -> KomaSqliteSaveStats:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{uuid4().hex[:8]}.tmp")

    dedup_hits = 0
    stored_tiles = 0
    skipped_empty = 0
    seen_hashes: set[str] = set()

    def _put_blob(conn: sqlite3.Connection, data: bytes, mime_type: str) -> str:
        nonlocal dedup_hits
        digest = hashlib.sha256(data).hexdigest()
        if digest in seen_hashes:
            dedup_hits += 1
            return digest
        seen_hashes.add(digest)
        conn.execute(
            "INSERT OR IGNORE INTO blobs (sha256, mime_type, byte_length, data) VALUES (?, ?, ?, ?)",
            (digest, mime_type, len(data), data),
        )
        return digest

    try:
        with contextlib.closing(sqlite3.connect(str(tmp_path))) as conn:
            _init_schema(conn)
            conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", ("schema_version", KOMA_SQLITE_SCHEMA_VERSION))
            conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", ("format", "koma-sqlite"))
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                ("document_meta", json.dumps(document_meta, ensure_ascii=False)),
            )

            for idx, page in enumerate(pages):
                orig_sha = _put_blob(conn, page.original_bytes, "image/png") if page.original_bytes is not None else None
                clean_sha = _put_blob(conn, page.cleaned_bytes, "image/png") if page.cleaned_bytes is not None else None
                conn.execute(
                    "INSERT INTO pages (page_index, page_id, width, height, original_sha256, cleaned_sha256, metadata_json) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        idx,
                        page.page_id,
                        int(page.width),
                        int(page.height),
                        orig_sha,
                        clean_sha,
                        json.dumps(page.metadata, ensure_ascii=False),
                    ),
                )
                for layer_name, rgba in page.sparse_layers.items():
                    tiles, skipped = encode_sparse_tiles_64(rgba)
                    skipped_empty += skipped
                    for (tx, ty), compressed in tiles.items():
                        tile_sha = _put_blob(conn, compressed, "application/zlib-rgba64")
                        conn.execute(
                            "INSERT INTO sparse_tiles (page_id, layer, tile_x, tile_y, blob_sha256) VALUES (?, ?, ?, ?, ?)",
                            (page.page_id, layer_name, tx, ty, tile_sha),
                        )
                        stored_tiles += 1
            conn.commit()
        os.replace(tmp_path, path)
    except BaseException:
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise

    return KomaSqliteSaveStats(
        unique_blobs=len(seen_hashes),
        deduplicated_hits=dedup_hits,
        stored_tiles=stored_tiles,
        skipped_empty_tiles=skipped_empty,
    )


def load_koma_sqlite_project(path: Path) -> KomaSqliteProject:
    with contextlib.closing(sqlite3.connect(str(path))) as conn:
        meta_row = conn.execute("SELECT value FROM meta WHERE key = 'document_meta'").fetchone()
        doc_meta = json.loads(meta_row[0]) if meta_row else {}
        rows = conn.execute(
            "SELECT page_index, page_id, width, height, original_sha256, cleaned_sha256, metadata_json "
            "FROM pages ORDER BY page_index ASC"
        ).fetchall()
        pages = [
            KomaSqlitePageRecord(
                page_index=int(r[0]),
                page_id=str(r[1]),
                width=int(r[2]),
                height=int(r[3]),
                original_sha256=r[4],
                cleaned_sha256=r[5],
                metadata=json.loads(r[6]),
            )
            for r in rows
        ]
    return KomaSqliteProject(document_meta=doc_meta, pages=pages)


def materialize_koma_page(
    path: Path,
    page_id: str,
    layer: str,
) -> np.ndarray | None:
    with contextlib.closing(sqlite3.connect(str(path))) as conn:
        page_row = conn.execute(
            "SELECT width, height FROM pages WHERE page_id = ?",
            (page_id,),
        ).fetchone()
        if page_row is None:
            return None
        width, height = int(page_row[0]), int(page_row[1])
        tile_rows = conn.execute(
            "SELECT st.tile_x, st.tile_y, b.data "
            "FROM sparse_tiles st JOIN blobs b ON st.blob_sha256 = b.sha256 "
            "WHERE st.page_id = ? AND st.layer = ?",
            (page_id, layer),
        ).fetchall()
        tiles = {(int(r[0]), int(r[1])): bytes(r[2]) for r in tile_rows}
    return decode_sparse_tiles_64(width, height, tiles)
