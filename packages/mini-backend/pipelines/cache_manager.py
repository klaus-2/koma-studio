"""Shared TTL/LRU result cache with isolated record ownership.

Limits apply jointly to OCR and translation entries. The byte limit accounts
for serialized JSON payloads, not total interpreter RSS. Record counts provide
an additional bound on Python container growth.

Methods are synchronous and must run in workers when used from async handlers.
Namespaces must identify the application's authenticated cache-sharing scope.
"""

from __future__ import annotations

import logging
import math
import threading
from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
from functools import cache
from typing import TypedDict

from core.config import get_config
from pipelines.batch.records import (
    BBox,
    OCRRecord,
    OCRSeed,
    TranslationRecord,
    TranslationSeed,
    normalize_bbox,
)
from pipelines.cache_primitives import (
    DEFAULT_MAX_BYTES,
    TtlLruCache,
    hash_image_bytes,
    json_bytes,
    json_ready,
    stable_hash,
)

logger = logging.getLogger(__name__)

_MIN_TTL_SECONDS = 30
_DEFAULT_MAX_BYTES = DEFAULT_MAX_BYTES
_DEFAULT_MAX_BLOCKS = 4096
_CUSTOM_LLM_ENDPOINT_KEYS = ("api_base", "apiBase", "base_url", "baseUrl")

_TtlLruCache = TtlLruCache
_json_bytes = json_bytes
_json_ready = json_ready
_stable_hash = stable_hash

type _OcrBlocks = dict[str, OCRRecord]
type _TranslationBlocks = dict[str, TranslationRecord]


class CacheManagerStats(TypedDict):
    entries: int
    ttl_seconds: int
    max_entries: int


@dataclass(frozen=True, slots=True)
class _OcrPayload:
    blocks: _OcrBlocks
    block_sizes: dict[str, int]
    total_bytes: int


@dataclass(frozen=True, slots=True)
class _TranslationPayload:
    blocks: _TranslationBlocks
    block_sizes: dict[str, int]
    total_bytes: int


type _Payload = _OcrPayload | _TranslationPayload


_hash_image_bytes = hash_image_bytes


def _non_sensitive_custom_llm(
    custom_llm: Mapping[str, object] | None,
) -> dict[str, str]:
    if custom_llm is None:
        return {}

    endpoint = ""
    for key in _CUSTOM_LLM_ENDPOINT_KEYS:
        value = custom_llm.get(key)
        if value is None:
            continue
        if not isinstance(value, str):
            raise ValueError("Custom LLM endpoint must be a string")
        if value.strip():
            endpoint = value.strip()
            break

    model = custom_llm.get("model", "")
    if model is None:
        model = ""
    if not isinstance(model, str):
        raise ValueError("Custom LLM model must be a string")

    return {"api_base": endpoint, "model": model.strip()}


def _bbox_id(bbox: BBox) -> str:
    return "_".join(str(value) for value in bbox)


def _match_ocr_block_for_seed[V: (OCRRecord, dict[str, object])](
    blocks: Mapping[str, V],
    seed: OCRSeed,
    *,
    bbox_tolerance_px: float,
) -> V | None:
    target = normalize_bbox(seed["bbox"])
    if target is None:
        return None

    exact = blocks.get(_bbox_id(target))
    if exact is not None:
        return exact
    if bbox_tolerance_px == 0:
        return None

    best: V | None = None
    best_distance = math.inf
    ambiguous = False

    for block in blocks.values():
        cached = normalize_bbox(block["bbox"])
        if cached is None:
            continue

        differences = [
            abs(left - right)
            for left, right in zip(target, cached, strict=True)
        ]
        if max(differences) > bbox_tolerance_px:
            continue

        distance = float(sum(value * value for value in differences))
        if distance < best_distance:
            best = block
            best_distance = distance
            ambiguous = False
        elif distance == best_distance:
            ambiguous = True

    return None if ambiguous else best


def match_ocr_blocks[V: (OCRRecord, dict[str, object])](
    blocks: Mapping[str, V],
    seeds: Sequence[OCRSeed],
    *,
    bbox_tolerance_px: float,
) -> tuple[dict[str, V], list[OCRSeed]]:
    """Match seeds against blocks by bbox id (exact) then by pixel tolerance.

    Hit records are deep-copied with ``id``/``bbox`` overwritten from the
    seed, so callers can never mutate the stored block. Returns the
    hits-by-seed-id map and the unmatched seeds.
    """
    hits: dict[str, V] = {}
    misses: list[OCRSeed] = []
    for seed in seeds:
        block = _match_ocr_block_for_seed(
            blocks, seed, bbox_tolerance_px=bbox_tolerance_px
        )
        if block is None:
            misses.append(seed)
            continue

        hit = deepcopy(block)
        hit["id"] = seed["id"]
        hit["bbox"] = list(seed["bbox"])
        if seed.get("detector_model_key"):
            hit["detector_model_key"] = seed["detector_model_key"]
        hits[seed["id"]] = hit

    return hits, misses


def _trim_blocks[V](
    blocks: dict[str, V],
    block_sizes: dict[str, int],
    total_bytes: int,
    limit: int,
) -> int:
    while len(blocks) > limit:
        oldest_key = next(iter(blocks))
        del blocks[oldest_key]
        total_bytes -= block_sizes.pop(oldest_key, 0)
    return total_bytes


class CacheManager:
    __slots__ = (
        "_cache",
        "_lock",
        "_max_blocks",
        "bbox_tolerance_px",
        "max_entries",
        "ttl_seconds",
    )

    def __init__(
        self,
        *,
        ttl_seconds: int,
        max_entries: int,
        bbox_tolerance_px: float = 0.0,
        max_bytes: int = _DEFAULT_MAX_BYTES,
        max_blocks_per_entry: int = _DEFAULT_MAX_BLOCKS,
    ) -> None:
        if ttl_seconds < 1 or max_entries < 1 or max_bytes < 1:
            raise ValueError("Cache limits must be positive")
        if max_blocks_per_entry < 1:
            raise ValueError("max_blocks_per_entry must be positive")
        if not math.isfinite(bbox_tolerance_px) or bbox_tolerance_px < 0:
            raise ValueError("bbox_tolerance_px must be finite and non-negative")

        self.ttl_seconds = max(_MIN_TTL_SECONDS, ttl_seconds)
        self.max_entries = max_entries
        self.bbox_tolerance_px = bbox_tolerance_px
        self._max_blocks = max_blocks_per_entry
        self._cache: TtlLruCache[_Payload] = TtlLruCache(
            ttl_seconds=self.ttl_seconds,
            max_entries=self.max_entries,
            max_bytes=max_bytes,
        )
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ keys

    def build_ocr_cache_key(
        self,
        *,
        image_bytes: bytes,
        language: str,
        model_key: str,
        working_mp: float,
        ocr_clean_enabled: bool,
        namespace: str = "",
        context_fingerprint: str = "",
    ) -> str:
        payload: dict[str, object] = {
            "version": 3,
            "namespace": namespace,
            "language": language.strip().lower(),
            "model_key": model_key.strip(),
            "image_hash": _hash_image_bytes(image_bytes),
            "working_mp": working_mp,
            "ocr_clean_enabled": ocr_clean_enabled,
        }
        if context_fingerprint:
            payload["context_fingerprint"] = context_fingerprint
        return f"ocr::{_stable_hash(payload)}"

    def build_translation_cache_key(
        self,
        *,
        model_key: str,
        source_language: str,
        target_language: str,
        extra_context: str,
        llm_settings: Mapping[str, object] | None = None,
        custom_llm: Mapping[str, object] | None = None,
        namespace: str = "",
        translation_mode: str = "default",
        context_fingerprint: str = "",
    ) -> str:
        payload: dict[str, object] = {
            "version": 2,
            "namespace": namespace,
            "model_key": model_key.strip(),
            "source_language": source_language.strip().lower(),
            "target_language": target_language.strip().lower(),
            "extra_context": extra_context,
            "translation_mode": translation_mode.strip().lower() or "default",
            "context_fingerprint": context_fingerprint,
            "llm_settings": dict(llm_settings) if llm_settings is not None else {},
            "custom_llm": _non_sensitive_custom_llm(custom_llm),
        }
        return f"translation::{_stable_hash(payload)}"

    # ------------------------------------------------------------------- ocr

    def get_cached_ocr_for_regions(
        self,
        cache_key: str,
        seeds: Sequence[OCRSeed],
    ) -> tuple[dict[str, OCRRecord], list[OCRSeed]]:
        with self._lock:
            payload = self._cache.get(f"ocr:{cache_key}")
            if not isinstance(payload, _OcrPayload):
                return {}, list(seeds)

            return match_ocr_blocks(
                payload.blocks,
                seeds,
                bbox_tolerance_px=self.bbox_tolerance_px,
            )

    def cache_ocr_results(
        self,
        cache_key: str,
        records: Sequence[OCRRecord],
    ) -> int:
        storage_key = f"ocr:{cache_key}"
        updated_keys: set[str] = set()

        with self._lock:
            existing = self._cache.get(storage_key)
            if isinstance(existing, _OcrPayload):
                blocks = dict(existing.blocks)
                block_sizes = dict(existing.block_sizes)
                total_bytes = existing.total_bytes
            else:
                blocks = {}
                block_sizes = {}
                total_bytes = 0

            for record in records:
                bbox = normalize_bbox(record["bbox"])
                # Blank text is not cached so a later pass can still recover it.
                if bbox is None or not record["text"].strip():
                    continue

                key = _bbox_id(bbox)
                stored_record = deepcopy(record)
                block_size = len(json_bytes({key: stored_record}))
                blocks.pop(key, None)
                total_bytes -= block_sizes.pop(key, 0)
                blocks[key] = stored_record
                block_sizes[key] = block_size
                total_bytes += block_size
                updated_keys.add(key)
                total_bytes = _trim_blocks(
                    blocks, block_sizes, total_bytes, self._max_blocks
                )

            if not updated_keys:
                return 0

            stored = len(updated_keys.intersection(blocks))
            accepted = self._cache.put(
                storage_key,
                _OcrPayload(blocks, block_sizes, total_bytes),
                size_bytes=total_bytes,
            )

        logger.info(
            "pipeline_cache.ocr_write",
            extra={"blocks": stored if accepted else 0, "accepted": accepted},
        )
        return stored if accepted else 0

    def _match_ocr_block(
        self,
        blocks: _OcrBlocks,
        seed: OCRSeed,
    ) -> OCRRecord | None:
        return _match_ocr_block_for_seed(
            blocks, seed, bbox_tolerance_px=self.bbox_tolerance_px
        )

    # ----------------------------------------------------------- translation

    def get_cached_translations_for_regions(
        self,
        cache_key: str,
        seeds: Sequence[TranslationSeed],
    ) -> tuple[dict[str, TranslationRecord], list[TranslationSeed]]:
        with self._lock:
            payload = self._cache.get(f"translation:{cache_key}")
            if not isinstance(payload, _TranslationPayload):
                return {}, list(seeds)

            hits: dict[str, TranslationRecord] = {}
            misses: list[TranslationSeed] = []
            for seed in seeds:
                cached = payload.blocks.get(seed["id"])
                if cached is None or cached["source_text"] != seed["text"]:
                    misses.append(seed)
                    continue
                hits[seed["id"]] = deepcopy(cached)

            return hits, misses

    def cache_translation_results(
        self,
        cache_key: str,
        records: Sequence[TranslationRecord],
    ) -> int:
        storage_key = f"translation:{cache_key}"
        updated_keys: set[str] = set()

        with self._lock:
            existing = self._cache.get(storage_key)
            if isinstance(existing, _TranslationPayload):
                blocks = dict(existing.blocks)
                block_sizes = dict(existing.block_sizes)
                total_bytes = existing.total_bytes
            else:
                blocks = {}
                block_sizes = {}
                total_bytes = 0

            for record in records:
                region_id = record["id"]
                if not region_id.strip() or not record["translated_text"].strip():
                    continue

                normalized = deepcopy(record)
                normalized["translation_notes"] = [
                    note
                    for note in record["translation_notes"]
                    if note.strip()
                ]

                block_size = len(json_bytes({region_id: normalized}))
                blocks.pop(region_id, None)
                total_bytes -= block_sizes.pop(region_id, 0)
                blocks[region_id] = normalized
                block_sizes[region_id] = block_size
                total_bytes += block_size
                updated_keys.add(region_id)
                total_bytes = _trim_blocks(
                    blocks, block_sizes, total_bytes, self._max_blocks
                )

            if not updated_keys:
                return 0

            stored = len(updated_keys.intersection(blocks))
            accepted = self._cache.put(
                storage_key,
                _TranslationPayload(blocks, block_sizes, total_bytes),
                size_bytes=total_bytes,
            )

        logger.info(
            "pipeline_cache.translation_write",
            extra={"blocks": stored if accepted else 0, "accepted": accepted},
        )
        return stored if accepted else 0

    # ------------------------------------------------------------------ misc

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()
        logger.info("pipeline_cache.cleared")

    def stats(self) -> CacheManagerStats:
        with self._lock:
            entries = len(self._cache)

        return CacheManagerStats(
            entries=entries,
            ttl_seconds=self.ttl_seconds,
            max_entries=self.max_entries,
        )


@cache
def get_pipeline_cache() -> CacheManager:
    config = get_config()
    return CacheManager(
        ttl_seconds=config.pipeline_cache_ttl_seconds,
        max_entries=config.pipeline_cache_max_entries,
        bbox_tolerance_px=config.pipeline_cache_bbox_tolerance_px,
    )
