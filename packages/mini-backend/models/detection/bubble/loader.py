from __future__ import annotations

from typing import Final

from core.device import (
    DeviceInfo,
    FrozenOnnxProviderSpec,
    OnnxProviderSpec,
    build_cpu_device_info,
    freeze_provider_specs,
    get_device_info,
    get_provider_specs,
)
from core.engine_idle import register_idle_cache
from core.models_store import model_is_installed
from models.detection.bubble.yolo_bubble import YoloBubbleSegmenter
from models.detection.storage import detection_runtime_ready
from models.engine_cache import LruEngineCache


def _yolo_bubble_weights_ready() -> bool:
    return (
        model_is_installed("yolo_bubble")
        and detection_runtime_ready("yolo_bubble")
    )


def _plain_providers(device_info: DeviceInfo) -> tuple[OnnxProviderSpec, ...]:
    return get_provider_specs(device_info)


_BUBBLE_SEG_CACHE: Final[
    LruEngineCache[tuple[FrozenOnnxProviderSpec, ...], YoloBubbleSegmenter]
] = LruEngineCache(2, exempt_mru=False)


def get_optional_bubble_segmenter(
    *,
    has_gpu: bool = True,
    device_info: DeviceInfo | None = None,
) -> YoloBubbleSegmenter | None:
    """Return a cached ``YoloBubbleSegmenter`` when weights are installed locally, else ``None``."""
    if not _yolo_bubble_weights_ready():
        return None
    device = device_info if device_info is not None else get_device_info()
    if not has_gpu and device.has_gpu:
        device = build_cpu_device_info(device, fallback_reason="gpu_disabled_for_bubble_seg")
    providers = _plain_providers(device)
    if not providers:
        return None
    key = freeze_provider_specs(providers)
    return _BUBBLE_SEG_CACHE.get_or_build(
        key, lambda: YoloBubbleSegmenter(providers=providers)
    )


register_idle_cache("bubble_seg", _BUBBLE_SEG_CACHE)
