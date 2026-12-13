"""Model inpainting with GPU→CPU out-of-memory fallback.

This module is the *only* place that talks to the inpainter runtime. It turns
whatever the native backends raise (torch, onnxruntime) into a closed
hierarchy of domain exceptions so the HTTP layer never inspects raw errors.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Literal

from core.cancellation import ExecutionCancelledError
from core.device import DeviceInfo
from core.runtime_errors import (
    is_gpu_runtime_fallback_error,
    is_insufficient_memory_error,
)
from models.execution import InferenceBusyError
from models.geometry import BBox
from models.inpainting.base_inpainter import InpaintConfig
from models.inpainting.factory import get_inpainter
from services.device_fallback import (
    GPU_OOM_FALLBACK_REASON,
    GPU_OOM_REASON,
    CpuFallbackFailedError,
    ExecutionFailedError,
    run_with_cpu_fallback,
)
from services.generative_crop_escalation import escalate_complex_clusters
from utils.image_codec import MaskImage, RGBImage, encode_png
from utils.inpaint_heuristics import (
    apply_need_inpaint_heuristic,
    apply_three_tier_preparation,
)

if TYPE_CHECKING:
    from models.segmentation.hi_sam_glyph import PageGlyphMap

logger = logging.getLogger(__name__)

STAGE: Final = "inpaint"
SOLID_FILL_STRATEGY_LABEL: Final = "solid-fill"

type FallbackKind = Literal[
    "gpu_oom_to_cpu",
    "gpu_runtime_error_to_cpu",
    "onnx_ep_fallback_to_cpu",
] | str


class InpaintError(Exception):
    """Base class for every inpainting execution failure."""


class InpaintModelMissingError(InpaintError):
    """Model weights are not installed locally."""


class InpaintInvalidRequestError(InpaintError):
    """The inpainter rejected the request (bad configuration or input)."""


class InpaintRuntimeError(InpaintError):
    """Unexpected failure inside the inference runtime."""


class GpuOutOfMemoryError(InpaintError):
    def __init__(self, original: BaseException) -> None:
        super().__init__(str(original))
        self.original = original


class InpaintFallbackFailedError(InpaintError):
    def __init__(
        self,
        *,
        gpu_error: BaseException,
        cpu_error: InpaintError,
        fallback_reason: str = GPU_OOM_REASON,
    ) -> None:
        reason_label = (
            "GPU out of memory"
            if fallback_reason == GPU_OOM_REASON
            else f"GPU failure ({fallback_reason})"
        )
        super().__init__(f"{reason_label} and CPU fallback failed: {cpu_error}")
        self.gpu_error = gpu_error
        self.cpu_error = cpu_error
        self.fallback_reason = fallback_reason


@dataclass(frozen=True, slots=True)
class InpaintOutcome:
    image_rgb: RGBImage
    model_label: str
    hd_strategy_label: str
    executed_model_key: str | None = None
    fallback: FallbackKind | None = None

    def headers(self, *, mask_dilation: int) -> dict[str, str]:
        headers = {
            "X-Inpaint-Model": self.model_label,
            "X-Mask-Dilation": str(mask_dilation),
            "X-HD-Strategy": self.hd_strategy_label,
        }
        if self.fallback is not None and self.executed_model_key is not None:
            headers["X-Koma-Execution-Fallback"] = self.fallback
            headers["X-Koma-Execution-Stage"] = STAGE
            headers["X-Koma-Execution-Model"] = self.executed_model_key
        return headers


@dataclass(frozen=True, slots=True)
class _Execution:
    image_rgb: RGBImage
    model_key: str
    fallback: FallbackKind | None


def resolve_has_gpu(device: DeviceInfo, use_gpu: bool | None) -> bool:
    return device.has_gpu if use_gpu is None else use_gpu


def build_inpaint_config(options) -> InpaintConfig:
    return InpaintConfig(
        hd_strategy=options.hd_strategy,
        hd_strategy_resize_limit=options.hd_strategy_resize_limit,
        hd_strategy_crop_margin=options.hd_strategy_crop_margin,
        hd_strategy_crop_trigger_size=options.hd_strategy_crop_trigger_size,
    )


@dataclass(frozen=True, slots=True)
class CleanBufferPatch:
    region_id: str
    bbox: BBox
    buffer_bbox: BBox
    png_base64: str


def build_non_destructive_clean_buffers(
    cleaned_rgb: RGBImage,
    regions: Sequence[tuple[str, BBox]],
    *,
    buffer_px: int = 256,
) -> list[CleanBufferPatch]:
    import base64

    img_h, img_w = cleaned_rgb.shape[:2]
    patches: list[CleanBufferPatch] = []
    for region_id, (x1, y1, x2, y2) in regions:
        bx1 = max(0, x1 - buffer_px)
        by1 = max(0, y1 - buffer_px)
        bx2 = min(img_w, x2 + buffer_px)
        by2 = min(img_h, y2 + buffer_px)
        if bx2 <= bx1 or by2 <= by1:
            continue
        crop = cleaned_rgb[by1:by2, bx1:bx2]
        png_bytes = encode_png(crop)
        patches.append(
            CleanBufferPatch(
                region_id=region_id,
                bbox=(x1, y1, x2, y2),
                buffer_bbox=(bx1, by1, bx2, by2),
                png_base64=base64.b64encode(png_bytes).decode("ascii"),
            )
        )
    return patches


async def inpaint_masked_image(
    *,
    rgb_image: RGBImage,
    mask: MaskImage,
    options,
    device: DeviceInfo,
    glyph_map: PageGlyphMap | None = None,
) -> InpaintOutcome:
    """Solid-fill what the heuristic can; send the remainder to the model."""
    tier2_mode = str(getattr(options, "tier2_mode", "none") or "none")
    bg_type = getattr(options, "bg_type", None)
    if tier2_mode in {"auto", "harmonic", "shiftmap", "frosted"}:
        heuristic = await asyncio.to_thread(
            apply_three_tier_preparation,
            rgb_image,
            mask,
            tier2_mode=tier2_mode,  # type: ignore[arg-type]
            bg_type=bg_type,
        )
    else:
        heuristic = await asyncio.to_thread(apply_need_inpaint_heuristic, rgb_image, mask)
    if not heuristic.needs_model_inpaint:
        return InpaintOutcome(
            image_rgb=heuristic.image_rgb,
            model_label=heuristic.method_label,
            hd_strategy_label=SOLID_FILL_STRATEGY_LABEL,
        )

    config = build_inpaint_config(options)
    execution = await _inpaint_with_cpu_fallback(
        image_rgb=heuristic.image_rgb,
        mask=heuristic.remaining_mask,
        config=config,
        model_key=options.model_key,
        device=device,
        has_gpu=resolve_has_gpu(device, options.use_gpu),
    )
    output_rgb = execution.image_rgb
    model_label = (
        execution.model_key
        if heuristic.filled_components == 0
        else f"hybrid:{execution.model_key}"
    )

    escalation_model_key = getattr(options, "escalation_model_key", None)
    if escalation_model_key:
        escalated = await escalate_complex_clusters(
            orig_rgb=rgb_image,
            base_inpainted_rgb=output_rgb,
            mask=heuristic.remaining_mask,
            model_key=str(escalation_model_key),
            complexity_threshold=float(getattr(options, "escalation_complexity_threshold", 0.65)),
            glyph_map=glyph_map,
            glyph_only_composite=bool(getattr(options, "glyph_only_composite", glyph_map is not None)),
        )
        if escalated.escalated_clusters > 0:
            output_rgb = escalated.image_rgb
            model_label = f"{model_label}+escalated"

    return InpaintOutcome(
        image_rgb=output_rgb,
        model_label=model_label,
        hd_strategy_label=config.hd_strategy.value,
        executed_model_key=execution.model_key,
        fallback=execution.fallback,
    )


def _as_inpaint_error(error: BaseException) -> InpaintError:
    if isinstance(error, InpaintError):
        return error
    return InpaintRuntimeError(str(error))


def _as_gpu_oom(error: BaseException) -> GpuOutOfMemoryError:
    if isinstance(error, GpuOutOfMemoryError):
        return error
    return GpuOutOfMemoryError(error)


async def _inpaint_with_cpu_fallback(
    *,
    image_rgb: RGBImage,
    mask: MaskImage,
    config: InpaintConfig,
    model_key: str | None,
    device: DeviceInfo,
    has_gpu: bool,
) -> _Execution:
    async def operation(device_info: DeviceInfo, use_gpu: bool) -> tuple[RGBImage, str]:
        return await _run_inpainter(
            has_gpu=use_gpu,
            device=device_info,
            model_key=model_key,
            image_rgb=image_rgb,
            mask=mask,
            config=config,
        )

    try:
        outcome = await run_with_cpu_fallback(
            operation,
            device=device,
            use_gpu=has_gpu,
            stage=STAGE,
        )
    except CpuFallbackFailedError as exc:
        gpu_error: BaseException = (
            _as_gpu_oom(exc.gpu_error)
            if exc.fallback_reason == GPU_OOM_REASON
            else exc.gpu_error
        )
        raise InpaintFallbackFailedError(
            gpu_error=gpu_error,
            cpu_error=_as_inpaint_error(exc.cpu_error),
            fallback_reason=exc.fallback_reason,
        ) from exc
    except ExecutionFailedError as exc:
        raise _as_inpaint_error(exc.original) from exc

    return _Execution(
        image_rgb=outcome.result[0],
        model_key=outcome.result[1],
        fallback=(
            (outcome.fallback_reason or GPU_OOM_FALLBACK_REASON)
            if outcome.fell_back_to_cpu
            else None
        ),
    )


async def _run_inpainter(
    *,
    has_gpu: bool,
    device: DeviceInfo,
    model_key: str | None,
    image_rgb: RGBImage,
    mask: MaskImage,
    config: InpaintConfig,
) -> tuple[RGBImage, str]:
    try:
        inpainter = get_inpainter(
            has_gpu=has_gpu,
            image_complexity="auto",
            model_key=model_key,
            device_info=device,
        )
        result = await inpainter.inpaint(image_rgb, mask, config)
    except FileNotFoundError as exc:
        raise InpaintModelMissingError(str(exc)) from exc
    except InferenceBusyError:
        raise
    except ExecutionCancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        if is_insufficient_memory_error(exc):
            raise GpuOutOfMemoryError(exc) from exc
        if is_gpu_runtime_fallback_error(exc):
            raise
        if isinstance(exc, RuntimeError):
            raise InpaintInvalidRequestError(str(exc)) from exc
        raise InpaintRuntimeError(f"Inpainting failed: {exc}") from exc
    return result, inpainter.key
