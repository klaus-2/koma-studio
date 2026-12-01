from __future__ import annotations

import asyncio
import logging
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass, field

from fastapi import HTTPException, Request

logger = logging.getLogger(__name__)

_DISCONNECT_POLL_SECONDS = 0.25
_EXECUTION_ID_HEADER = "x-koma-execution-id"


class ExecutionCancelledError(RuntimeError):
    """Raised cooperatively when the client disconnects or cancels execution."""


_current_cancel_event: ContextVar[threading.Event | None] = ContextVar(
    "koma_current_cancel_event", default=None
)
_current_execution_id: ContextVar[str | None] = ContextVar(
    "koma_current_execution_id", default=None
)


def get_current_cancel_event() -> threading.Event | None:
    return _current_cancel_event.get()


def get_current_execution_id() -> str | None:
    return _current_execution_id.get()


def is_current_execution_cancelled() -> bool:
    event = _current_cancel_event.get()
    return event is not None and event.is_set()


def raise_if_cancelled(cancel_event: threading.Event | None = None) -> None:
    event = cancel_event if cancel_event is not None else _current_cancel_event.get()
    if event is not None and event.is_set():
        raise ExecutionCancelledError("Execution cancelled by client.")


@dataclass(slots=True)
class ActiveExecution:
    execution_id: str
    stage: str
    model_key: str | None = None
    started_at: float = field(default_factory=time.time)
    cancel_event: threading.Event = field(default_factory=threading.Event)
    active_workers: int = 0
    request_finished: bool = False
    on_cancel: Callable[[], None] | None = None


class ActiveExecutionRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, ActiveExecution] = {}

    def register(
        self,
        stage: str,
        *,
        execution_id: str | None = None,
        model_key: str | None = None,
        cancel_event: threading.Event | None = None,
        on_cancel: Callable[[], None] | None = None,
    ) -> ActiveExecution:
        resolved_id = (execution_id or "").strip() or uuid.uuid4().hex
        entry = ActiveExecution(
            execution_id=resolved_id,
            stage=stage,
            model_key=model_key,
            cancel_event=cancel_event or threading.Event(),
            on_cancel=on_cancel,
        )
        with self._lock:
            self._entries[resolved_id] = entry
        return entry

    def enter_worker(self, execution_id: str | None) -> None:
        if not execution_id:
            return
        with self._lock:
            entry = self._entries.get(execution_id)
            if entry is not None:
                entry.active_workers += 1

    def exit_worker(self, execution_id: str | None) -> None:
        if not execution_id:
            return
        with self._lock:
            entry = self._entries.get(execution_id)
            if entry is None:
                return
            entry.active_workers = max(0, entry.active_workers - 1)
            if entry.request_finished and entry.active_workers == 0:
                self._entries.pop(execution_id, None)

    def finish_request(self, execution_id: str | None) -> None:
        if not execution_id:
            return
        with self._lock:
            entry = self._entries.get(execution_id)
            if entry is None:
                return
            entry.request_finished = True
            if entry.active_workers == 0:
                self._entries.pop(execution_id, None)

    def cancel(self, execution_id: str | None = None) -> tuple[int, int]:
        callbacks: list[Callable[[], None]] = []
        signalled = 0
        with self._lock:
            targets = (
                [self._entries[execution_id]]
                if execution_id and execution_id in self._entries
                else ([] if execution_id else list(self._entries.values()))
            )
            for entry in targets:
                if not entry.cancel_event.is_set():
                    signalled += 1
                entry.cancel_event.set()
                if entry.on_cancel is not None:
                    callbacks.append(entry.on_cancel)
            remaining = len(self._entries)

        for callback in callbacks:
            try:
                callback()
            except Exception:
                logger.warning("execution.cancel_callback_failed", exc_info=True)
        return signalled, remaining

    def active_count(self) -> int:
        with self._lock:
            return len(self._entries)

    def active_snapshots(self) -> list[dict[str, object]]:
        now = time.time()
        with self._lock:
            return [
                {
                    "executionId": entry.execution_id,
                    "stage": entry.stage,
                    "modelKey": entry.model_key,
                    "elapsedSeconds": round(max(0.0, now - entry.started_at), 2),
                    "cancelled": entry.cancel_event.is_set(),
                    "activeWorkers": entry.active_workers,
                    "requestFinished": entry.request_finished,
                }
                for entry in self._entries.values()
            ]


_REGISTRY = ActiveExecutionRegistry()


def get_execution_registry() -> ActiveExecutionRegistry:
    return _REGISTRY


async def _watch_disconnect(
    request: Request,
    entry: ActiveExecution,
    done_event: asyncio.Event,
) -> None:
    try:
        while not done_event.is_set() and not entry.cancel_event.is_set():
            if await request.is_disconnected():
                logger.info(
                    "execution.client_disconnected",
                    extra={
                        "execution_id": entry.execution_id,
                        "stage": entry.stage,
                        "model_key": entry.model_key,
                    },
                )
                entry.cancel_event.set()
                if entry.on_cancel is not None:
                    try:
                        entry.on_cancel()
                    except Exception:
                        logger.warning("execution.disconnect_callback_failed", exc_info=True)
                return
            await asyncio.sleep(_DISCONNECT_POLL_SECONDS)
    except (RuntimeError, OSError):
        return


async def run_cancellable_request[T](
    request: Request,
    *,
    stage: str,
    operation: Callable[[], Awaitable[T]],
    model_key: str | None = None,
    on_cancel: Callable[[], None] | None = None,
) -> T:
    registry = get_execution_registry()
    header_id = request.headers.get(_EXECUTION_ID_HEADER)
    entry = registry.register(
        stage,
        execution_id=header_id,
        model_key=model_key,
        on_cancel=on_cancel,
    )
    event_token = _current_cancel_event.set(entry.cancel_event)
    id_token = _current_execution_id.set(entry.execution_id)
    done_event = asyncio.Event()
    watcher = asyncio.create_task(_watch_disconnect(request, entry, done_event))
    try:
        return await operation()
    except asyncio.CancelledError:
        entry.cancel_event.set()
        if on_cancel is not None:
            try:
                on_cancel()
            except Exception:
                logger.warning("execution.cancelled_callback_failed", exc_info=True)
        raise
    except ExecutionCancelledError as exc:
        logger.info(
            "execution.cancelled",
            extra={
                "execution_id": entry.execution_id,
                "stage": stage,
                "model_key": model_key,
            },
        )
        raise HTTPException(status_code=499, detail=str(exc)) from exc
    finally:
        done_event.set()
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
        _current_execution_id.reset(id_token)
        _current_cancel_event.reset(event_token)
        registry.finish_request(entry.execution_id)
