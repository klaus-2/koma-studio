"""GPU memory release, cache releasers, and lease accounting.

Split out of ``core.device`` (facade) — import symbols from ``core.device``.
Internal calls resolve ``gc`` through the facade so pytest monkeypatches of
``core.device.gc`` keep affecting release behaviour.
"""

from __future__ import annotations

from collections.abc import Callable, Collection
import gc
import logging
import sys
from types import ModuleType
import threading

LOGGER = logging.getLogger("mini-backend")


def _facade() -> ModuleType:
    """The ``core.device`` facade module (falls back to this module when imported standalone)."""
    return sys.modules.get("core.device") or sys.modules[__name__]


# GPU cache releasers registered by the modules that own model caches
# (models/*/factory.py, routers/pipeline.py). This inversion keeps core
# device code from importing models.* or routers.*.
_gpu_cache_releasers: list[Callable[[], None]] = []
_gpu_cache_releasers_lock = threading.Lock()

_oom_transition_releasers: list[Callable[[], None]] = []
_oom_transition_releasers_lock = threading.Lock()


def register_gpu_cache_releaser(release: Callable[[], None]) -> Callable[[], None]:
    """Decorator: modules owning InferenceSession/torch caches register their
    clear function here, so core never imports models/* or routers/*."""
    with _gpu_cache_releasers_lock:
        _gpu_cache_releasers.append(release)
    return release


def unregister_gpu_cache_releaser(release: Callable[[], None]) -> None:
    with _gpu_cache_releasers_lock:
        try:
            _gpu_cache_releasers.remove(release)
        except ValueError:
            pass


def register_oom_transition_releaser(release: Callable[[], None]) -> Callable[[], None]:
    with _oom_transition_releasers_lock:
        _oom_transition_releasers.append(release)
    return release


def unregister_oom_transition_releaser(release: Callable[[], None]) -> None:
    with _oom_transition_releasers_lock:
        try:
            _oom_transition_releasers.remove(release)
        except ValueError:
            pass


def run_oom_transition_releasers() -> None:
    with _oom_transition_releasers_lock:
        releasers = tuple(_oom_transition_releasers)
    for release in releasers:
        try:
            release()
        except Exception:  # noqa: BLE001
            LOGGER.exception("OOM transition releaser failed")


_gpu_lease_lock = threading.Lock()
_gpu_lease_count = 0


def acquire_gpu_memory_lease() -> None:
    global _gpu_lease_count
    with _gpu_lease_lock:
        _gpu_lease_count += 1


def release_gpu_memory_lease() -> None:
    global _gpu_lease_count
    with _gpu_lease_lock:
        _gpu_lease_count -= 1


def active_gpu_memory_leases() -> int:
    with _gpu_lease_lock:
        return _gpu_lease_count


def release_gpu_memory(*, force: bool = False) -> None:
    """Release cached GPU memory after an inference operation.

    Calls gc.collect() to free Python-level cyclic references, then
    torch.cuda.empty_cache() + ipc_collect() to return unused cached VRAM
    back to the CUDA allocator pool.  Safe to call unconditionally — if
    torch is not installed or CUDA is unavailable, errors are silently
    suppressed.
    """
    if not force:
        with _gpu_lease_lock:
            if _gpu_lease_count > 0:
                return
    facade = _facade()
    if force:
        facade.gc.collect()
    else:
        facade.gc.collect(0)
    try:
        import torch  # noqa: PLC0415 - optional heavy dependency
    except (ImportError, OSError):
        return
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            if force:
                torch.cuda.ipc_collect()
    except RuntimeError:
        LOGGER.debug("torch CUDA cache release failed", exc_info=True)


def release_onnx_gpu_memory(
    *,
    exclude: Collection[Callable[[], None]] = (),
) -> None:
    """Release ONNX Runtime GPU memory by clearing registered model caches.

    ONNX Runtime holds GPU memory in its CUDA allocator even after
    inference completes. Factories that hold InferenceSession references
    register their clear function via ``register_gpu_cache_releaser``, so
    this function clears every cache without importing models/* or routers/*.
    """
    excluded = set(exclude)
    with _gpu_cache_releasers_lock:
        releasers = tuple(_gpu_cache_releasers)
    for release in releasers:
        if release in excluded:
            continue
        try:
            release()
        except Exception:  # noqa: BLE001 - one broken cache must not block the others
            LOGGER.exception("GPU cache releaser failed")
    _facade().release_gpu_memory(force=True)
