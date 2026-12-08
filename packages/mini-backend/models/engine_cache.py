"""Thread-safe, generation-aware LRU with one concurrent build per key.

Returned values are shared references. Eviction removes cache ownership only:
it must not release resources still owned by callers. ``lease`` is that
ownership; disposal runs when the last lease of a removed engine exits.
"""

from __future__ import annotations

import logging
import threading
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable, Hashable, Iterator
from concurrent.futures import Future
from contextlib import contextmanager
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
        "_detached",
        "_entries",
        "_exempt_mru",
        "_generation",
        "_last_used",
        "_leases",
        "_lock",
        "_max_size",
        "__weakref__",
    )

    def __init__(self, max_size: int, *, exempt_mru: bool = True) -> None:
        if max_size < 1:
            raise ValueError("max_size must be positive")

        self._max_size = max_size
        self._exempt_mru = exempt_mru
        self._entries: OrderedDict[K, V] = OrderedDict()
        self._last_used: OrderedDict[K, float] = OrderedDict()
        self._builds: dict[K, _Build[V]] = {}
        self._leases: dict[int, tuple[V, int]] = {}
        self._detached: dict[int, V] = {}
        self._generation = 0
        self._lock = threading.Lock()
        _remember_cache(self)

    def _lease_count_locked(self, engine: object) -> int:
        entry = self._leases.get(id(engine))
        if entry is not None and entry[0] is engine:
            return entry[1]
        return 0

    def _detach_locked(self, engine: V, detached: list[V]) -> None:
        """Drop cache ownership. Dispose now, or when the last lease exits."""
        if self._lease_count_locked(engine) == 0:
            detached.append(engine)
            return
        self._detached[id(engine)] = engine

    def holds(self, engine: object) -> bool:
        with self._lock:
            if self._lease_count_locked(engine) > 0:
                return True
            if any(cached is engine for cached in self._entries.values()):
                return True
            return self._detached.get(id(engine)) is engine

    def _try_acquire_lease(self, engine: object) -> bool:
        identity = id(engine)
        with self._lock:
            entry = self._leases.get(identity)
            if entry is not None and entry[0] is engine:
                self._leases[identity] = (entry[0], entry[1] + 1)
                return True
            for cached in self._entries.values():
                if cached is engine:
                    self._leases[identity] = (cached, 1)
                    return True
            pending = self._detached.get(identity)
            if pending is engine:
                self._leases[identity] = (pending, 1)
                return True
            return False

    def _release_lease_locked(self, engine: object, detached: list[V]) -> None:
        identity = id(engine)
        entry = self._leases.get(identity)
        if entry is None or entry[0] is not engine:
            return
        cached, count = entry
        if count > 1:
            self._leases[identity] = (cached, count - 1)
        else:
            del self._leases[identity]
            pending = self._detached.pop(identity, None)
            if pending is not None and pending is engine:
                detached.append(pending)

    def _release_lease(self, engine: object) -> None:
        detached: list[V] = []
        with self._lock:
            for key, cached in self._entries.items():
                if cached is engine:
                    self._last_used[key] = time.monotonic()
                    self._entries.move_to_end(key)
                    break
            self._release_lease_locked(engine, detached)
        for item in detached:
            _dispose_engine(item)

    @contextmanager
    def lease(self, engine: V) -> Iterator[V]:
        """Hold ``engine`` until the block exits, including on exception.

        Idle and LRU eviction skip a leased engine's ``close``/``release``.
        If the cache already dropped it, disposal runs as the last lease exits.
        A live cache entry's last-used time refreshes on exit.
        """
        identity = id(engine)
        with self._lock:
            entry = self._leases.get(identity)
            if entry is not None and entry[0] is engine:
                self._leases[identity] = (entry[0], entry[1] + 1)
            else:
                self._leases[identity] = (engine, 1)
        try:
            yield engine
        finally:
            self._release_lease(engine)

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
                    self._detach_locked(previous, evicted)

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
                engine = self._entries[key]
                if self._lease_count_locked(engine) > 0:
                    continue
                last_used = self._last_used.get(key)
                if last_used is None or now - last_used <= idle_seconds:
                    continue
                del self._entries[key]
                del self._last_used[key]
                self._detach_locked(engine, evicted)
        for item in evicted:
            _dispose_engine(item)
        return evicted

    def clear(self) -> None:
        detached: list[V] = []
        with self._lock:
            self._generation += 1
            previous_entries = self._entries
            self._entries = OrderedDict()
            self._last_used.clear()
            in_flight = list(self._builds.values())
            self._builds.clear()
            for engine in previous_entries.values():
                self._detach_locked(engine, detached)

        for pending in in_flight:
            if not pending.future.done():
                pending.future.set_exception(
                    RuntimeError("Engine cache was cleared while model was loading")
                )

        for item in detached:
            _dispose_engine(item)
        previous_entries.clear()
        logger.info("engine_cache.cleared")


_caches_lock = threading.Lock()
_live_caches: weakref.WeakSet[LruEngineCache[Hashable, object]] = weakref.WeakSet()


def _remember_cache(cache: LruEngineCache[Hashable, object]) -> None:
    with _caches_lock:
        _live_caches.add(cache)


@contextmanager
def lease_cached_engine(engine: object) -> Iterator[None]:
    """Lease ``engine`` in every cache that currently stores it."""
    with _caches_lock:
        live = list(_live_caches)
    leased: list[LruEngineCache[Hashable, object]] = []
    try:
        for cache in live:
            if cache._try_acquire_lease(engine):
                leased.append(cache)
        yield
    finally:
        for cache in reversed(leased):
            cache._release_lease(engine)
