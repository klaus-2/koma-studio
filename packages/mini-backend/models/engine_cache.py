"""Thread-safe, generation-aware LRU with one concurrent build per key.

Returned values are shared references. Eviction removes cache ownership only:
it must not release resources still owned by callers.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Hashable
from concurrent.futures import Future
from dataclasses import dataclass

from pydantic import BaseModel

logger = logging.getLogger(__name__)


class CacheStats(BaseModel):
    name: str
    entries: int
    max_entries: int
    keys: list[str]


class RecursiveEngineBuildError(RuntimeError):
    """An engine builder recursively requested its own pending cache key."""


@dataclass(frozen=True, slots=True)
class _Build[V]:
    future: Future[V]
    owner_thread: int
    generation: int


def _dispose_engine(engine: object) -> None:
    for method_name in ("close", "release"):
        method = getattr(engine, method_name, None)
        if callable(method):
            try:
                method()
            except Exception:
                logger.warning("engine_cache.dispose_failed", exc_info=True)
            return


class LruEngineCache[K: Hashable, V]:
    __slots__ = (
        "_builds",
        "_entries",
        "_exempt_mru",
        "_generation",
        "_last_used",
        "_lock",
        "_max_size",
    )

    def __init__(self, max_size: int, *, exempt_mru: bool = True) -> None:
        if max_size < 1:
            raise ValueError("max_size must be positive")

        self._max_size = max_size
        self._exempt_mru = exempt_mru
        self._entries: OrderedDict[K, V] = OrderedDict()
        self._last_used: OrderedDict[K, float] = OrderedDict()
        self._builds: dict[K, _Build[V]] = {}
        self._generation = 0
        self._lock = threading.Lock()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)

    def get_or_build(self, key: K, build: Callable[[], V]) -> V:
        owner_thread = threading.get_ident()

        with self._lock:
            if key in self._entries:
                self._last_used[key] = time.monotonic()
                self._entries.move_to_end(key)
                return self._entries[key]

            pending = self._builds.get(key)
            if pending is None:
                pending = _Build(
                    future=Future[V](),
                    owner_thread=owner_thread,
                    generation=self._generation,
                )
                self._builds[key] = pending
                is_builder = True
            else:
                is_builder = False
                if pending.owner_thread == owner_thread:
                    raise RecursiveEngineBuildError(
                        "An engine builder requested its own pending key"
                    )

        if not is_builder:
            return pending.future.result()

        try:
            engine = build()
        except BaseException as exc:
            with self._lock:
                if self._builds.get(key) is pending:
                    del self._builds[key]
            if not pending.future.done():
                pending.future.set_exception(exc)
            raise

        evicted: list[V] = []
        with self._lock:
            if (
                pending.generation == self._generation
                and self._builds.get(key) is pending
            ):
                self._last_used[key] = time.monotonic()
                self._entries[key] = engine
                self._entries.move_to_end(key)

                while len(self._entries) > self._max_size:
                    oldest, previous = self._entries.popitem(last=False)
                    del self._last_used[oldest]
                    evicted.append(previous)

            if self._builds.get(key) is pending:
                del self._builds[key]

        if not pending.future.done():
            pending.future.set_result(engine)

        if evicted:
            logger.info(
                "engine_cache.evicted",
                extra={"entries": len(evicted)},
            )

        for item in evicted:
            _dispose_engine(item)
        evicted.clear()
        return engine

    def evict_idle(self, idle_seconds: float) -> list[V]:
        now = time.monotonic()
        evicted: list[V] = []
        with self._lock:
            keys = list(self._entries)
            stale_keys = keys[:-1] if self._exempt_mru else keys
            for key in stale_keys:
                if key in self._builds:
                    continue
                last_used = self._last_used.get(key)
                if last_used is None or now - last_used <= idle_seconds:
                    continue
                evicted.append(self._entries.pop(key))
                del self._last_used[key]
        for item in evicted:
            _dispose_engine(item)
        return evicted

    def clear(self) -> None:
        with self._lock:
            self._generation += 1
            previous_entries = self._entries
            self._entries = OrderedDict()
            self._last_used.clear()
            in_flight = list(self._builds.values())
            self._builds.clear()

        for pending in in_flight:
            if not pending.future.done():
                pending.future.set_exception(
                    RuntimeError("Engine cache was cleared while model was loading")
                )

        for item in previous_entries.values():
            _dispose_engine(item)
        previous_entries.clear()
        logger.info("engine_cache.cleared")
