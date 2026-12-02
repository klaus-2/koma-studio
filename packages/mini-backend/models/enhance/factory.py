from __future__ import annotations

import logging
from typing import Any

import numpy as np

from core.device import (
    DeviceInfo,
    build_cpu_device_info,
    get_device_info,
    get_onnx_execution_providers,
    register_gpu_cache_releaser,
)
from core.engine_idle import register_idle_cache
from core.models_store import model_is_installed
from models.engine_cache import LruEngineCache

from .base_engine import BaseEnhancer
from .engine import OnnxImageEnhancer, clear_enhancer_sessions
from .storage import (
    enhance_runtime_ready,
    get_enhance_model_spec,
    list_enhance_model_specs,
    resolve_enhance_model_path,
)


_ENHANCER_CACHE: LruEngineCache[tuple[str, str], BaseEnhancer] = LruEngineCache(
    max_size=4, exempt_mru=False
)


@register_gpu_cache_releaser
def clear_enhancer_cache() -> None:
    _ENHANCER_CACHE.clear()
    clear_enhancer_sessions()


register_idle_cache("enhancer", _ENHANCER_CACHE)


def list_enhancement_models(has_gpu: bool) -> list[dict[str, Any]]:
    _ = has_gpu
    options: list[dict[str, Any]] = []
    for item in list_enhance_model_specs():
        key = str(item["key"])
        options.append({
            "key": key,
            "name": item["name"],
            "scale": item["scale"],
            "profile": item["profile"],
            "runtime_family": item["runtime_family"],
            "install_strategy": item["install_strategy"],
            "recommended": bool(item.get("recommended", False)),
            "available": bool(model_is_installed(key) and enhance_runtime_ready(key)),
        })
    return options


def _resolve_model_key(model_key: str | None) -> str:
    requested = (model_key or "waifu2x_swin_unet_art_scan_2x").strip().lower()
    spec = get_enhance_model_spec(requested)
    if spec["install_strategy"] == "manual_import" and not model_is_installed(requested):
        raise FileNotFoundError(
            f"Model '{requested}' has not been imported yet. Import a local ONNX file before using it.",
        )
    if not model_is_installed(requested) or not enhance_runtime_ready(requested):
        raise FileNotFoundError(
            f"Enhance model '{requested}' is not installed. Install it in the Model Manager before continuing.",
        )
    return requested


def get_enhancer(
    has_gpu: bool,
    model_key: str | None = None,
    device_info: DeviceInfo | None = None,
) -> BaseEnhancer:
    device = device_info or get_device_info()
    if not has_gpu and device.has_gpu:
        device = build_cpu_device_info(device, fallback_reason="gpu_disabled_for_enhance_stage")
    selected_key = _resolve_model_key(model_key)
    provider_key = device.onnx_provider or ("CUDAExecutionProvider" if device.has_gpu else "CPUExecutionProvider")
    cache_key = (selected_key, provider_key)

    def build() -> BaseEnhancer:
        model_path = resolve_enhance_model_path(selected_key)
        if model_path is None or not model_path.exists():
            raise FileNotFoundError(f"ONNX file for model '{selected_key}' was not found.")

        spec = get_enhance_model_spec(selected_key)
        return OnnxImageEnhancer(
            key=selected_key,
            model_path=model_path,
            scale=int(spec["scale"]),
            providers=get_onnx_execution_providers(device),
        )

    return _ENHANCER_CACHE.get_or_build(cache_key, build)


async def pre_denoise_image(
    image: np.ndarray,
    *,
    has_gpu: bool = True,
    model_key: str = "scunet_denoise_1x",
) -> np.ndarray:
    if not model_is_installed(model_key) or not enhance_runtime_ready(model_key):
        logging.getLogger(__name__).warning(
            "enhance.pre_denoise_skipped_uninstalled",
            extra={"model_key": model_key},
        )
        return image
    enhancer = get_enhancer(has_gpu=has_gpu, model_key=model_key)
    return await enhancer.enhance(image)
