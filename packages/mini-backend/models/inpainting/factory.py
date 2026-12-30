from __future__ import annotations

import logging
from pathlib import Path
from typing import Final, TypedDict

from core.device import (
    DeviceInfo,
    build_cpu_device_info,
    get_device_info,
    is_low_vram_gpu,
    register_gpu_cache_releaser,
    release_onnx_gpu_memory,
    get_provider_specs,
    OnnxProviderSpec,
    freeze_provider_specs,
    FrozenOnnxProviderSpec,
)
from core.engine_idle import register_idle_cache
from core.models_store import model_is_installed
from models.engine_cache import LruEngineCache
from models.image_edit.qwen_runtime import find_sd_cli
from models.image_edit.registry import LOCAL_IMAGE_EDIT_SPECS, QWEN_TURBO_ID
from models.image_edit.storage import local_image_edit_runtime_ready
from models.inpainting.base_inpainter import BaseInpainter
from models.inpainting.registry import (
    AUTO_PREFERENCE,
    INPAINT_MODEL_SPECS,
    InpaintModelSpec,
)
from models.inpainting.storage import (
    inpainting_runtime_ready,
    resolve_inpainting_model_path,
)

logger = logging.getLogger(__name__)

_CPU_PROVIDERS: tuple[str, ...] = ("CPUExecutionProvider",)

type CacheKey = tuple[
    str,
    tuple[FrozenOnnxProviderSpec, ...],
    Path,
    int,
    int,
    int,
    int,
]

_cache: LruEngineCache[CacheKey, BaseInpainter] = LruEngineCache(4, exempt_mru=False)


class InpaintingModelOption(TypedDict):
    key: str
    name: str
    device: str
    use_case: str
    quality: str
    implemented: bool
    available: bool


class NoInpaintModelAvailableError(FileNotFoundError):
    """No installed inpainting model has an available runtime payload."""


_ENGINE_CLASS_NAMES: Final[tuple[str, ...]] = (
    "AOTInpainter",
    "LaMaInpainter",
    "LaMaLargeOnnxInpainter",
    "MiGanInpainter",
)


def __getattr__(name: str) -> object:
    """PEP 562 lazy resolution for the historical engine class attributes.

    Keeps ``factory.AOTInpainter`` / ``factory.LaMaInpainter`` addressable —
    the monkeypatch surface of the existing factory tests and the shape of
    the old top-level imports — without importing the heavy engine modules
    (cv2/ONNX runtimes) at import time.
    """
    if name in _ENGINE_CLASS_NAMES:
        return _inpainter_class(name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _inpainter_class(name: str) -> type[BaseInpainter]:
    """Resolve an inpainting engine class at build time, never at import time.

    Resolution mirrors the previous import-time binding: a value already set
    on this module (test patches such as ``patch.object(factory,
    "LaMaInpainter")``) wins; otherwise the engine module is imported
    lazily and read through ``module.attr`` — never ``from X import Y``
    inside a function, so patching the engine module also keeps working.
    """
    bound: type[BaseInpainter] | None = globals().get(name)
    if bound is not None:
        return bound
    if name == "AOTInpainter":
        import models.inpainting.aot.inpainter as _mod

        engine_class: type[BaseInpainter] = _mod.AOTInpainter
    elif name == "LaMaInpainter":
        import models.inpainting.lama.inpainter as _mod

        engine_class = _mod.LaMaInpainter
    elif name == "LaMaLargeOnnxInpainter":
        import models.inpainting.lama_large_onnx as _mod

        engine_class = _mod.LaMaLargeOnnxInpainter
    elif name == "MiGanInpainter":
        import models.inpainting.migan as _mod

        engine_class = _mod.MiGanInpainter
    else:
        raise AttributeError(f"unknown inpainting engine class: {name}")
    return engine_class


def _is_available(spec: InpaintModelSpec) -> bool:
    return model_is_installed(spec.key) and inpainting_runtime_ready(spec.key)


def is_qwen_inpainter(model_key: str | None) -> bool:
    return (model_key or "").strip().lower() == QWEN_TURBO_ID


def _qwen_ready() -> bool:
    return local_image_edit_runtime_ready(QWEN_TURBO_ID) and find_sd_cli() is not None


def list_inpainting_models(has_gpu: bool) -> list[InpaintingModelOption]:
    del has_gpu
    options = [
        InpaintingModelOption(
            key=spec.key,
            name=spec.name,
            device=spec.device,
            use_case=spec.use_case,
            quality=spec.quality,
            implemented=True,
            available=_is_available(spec),
        )
        for spec in INPAINT_MODEL_SPECS.values()
    ]
    if _qwen_ready():
        options.append(InpaintingModelOption(
            key=QWEN_TURBO_ID,
            name=LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].name,
            device="cpu_gpu",
            use_case="Local generative cleanup inside the mask. Research and evaluation only.",
            quality="generative",
            implemented=True,
            available=True,
        ))
    return options


def _resolve_model_key(requested: str | None) -> str:
    available = {
        key
        for key, spec in INPAINT_MODEL_SPECS.items()
        if _is_available(spec)
    }
    if not available:
        raise NoInpaintModelAvailableError(
            "No installed inpainting model is available"
        )

    normalized = (requested or "auto").strip().lower() or "auto"
    if normalized in available:
        return normalized

    selected = next(
        (candidate for candidate in AUTO_PREFERENCE if candidate in available),
        min(available),
    )
    if normalized != "auto":
        logger.warning(
            "inpainting.model_fallback",
            extra={
                "selected_model": selected,
                "fallback_reason": (
                    "not_installed"
                    if normalized in INPAINT_MODEL_SPECS
                    else "unknown_model"
                ),
            },
        )
    return selected


def _plain_providers(
    device: DeviceInfo,
) -> tuple[OnnxProviderSpec, ...]:
    return get_provider_specs(device)


def _build(
    spec: InpaintModelSpec,
    model_path: Path,
    providers: tuple[OnnxProviderSpec, ...],
) -> BaseInpainter:
    if spec.key == "aot":
        return _inpainter_class("AOTInpainter")(
            model_path=model_path, providers=providers
        )
    if spec.key == "migan_onnx":
        return _inpainter_class("MiGanInpainter")(
            model_path=model_path, providers=providers
        )
    if spec.key == "lama_large_onnx":
        return _inpainter_class("LaMaLargeOnnxInpainter")(
            model_path=model_path,
            providers=providers,
            key=spec.key,
            name=spec.name,
            output_range=spec.output_range,
        )

    return _inpainter_class("LaMaInpainter")(
        model_path=model_path,
        providers=providers,
        key=spec.key,
        name=spec.name,
        output_range=spec.output_range,
    )


def get_inpainter(
    has_gpu: bool,
    image_complexity: str | None = None,
    model_key: str | None = None,
    device_info: DeviceInfo | None = None,
) -> BaseInpainter:
    """Synchronous factory; invoke from a worker when called by async code."""
    del image_complexity

    device = device_info if device_info is not None else get_device_info()
    if not has_gpu and device.has_gpu:
        device = build_cpu_device_info(
            device,
            fallback_reason="gpu_disabled_for_inpainting_stage",
        )

    if is_qwen_inpainter(model_key):
        if not _qwen_ready():
            raise NoInpaintModelAvailableError("Install the complete Qwen-Image 2.1 Turbo bundle and sd-cli in Models.")
        from models.inpainting.qwen import QwenInpainter

        return QwenInpainter(device, prefer_cpu=not has_gpu)

    spec = INPAINT_MODEL_SPECS[_resolve_model_key(model_key)]
    providers = _CPU_PROVIDERS if spec.cpu_only else _plain_providers(device)
    model_path = resolve_inpainting_model_path(spec.key)

    if model_path is None:
        raise NoInpaintModelAvailableError(
            f"{spec.key}: model payload is unavailable"
        )

    try:
        resolved_path = model_path.resolve(strict=True)
        if not resolved_path.is_file():
            raise NoInpaintModelAvailableError(
                f"{spec.key}: model payload is not a regular file"
            )
        stat = resolved_path.stat()
    except OSError as exc:
        raise NoInpaintModelAvailableError(
            f"{spec.key}: model payload cannot be accessed"
        ) from exc

    cache_key: CacheKey = (
        spec.key,
        freeze_provider_specs(providers),
        resolved_path,
        stat.st_dev,
        stat.st_ino,
        stat.st_mtime_ns,
        stat.st_size,
    )
    def build_inpainter() -> BaseInpainter:
        if device.has_gpu and not spec.cpu_only and is_low_vram_gpu(device):
            release_onnx_gpu_memory(exclude=(clear_inpainter_cache,))
        return _build(spec, resolved_path, providers)

    return _cache.get_or_build(cache_key, build_inpainter)


@register_gpu_cache_releaser
def clear_inpainter_cache() -> None:
    _cache.clear()


register_idle_cache("inpainting", _cache)


def get_inpainter_cache_size() -> int:
    return len(_cache)
