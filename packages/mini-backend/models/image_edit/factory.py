from __future__ import annotations

import logging
from typing import Final, TypedDict

from core.device import (
    DeviceInfo,
    get_device_info,
    register_gpu_cache_releaser,
    resolve_torch_device,
    torch_device_cache_key,
)
from core.engine_idle import register_idle_cache
from core.models_store import model_is_installed
from models.engine_cache import LruEngineCache
from models.image_edit.engine import (
    LocalImageEditEngine, set_image_edit_cache_invalidate,
)
from models.image_edit.registry import (
    LOCAL_IMAGE_EDIT_SPECS,
    QWEN_TURBO_ID,
    LocalImageEditCompatibility,
    extract_local_image_edit_model_id,
    get_local_image_edit_spec,
)
from models.image_edit.storage import local_image_edit_runtime_ready

logger = logging.getLogger(__name__)


class LocalImageEditOption(TypedDict):
    key: str
    name: str
    device: str
    use_case: str
    implemented: bool
    available: bool
    min_vram_gb: int
    hf_repo: str
    compatibility: LocalImageEditCompatibility
    license: str
    default_steps: int
    default_guidance_scale: float


_ENGINE_CACHE: Final[LruEngineCache[tuple[str, str], LocalImageEditEngine]] = LruEngineCache(
    max_size=1, exempt_mru=False
)
register_idle_cache("image_edit", _ENGINE_CACHE)


@register_gpu_cache_releaser
def clear_image_edit_cache() -> None:
    _ENGINE_CACHE.clear()


set_image_edit_cache_invalidate(clear_image_edit_cache)


def get_local_image_edit_cache_size() -> int:
    return len(_ENGINE_CACHE)


def get_local_image_edit_engine(
    model_key: str,
    *,
    device_info: DeviceInfo | None = None,
    prefer_cpu: bool = False,
) -> LocalImageEditEngine:
    model_id = extract_local_image_edit_model_id(model_key)
    if model_id is None:
        raise ValueError(f"Unsupported local image-edit model: {model_key!r}")
    resolved_device = device_info if device_info is not None else get_device_info()
    target = resolve_torch_device(resolved_device, prefer_cpu=prefer_cpu)
    cache_key = (model_id, torch_device_cache_key(resolved_device, target))
    return _ENGINE_CACHE.get_or_build(
        cache_key,
        lambda: LocalImageEditEngine(
            model_id,
            on_invalidate=clear_image_edit_cache,
            device_info=resolved_device,
            prefer_cpu=prefer_cpu,
        ),
    )


def list_local_image_edit_models(*, has_gpu: bool) -> list[LocalImageEditOption]:
    from models.image_edit.qwen_turbo import find_sd_cli
    from models.image_edit.sdcpp_server import find_sd_server_binary  # noqa: PLC0415

    device = "cuda" if has_gpu else "cpu"
    sd_server_available: bool | None = None
    items: list[LocalImageEditOption] = []
    for spec in LOCAL_IMAGE_EDIT_SPECS.values():
        available = model_is_installed(spec.key) and local_image_edit_runtime_ready(spec.key)
        if available and spec.key == QWEN_TURBO_ID:
            available = find_sd_cli() is not None
        elif available and spec.backend == "sdcpp":
            if sd_server_available is None:
                sd_server_available = find_sd_server_binary() is not None
            available = sd_server_available
        items.append(
            LocalImageEditOption(
                key=spec.key,
                name=spec.name,
                device=device,
                use_case=spec.use_case,
                implemented=True,
                available=available,
                min_vram_gb=spec.min_vram_gb,
                hf_repo=spec.hf_repo,
                compatibility=spec.compatibility,
                license=spec.license,
                default_steps=spec.default_steps,
                default_guidance_scale=spec.default_guidance_scale,
            )
        )
    return items
