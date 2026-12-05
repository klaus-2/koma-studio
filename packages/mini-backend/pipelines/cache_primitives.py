"""Shared TTL/LRU cache and canonical JSON serialization primitives."""

from __future__ import annotations

import hashlib
import json
import time
from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass

from pydantic import JsonValue, TypeAdapter

DEFAULT_MAX_BYTES = 64 * 1024 * 1024

_JSON_ADAPTER: TypeAdapter[JsonValue] = TypeAdapter(JsonValue)


@dataclass(frozen=True, slots=True)
class _Entry[V]:
    expires_at: float
    value: V
    size_bytes: int


class TtlLruCache[V]:
    """Fixed-TTL LRU; access is serialized by its owner."""

    __slots__ = (
        "_entries",
        "_expiry_order",
        "_max_bytes",
        "_max_entries",
        "_size_bytes",
        "_ttl_seconds",
    )

    def __init__(
        self,
        *,
        ttl_seconds: int,
        max_entries: int,
        max_bytes: int,
    ) -> None:
        if ttl_seconds < 1 or max_entries < 1 or max_bytes < 1:
            raise ValueError("Cache limits must be positive")

        self._ttl_seconds = ttl_seconds
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._size_bytes = 0
        self._entries: OrderedDict[str, _Entry[V]] = OrderedDict()
        self._expiry_order: OrderedDict[str, float] = OrderedDict()

    def __len__(self) -> int:
        self._purge_expired(time.monotonic())
        return len(self._entries)

    def _remove(self, key: str) -> None:
        entry = self._entries.pop(key, None)
        self._expiry_order.pop(key, None)
        if entry is not None:
            self._size_bytes -= entry.size_bytes

    def _purge_expired(self, now: float) -> None:
        while self._expiry_order:
            key = next(iter(self._expiry_order))
            if self._expiry_order[key] > now:
                break
            self._remove(key)

    def get(self, key: str) -> V | None:
        self._purge_expired(time.monotonic())
        entry = self._entries.get(key)
        if entry is None:
            return None
        self._entries.move_to_end(key)
        return entry.value

    def put(self, key: str, value: V, *, size_bytes: int) -> bool:
        if size_bytes < 0:
            raise ValueError("size_bytes must be non-negative")
        if size_bytes > self._max_bytes:
            return False

        now = time.monotonic()
        self._purge_expired(now)
        self._remove(key)

        expires_at = now + self._ttl_seconds
        self._entries[key] = _Entry(expires_at, value, size_bytes)
        self._expiry_order[key] = expires_at
        self._size_bytes += size_bytes

        while (
            len(self._entries) > self._max_entries
            or self._size_bytes > self._max_bytes
        ):
            self._remove(next(iter(self._entries)))

        return True

    def clear(self) -> None:
        self._entries.clear()
        self._expiry_order.clear()
        self._size_bytes = 0


def json_ready(value: object) -> object:
    """Turn tuple-valued payload entries (frozen dataclasses) into JSON lists.

    Callers hash `dataclasses.asdict(...)` results directly; a tuple in such a
    payload is rejected by the strict JSON adapter below, so it is normalized
    here instead of at every call site.
    """
    if isinstance(value, tuple):
        return [json_ready(item) for item in value]
    if isinstance(value, list):
        return [json_ready(item) for item in value]
    if isinstance(value, dict):
        return {str(key): json_ready(item) for key, item in value.items()}
    return value


def json_bytes(payload: object) -> bytes:
    validated = _JSON_ADAPTER.validate_python(json_ready(payload), strict=True)
    return json.dumps(
        validated,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def hash_image_bytes(image_bytes: bytes) -> str:
    return hashlib.blake2b(image_bytes, digest_size=32).hexdigest()


def stable_hash(payload: Mapping[str, object]) -> str:
    return hashlib.sha256(json_bytes(payload)).hexdigest()
