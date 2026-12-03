from __future__ import annotations

import asyncio
import os
import weakref
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial

from core.cancellation import raise_if_cancelled

_MAX_NATIVE_JOBS = max(4, min(8, os.cpu_count() or 4))
_EXECUTOR = ThreadPoolExecutor(
    max_workers=_MAX_NATIVE_JOBS,
    thread_name_prefix="mini-image",
)
_LOOP_SEMAPHORES: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)


class ImageWorkerBusyError(RuntimeError):
    """The bounded native-image execution capacity is exhausted."""


def _loop_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _LOOP_SEMAPHORES.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(_MAX_NATIVE_JOBS)
        _LOOP_SEMAPHORES[loop] = sem
    return sem


async def run_native[**P, T](
    function: Callable[P, T],
    /,
    *args: P.args,
    **kwargs: P.kwargs,
) -> T:
    raise_if_cancelled()
    sem = _loop_semaphore()
    try:
        await asyncio.wait_for(sem.acquire(), timeout=120.0)
    except TimeoutError as exc:
        raise ImageWorkerBusyError("Native image workers are busy") from exc

    try:
        raise_if_cancelled()
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(_EXECUTOR, partial(function, *args, **kwargs))
    finally:
        sem.release()
