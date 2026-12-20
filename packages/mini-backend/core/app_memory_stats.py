"""Memory statistics and cache-release helpers for the local API.

Split out of ``app.py``; every public name is re-exported from the facade.
Collaborators that tests monkeypatch on the facade (``importlib``) are read
through ``sys.modules["app"]`` at call time so those patches stay effective.
"""

from __future__ import annotations

import gc
import importlib
import logging
import sys
import tracemalloc
from collections.abc import Callable
from typing import Final, Protocol, TypedDict

import psutil

from core.config import get_config
from core.device import release_gpu_memory, release_onnx_gpu_memory
from core.engine_idle import get_last_sweep_evicted, get_last_sweep_status
from models.detection.factory import clear_detector_cache, get_detector_cache_size
from models.enhance.factory import clear_enhancer_cache
from models.image_edit.factory import clear_image_edit_cache
from models.inpainting.factory import clear_inpainter_cache, get_inpainter_cache_size
from models.ocr.factory import clear_ocr_cache, get_ocr_cache_size
from models.onnx_utils import count_live_onnx_sessions as _count_live_onnx_sessions
from models.segmentation.factory import clear_segmenter_cache, get_segmenter_cache_size
from models.translation.factory import clear_translator_cache, get_translator_cache_size
from pipelines.batch.font_style import clear_font_style_detector
from pipelines.cache_manager import CacheManagerStats
from pipelines.ocr_region_dedup import get_ocr_region_dedup_cache
from routers.ocr import CACHE_MANAGER as OCR_CACHE_MANAGER
from routers.translation import CACHE_MANAGER as TRANSLATION_CACHE_MANAGER

logger = logging.getLogger("mini-backend")

MIB: Final = 1024 * 1024


class _CacheManager(Protocol):
    def stats(self) -> CacheManagerStats: ...
    def clear(self) -> None: ...


class ProcessStats(TypedDict):
    pid: int
    rss_mb: float
    vms_mb: float
    cpu_percent: float
    system_total_mb: float


class GcStats(TypedDict):
    counts: list[int]
    thresholds: list[int]


class TracemallocStats(TypedDict):
    current_mb: float
    peak_mb: float


class GpuStats(TypedDict):
    allocated_mb: float | None
    reserved_mb: float | None
    total_mb: float | None
    free_mb: float | None
    device_used_mb: float | None


class EngineIdleStats(TypedDict):
    timeout_seconds: int
    last_sweep_evicted: dict[str, int]
    last_sweep_ok: bool
    last_sweep_error: str | None
    consecutive_failures: int
    last_sweep_at: float | None


class MemoryStatsPayload(TypedDict):
    process: ProcessStats
    gc: GcStats
    caches: dict[str, int | CacheManagerStats | EngineIdleStats]
    gpu: GpuStats | None
    tracemalloc: TracemallocStats | None


def _facade_importlib() -> importlib.ModuleType:
    """``importlib`` as seen from the facade, so ``patch.object(app.importlib.util, ...)`` holds."""
    facade = sys.modules.get("app")
    if facade is None:
        return importlib
    return getattr(facade, "importlib", importlib)


def _collect_gpu_stats() -> GpuStats | None:
    if _facade_importlib().util.find_spec("torch") is None:
        return None
    from core.device import get_device_info

    device_info = get_device_info()
    if not device_info.acceleration_profile.startswith("nvidia-"):
        return None
    ordinal = getattr(device_info, "ordinal", None)
    if ordinal is None:
        return None
    import torch

    try:
        available = torch.cuda.is_available()
    except Exception as exc:
        logger.debug("gpu availability probe failed: %s", type(exc).__name__)
        return None
    if not available:
        return None

    def probe_mb(name: str, reader: Callable[[int], float]) -> float | None:
        try:
            return round(reader(ordinal) / MIB, 1)
        except Exception as exc:
            logger.debug("gpu %s probe failed: %s", name, type(exc).__name__)
            return None

    def probe_memory() -> tuple[float | None, float | None]:
        try:
            free_bytes, total_bytes = torch.cuda.mem_get_info(ordinal)
        except Exception as exc:
            logger.debug("gpu free-memory probe failed: %s", type(exc).__name__)
            return None, None
        return (
            round(free_bytes / MIB, 1),
            round((total_bytes - free_bytes) / MIB, 1),
        )

    free_mb, device_used_mb = probe_memory()
    return GpuStats(
        allocated_mb=probe_mb("allocated", torch.cuda.memory_allocated),
        reserved_mb=probe_mb("reserved", torch.cuda.memory_reserved),
        total_mb=probe_mb(
            "total", lambda device: torch.cuda.get_device_properties(device).total_memory
        ),
        free_mb=free_mb,
        device_used_mb=device_used_mb,
    )


def _collect_gc_stats() -> GcStats:
    gc.collect()
    return GcStats(
        counts=list(gc.get_count()),
        thresholds=list(gc.get_threshold()),
    )


_PSUTIL_PROCESS: Final = psutil.Process()


def _collect_memory_stats() -> MemoryStatsPayload:
    process = _PSUTIL_PROCESS
    memory = process.memory_info()
    traced = (
        TracemallocStats(
            current_mb=round(tracemalloc.get_traced_memory()[0] / MIB, 2),
            peak_mb=round(tracemalloc.get_traced_memory()[1] / MIB, 2),
        )
        if tracemalloc.is_tracing()
        else None
    )
    sweep_status = get_last_sweep_status()
    return MemoryStatsPayload(
        process=ProcessStats(
            pid=process.pid,
            rss_mb=round(memory.rss / MIB, 1),
            vms_mb=round(memory.vms / MIB, 1),
            cpu_percent=process.cpu_percent(),
            system_total_mb=round(psutil.virtual_memory().total / MIB, 1),
        ),
        gc=_collect_gc_stats(),
        caches={
            "detector": get_detector_cache_size(),
            "ocr": get_ocr_cache_size(),
            "inpainting": get_inpainter_cache_size(),
            "segmentation": get_segmenter_cache_size(),
            "translator": get_translator_cache_size(),
            "ocr_cache_manager": OCR_CACHE_MANAGER.stats(),
            "translation_cache_manager": TRANSLATION_CACHE_MANAGER.stats(),
            "onnx_sessions": _count_live_onnx_sessions(),
            "engine_idle": EngineIdleStats(
                timeout_seconds=get_config().engine_idle_timeout_seconds,
                last_sweep_evicted=get_last_sweep_evicted(),
                last_sweep_ok=sweep_status.ok,
                last_sweep_error=sweep_status.error,
                consecutive_failures=sweep_status.consecutive_failures,
                last_sweep_at=sweep_status.recorded_at,
            ),
        },
        gpu=_collect_gpu_stats(),
        tracemalloc=traced,
    )


_MODEL_CACHE_CLEARERS: Final[tuple[Callable[[], None], ...]] = (
    clear_detector_cache,
    clear_ocr_cache,
    clear_inpainter_cache,
    clear_segmenter_cache,
    clear_translator_cache,
    clear_image_edit_cache,
    clear_enhancer_cache,
    clear_font_style_detector,
)
_REQUEST_CACHE_MANAGERS: Final[tuple[_CacheManager, ...]] = (
    OCR_CACHE_MANAGER,
    TRANSLATION_CACHE_MANAGER,
)


def _clear_all_caches() -> int:
    from models.translation.llama_server import shutdown_llama_server
    from services.dewatermark import clear_dewatermark_cache

    for clear in _MODEL_CACHE_CLEARERS:
        clear()
    for manager in _REQUEST_CACHE_MANAGERS:
        manager.clear()
    clear_dewatermark_cache()
    get_ocr_region_dedup_cache().clear()
    shutdown_llama_server()
    release_onnx_gpu_memory()
    collected = gc.collect()
    release_gpu_memory(force=True)
    return collected
