"""Bounded execution of synchronous inference work.

Inputs remain borrowed until completion, including when the caller cancels.
The application lifespan must await shutdown_inference_workers() at shutdown.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import functools
import logging
import os
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from typing import Final

from core.cancellation import (
    get_current_cancel_event,
    get_current_execution_id,
    get_execution_registry,
)
from core.denormals import flush_denormals_on_current_thread
from core.device import acquire_gpu_memory_lease, release_gpu_memory_lease
from models.engine_cache import lease_cached_engine
from models.errors import InferenceError

logger = logging.getLogger(__name__)

_MAX_WORKERS: Final[int] = min(4, os.cpu_count() or 1)
_MAX_OUTSTANDING: Final[int] = max(32, _MAX_WORKERS * 8)
_ADMISSION_WAIT_TIMEOUT_SECONDS: Final[float] = 120.0
_COOPERATIVE_CANCEL_WAIT_SECONDS: Final[float] = 2.0


def get_inference_worker_capacity() -> int:
    """Worker threads shared by every model stage; the real concurrency limiter."""
    return _MAX_WORKERS


_lock = threading.Lock()
_admission = threading.BoundedSemaphore(_MAX_OUTSTANDING)
_executor: ThreadPoolExecutor | None = None
_closed = False


class InferenceBusyError(InferenceError):
    """The bounded inference queue has no available capacity."""


class InferenceExecutorClosedError(InferenceError):
    """Inference was requested after shutdown started."""


def _get_executor() -> ThreadPoolExecutor:
    global _executor

    with _lock:
        if _closed:
            raise InferenceExecutorClosedError("Inference workers are shutting down")
        if _executor is None:
            _executor = ThreadPoolExecutor(
                max_workers=_MAX_WORKERS,
                thread_name_prefix="inference",
                initializer=flush_denormals_on_current_thread,
            )
        return _executor


def _execute[T](operation: Callable[[], T], execution_id: str | None = None) -> T:
    started_at = time.perf_counter()
    succeeded = False
    registry = get_execution_registry()
    registry.enter_worker(execution_id)
    acquire_gpu_memory_lease()
    try:
        with _lease_operation_engine(operation):
            result = operation()
        succeeded = True
        return result
    finally:
        release_gpu_memory_lease()
        registry.exit_worker(execution_id)
        logger.info(
            "inference.completed",
            extra={
                "duration_seconds": time.perf_counter() - started_at,
                "succeeded": succeeded,
            },
        )


_SKIP_ENGINE_TYPES = (bool, int, float, str, bytes, bytearray, type)


def _add_engine_candidate(
    candidate: object, seen: set[int], engines: list[object]
) -> None:
    if candidate is None or isinstance(candidate, _SKIP_ENGINE_TYPES):
        return
    # Image edit manages its own leases and closes/clears its own cache on failure.
    if type(candidate).__module__ == "models.image_edit.engine":
        return
    identity = id(candidate)
    if identity in seen:
        return
    seen.add(identity)
    engines.append(candidate)


def _extract_operation_engines(operation: Callable[[], object]) -> list[object]:
    seen: set[int] = set()
    engines: list[object] = []

    def _inspect(target: object, *, recurse: bool) -> None:
        if isinstance(target, functools.partial):
            _inspect(target.func, recurse=recurse)
            for arg in target.args:
                _add_engine_candidate(arg, seen, engines)
                if recurse:
                    _inspect(arg, recurse=False)
            for value in target.keywords.values():
                _add_engine_candidate(value, seen, engines)
                if recurse:
                    _inspect(value, recurse=False)
            return

        owner = getattr(target, "__self__", None)
        if owner is not None:
            _add_engine_candidate(owner, seen, engines)

        if not recurse:
            return

        closure = getattr(target, "__closure__", None)
        if not closure:
            return
        for cell in closure:
            try:
                value = cell.cell_contents
            except ValueError:
                continue
            _add_engine_candidate(value, seen, engines)
            _inspect(value, recurse=False)

    _inspect(operation, recurse=True)
    return engines


@contextmanager
def _lease_operation_engine(operation: Callable[[], object]) -> Iterator[None]:
    """Keep cached engines referenced by ``operation`` until this call exits."""
    engines = _extract_operation_engines(operation)
    if not engines:
        yield
        return
    with contextlib.ExitStack() as stack:
        for engine in engines:
            stack.enter_context(lease_cached_engine(engine))
        yield


def _release_admission[T](_future: Future[T]) -> None:
    _admission.release()


async def run_inference[T](operation: Callable[[], T]) -> T:
    cancel_event = get_current_cancel_event()
    acquired = _admission.acquire(blocking=False)
    if not acquired:
        deadline = time.monotonic() + _ADMISSION_WAIT_TIMEOUT_SECONDS
        while not acquired:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("Inference cancelled while waiting for capacity")
            if time.monotonic() >= deadline:
                raise InferenceBusyError("Inference capacity is exhausted")
            await asyncio.sleep(0.02)
            acquired = _admission.acquire(blocking=False)
    execution_id = get_current_execution_id()
    ctx = contextvars.copy_context()

    submitted = False
    try:
        executor = _get_executor()
        try:
            future = executor.submit(ctx.run, _execute, operation, execution_id)
        except RuntimeError as exc:
            raise InferenceExecutorClosedError(
                "Inference workers are unavailable"
            ) from exc
        submitted = True
    finally:
        if not submitted:
            _admission.release()

    future.add_done_callback(_release_admission)
    wrapped = asyncio.wrap_future(future)

    try:
        return await asyncio.shield(wrapped)
    except asyncio.CancelledError:
        if cancel_event is not None:
            cancel_event.set()
        future.cancel()
        if not wrapped.done():
            try:
                await asyncio.wait((wrapped,), timeout=_COOPERATIVE_CANCEL_WAIT_SECONDS)
            except asyncio.CancelledError:
                pass
        if wrapped.done() and not wrapped.cancelled():
            wrapped.exception()
        raise


def reset_inference_workers() -> None:
    """Re-open inference workers after shutdown (e.g. across app lifespans/tests)."""
    global _closed, _executor

    with _lock:
        _closed = False
        _executor = None


async def shutdown_inference_workers() -> None:
    global _closed, _executor

    with _lock:
        _closed = True
        executor = _executor
        _executor = None

    if executor is not None:
        await asyncio.to_thread(
            executor.shutdown,
            wait=True,
            cancel_futures=True,
        )
