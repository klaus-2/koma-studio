"""Bounded execution of synchronous inference work.

Inputs remain borrowed until completion, including when the caller cancels.
The application lifespan must await shutdown_inference_workers() at shutdown.
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
import os
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Final

from core.cancellation import (
    get_current_cancel_event,
    get_current_execution_id,
    get_execution_registry,
)
from core.denormals import flush_denormals_on_current_thread
from core.device import acquire_gpu_memory_lease, release_gpu_memory_lease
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
