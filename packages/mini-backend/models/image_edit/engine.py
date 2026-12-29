from __future__ import annotations

import inspect
import logging
from io import BytesIO
from pathlib import Path
from typing import Any, Callable, Sequence

from PIL import Image

from core.cancellation import (
    ExecutionCancelledError,
    get_current_cancel_event,
    raise_if_cancelled,
)
from core.device import (
    DeviceInfo,
    get_device_info,
    release_gpu_memory,
    resolve_torch_device,
    torch_device_ordinal,
)
from models.engine_cache import lease_cached_engine
from models.errors import GpuOutOfMemoryError, InferenceError
from models.execution import run_inference
from models.image_edit.registry import QWEN_TURBO_ID, LocalImageEditModelSpec, get_local_image_edit_spec
from models.image_edit.storage import (
    missing_local_image_edit_files,
    resolve_local_image_edit_model_dir,
)
from models.ocr.common import (
    LazyRuntime,
    ModelFilesMissingError,
    RuntimeDependencyMissingError,
)
from schemas.image_edit import AioAiOptions, ImageEditModelConfig

logger = logging.getLogger(__name__)

_image_edit_cache_invalidate: Callable[[], None] | None = None


def set_image_edit_cache_invalidate(invalidate: Callable[[], None]) -> None:
    global _image_edit_cache_invalidate
    _image_edit_cache_invalidate = invalidate

_ALIGNMENT_PX = 16
_LOW_VRAM_THRESHOLD_BYTES = 16 * 1024**3


class LocalImageEditError(InferenceError):
    pass


def _is_oom_exception(exc: BaseException) -> bool:
    name = type(exc).__name__.lower()
    message = str(exc).lower()
    return "outofmemory" in name or "out of memory" in message or "cuda error: out of memory" in message


def _compact_words(text: str, max_words: int) -> str:
    words = text.split()
    if len(words) <= max_words:
        return " ".join(words)
    return " ".join(words[:max_words])


def _region_bbox_labels(regions: Sequence[dict[str, Any]], limit: int = 8) -> list[str]:
    labels: list[str] = []
    for region in regions[:limit]:
        bbox = region.get("bbox")
        if isinstance(bbox, (list, tuple)) and len(bbox) >= 4:
            labels.append(f"[{int(bbox[0])},{int(bbox[1])},{int(bbox[2])},{int(bbox[3])}]")
    return labels


def _clean_prompt_for_local_model(
    *,
    spec: LocalImageEditModelSpec,
    regions: Sequence[dict[str, Any]],
    additional_instructions: str,
) -> str:
    extra = " ".join(additional_instructions.split())
    if spec.pipeline_kind in {"sd15_instruct_pix2pix", "sd15_instruct_pix2pix_lcm", "sdxl_instruct_pix2pix"}:
        base = (
            "Remove all comic text and sound effects inside speech balloons cleanly "
            "while keeping characters, artwork, line art, and bubble borders unchanged."
        )
        if extra:
            base = f"{base} {extra}"
        return _compact_words(base, 64)

    coords = _region_bbox_labels(regions)
    region_hint = f" Focus on regions {', '.join(coords)}." if coords else ""
    base = (
        "Remove only the existing text, lettering, and sound effects on this comic page. "
        "Reconstruct clean balloon interiors and underlying artwork seamlessly without "
        "altering characters, panel borders, or bubble outlines."
        f"{region_hint}"
    )
    if spec.pipeline_kind == "longcat_image_edit":
        base = (
            "Erase all existing text and lettering cleanly without changing characters, "
            "bubble borders, or panel artwork."
            f"{region_hint}"
        )
    if extra:
        return f"{base} Additional instructions: {extra}"
    return base


def _aio_ai_prompt_for_local_model(
    *,
    spec: LocalImageEditModelSpec,
    regions: Sequence[dict[str, Any]],
    aio_options: AioAiOptions | None,
    source_language: str | None = None,
    target_language: str | None = None,
    additional_instructions: str,
) -> str:
    if spec.compatibility == "clean_only":
        raise LocalImageEditError(
            f"Local model '{spec.name}' ({spec.key}) supports AI Clean only and cannot perform "
            "full AIO IA OCR, translation, and typesetting. Choose FLUX.2 Klein 4B (GGUF Q2_K / Q4_K_M), "
            "Qwen-Image-Edit 2511 (GGUF Q2_K / Q4_K_M), FireRed-Image-Edit 1.1, or LongCat-Image-Edit Turbo."
        )

    source_lang = (source_language or "").strip() or "auto"
    target_lang = (target_language or "").strip() or "pt-BR"
    style_mode = aio_options.style_mode if aio_options else "match_original"
    sfx_mode = aio_options.sfx_mode if aio_options else "translate"
    refine_alignment = aio_options.refine_alignment if aio_options else True

    quoted_entries: list[str] = []
    for idx, region in enumerate(regions[:8], start=1):
        bbox = region.get("bbox")
        raw_text = region.get("translated_text") or region.get("target_text") or ""
        target_text = str(raw_text).strip().replace('"', "'")
        if isinstance(bbox, (list, tuple)) and len(bbox) >= 4:
            box_str = f"[{int(bbox[0])},{int(bbox[1])},{int(bbox[2])},{int(bbox[3])}]"
        else:
            box_str = f"region_{idx}"
        if target_text:
            quoted_entries.append(f'in {box_str} replace text with "{target_text}"')
        else:
            quoted_entries.append(f"translate and typeset text inside {box_str}")

    sfx_hint = (
        "Translate sound effects too."
        if sfx_mode == "translate"
        else "Keep original sound effects untouched."
        if sfx_mode == "keep"
        else "Erase sound effects cleanly without replacing them."
    )
    alignment_hint = (
        "Center text cleanly inside each bubble safe interior contour without overlapping borders or tails."
        if refine_alignment
        else "Keep translated text aligned cleanly inside each balloon."
    )

    if spec.pipeline_kind == "longcat_image_edit":
        edits = "; ".join(quoted_entries) if quoted_entries else (
            f'translate all comic text from {source_lang} into "{target_lang}" inside each balloon'
        )
        prompt = (
            f"On this comic page, replace the original text cleanly and render crisp typeset text: "
            f"{edits}. {sfx_hint} {alignment_hint} Preserve characters, backgrounds, and bubble borders."
        )
    else:
        style_hint = (
            "Match original font weight, stroke, color, and centering inside each balloon."
            if style_mode == "match_original"
            else "Use clean, legible comic lettering centered inside each balloon."
            if style_mode == "clean_comic"
            else "Follow custom typesetting style carefully inside each balloon."
        )
        region_block = (
            "; ".join(quoted_entries)
            if quoted_entries
            else "translate all visible speech bubbles and sound effects cleanly."
        )
        prompt = (
            f"Translate all comic/manga text on this page from {source_lang} into {target_lang}, "
            f"clean original text completely, and typeset the translated text inside each balloon. "
            f"{style_hint} {sfx_hint} {alignment_hint} "
            f"Preserve all characters, line art, and bubble borders exactly. Edits: {region_block}"
        )

    extra = " ".join(additional_instructions.split())
    if extra:
        prompt = f"{prompt} Additional instructions: {extra}"
    if spec.pipeline_kind == "longcat_image_edit":
        return _compact_words(prompt, 240)
    return prompt


def prepare_local_edit_prompt(
    *,
    spec: LocalImageEditModelSpec,
    mode: str,
    regions: Sequence[dict[str, Any]],
    additional_instructions: str = "",
    aio_options: AioAiOptions | None = None,
    source_language: str | None = None,
    target_language: str | None = None,
) -> str:
    if mode == "aio_ai":
        return _aio_ai_prompt_for_local_model(
            spec=spec,
            regions=regions,
            aio_options=aio_options,
            source_language=source_language,
            target_language=target_language,
            additional_instructions=additional_instructions,
        )
    return _clean_prompt_for_local_model(
        spec=spec,
        regions=regions,
        additional_instructions=additional_instructions,
    )


def _sample_border_color(image: Image.Image) -> tuple[int, int, int]:
    rgb = image.convert("RGB")
    corners = (
        rgb.getpixel((0, 0)),
        rgb.getpixel((max(0, rgb.width - 1), 0)),
        rgb.getpixel((0, max(0, rgb.height - 1))),
        rgb.getpixel((max(0, rgb.width - 1), max(0, rgb.height - 1))),
    )
    r = sum(int(c[0]) for c in corners) // 4
    g = sum(int(c[1]) for c in corners) // 4
    b = sum(int(c[2]) for c in corners) // 4
    return (r, g, b)


def _prepare_working_image(
    image: Image.Image,
    *,
    max_edge_px: int,
) -> tuple[Image.Image, tuple[int, int], tuple[int, int]]:
    rgb = image.convert("RGB")
    orig_w, orig_h = rgb.size
    max_dim = max(orig_w, orig_h)
    if max_dim > max_edge_px and max_dim > 0:
        scale = max_edge_px / float(max_dim)
        scaled_w = max(_ALIGNMENT_PX, int(round(orig_w * scale)))
        scaled_h = max(_ALIGNMENT_PX, int(round(orig_h * scale)))
        work = rgb.resize((scaled_w, scaled_h), Image.Resampling.LANCZOS)
    else:
        scaled_w, scaled_h = orig_w, orig_h
        work = rgb

    aligned_w = ((scaled_w + _ALIGNMENT_PX - 1) // _ALIGNMENT_PX) * _ALIGNMENT_PX
    aligned_h = ((scaled_h + _ALIGNMENT_PX - 1) // _ALIGNMENT_PX) * _ALIGNMENT_PX
    if aligned_w != scaled_w or aligned_h != scaled_h:
        canvas = Image.new("RGB", (aligned_w, aligned_h), _sample_border_color(work))
        canvas.paste(work, (0, 0))
        return canvas, (scaled_w, scaled_h), (orig_w, orig_h)
    return work, (scaled_w, scaled_h), (orig_w, orig_h)


def _restore_edited_image(
    edited: Image.Image,
    *,
    scaled_size: tuple[int, int],
    orig_size: tuple[int, int],
) -> Image.Image:
    rgb = edited.convert("RGB")
    scaled_w, scaled_h = scaled_size
    if rgb.width > scaled_w or rgb.height > scaled_h:
        if rgb.width >= scaled_w and rgb.height >= scaled_h:
            rgb = rgb.crop((0, 0, scaled_w, scaled_h))
    if rgb.size != orig_size:
        rgb = rgb.resize(orig_size, Image.Resampling.LANCZOS)
    return rgb


def _detect_free_vram_bytes(torch_mod: Any, ordinal: int = 0) -> int | None:
    try:
        if torch_mod.cuda.is_available():
            free_bytes, _total_bytes = torch_mod.cuda.mem_get_info(ordinal)
            return int(free_bytes)
    except Exception:  # noqa: BLE001
        return None
    return None


def _select_device_and_dtype(
    torch_mod: Any,
    spec: LocalImageEditModelSpec,
    *,
    device_info: DeviceInfo | None = None,
    prefer_cpu: bool = False,
) -> tuple[str, Any, int | None]:
    info = device_info if device_info is not None else get_device_info()
    device = resolve_torch_device(
        info,
        prefer_cpu=prefer_cpu,
        allow_cuda=True,
        allow_hip=True,
        allow_mps=True,
        torch_module=torch_mod,
    )
    ordinal = torch_device_ordinal(device)
    if ordinal is not None:
        free_vram = _detect_free_vram_bytes(torch_mod, ordinal)
        if spec.pipeline_kind in {"sd15_instruct_pix2pix", "sd15_instruct_pix2pix_lcm"}:
            return device, torch_mod.float16, free_vram
        bf16_ok = False
        try:
            cuda_device_ctx = getattr(torch_mod.cuda, "device", None)
            if callable(cuda_device_ctx):
                with cuda_device_ctx(ordinal):
                    bf16_ok = bool(torch_mod.cuda.is_bf16_supported())
            else:
                bf16_ok = bool(torch_mod.cuda.is_bf16_supported())
        except Exception:  # noqa: BLE001
            bf16_ok = False
        dtype = torch_mod.bfloat16 if bf16_ok else torch_mod.float16
        return device, dtype, free_vram

    if device == "mps":
        return "mps", torch_mod.float16, None

    return "cpu", torch_mod.float32, None


def _enable_vae_memory_savers(pipe: Any, *, enable_tiling: bool) -> None:
    vae = getattr(pipe, "vae", None)

    pipe_slicing = getattr(pipe, "enable_vae_slicing", None)
    if callable(pipe_slicing):
        pipe_slicing()
    else:
        vae_slicing = getattr(vae, "enable_slicing", None)
        if callable(vae_slicing):
            vae_slicing()

    if enable_tiling:
        pipe_tiling = getattr(pipe, "enable_vae_tiling", None)
        if callable(pipe_tiling):
            pipe_tiling()
        else:
            vae_tiling = getattr(vae, "enable_tiling", None)
            if callable(vae_tiling):
                vae_tiling()


def _format_exception_detail(exc: BaseException) -> str:
    exc_name = type(exc).__name__
    detail = str(exc).strip()
    if detail and detail != exc_name:
        return f"{exc_name}: {detail}"
    return exc_name


def _enable_cpu_offload(fn: Callable[..., None], ordinal: int) -> None:
    try:
        parameters = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        parameters = {}
    if "gpu_id" in parameters:
        fn(gpu_id=ordinal)
    elif "device" in parameters:
        fn(device=f"cuda:{ordinal}")
    elif ordinal == 0:
        fn()
    else:
        raise LocalImageEditError(f"CPU offload cannot select cuda:{ordinal} on this pipeline.")


def _apply_memory_optimizations(
    pipe: Any,
    *,
    spec: LocalImageEditModelSpec,
    device: str,
    free_vram_bytes: int | None,
    torch_mod: Any = None,
) -> None:
    free_gb = (free_vram_bytes / (1024**3)) if free_vram_bytes is not None else 0.0
    _enable_vae_memory_savers(
        pipe,
        enable_tiling=(
            spec.min_vram_gb >= 8 or (free_vram_bytes is not None and free_gb < 10.0)
        ),
    )

    ordinal = torch_device_ordinal(device)
    if ordinal is None:
        to_fn = getattr(pipe, "to", None)
        if callable(to_fn):
            to_fn(device)
        return

    is_gguf = spec.pipeline_kind in {"flux2_klein_gguf", "qwen_image_edit_plus_gguf"}
    prefers_group_offload = spec.pipeline_kind in {
        "flux2_klein",
        "flux2_klein_gguf",
        "qwen_image_edit_plus",
        "qwen_image_edit_plus_gguf",
        "sdxl_instruct_pix2pix",
    }
    seq_threshold_gb = (
        10.0
        if spec.pipeline_kind in {"flux2_klein", "flux2_klein_gguf"}
        else 16.0
        if spec.pipeline_kind
        in {"qwen_image_edit_plus", "qwen_image_edit_plus_gguf", "longcat_image_edit"}
        else 6.0
        if spec.pipeline_kind == "sdxl_instruct_pix2pix"
        else 0.0
    )
    if seq_threshold_gb > 0.0 and (free_vram_bytes is None or free_gb < seq_threshold_gb):
        if prefers_group_offload:
            group_offload = getattr(pipe, "enable_group_offload", None)
            if callable(group_offload):
                torch_device_fn = getattr(torch_mod, "device", None)
                onload_device = (
                    torch_device_fn(device) if callable(torch_device_fn) else device
                )
                offload_device = (
                    torch_device_fn("cpu") if callable(torch_device_fn) else "cpu"
                )
                group_offload(
                    onload_device=onload_device,
                    offload_device=offload_device,
                    offload_type="leaf_level",
                    use_stream=False,
                )
                return
        if not is_gguf:
            seq_offload = getattr(pipe, "enable_sequential_cpu_offload", None)
            if callable(seq_offload):
                _enable_cpu_offload(seq_offload, ordinal)
                return

    if free_vram_bytes is None or free_gb < (spec.min_vram_gb + 4):
        model_offload = getattr(pipe, "enable_model_cpu_offload", None)
        if callable(model_offload):
            _enable_cpu_offload(model_offload, ordinal)
            return

    if spec.pipeline_kind in {"sd15_instruct_pix2pix", "sd15_instruct_pix2pix_lcm", "sdxl_instruct_pix2pix"} and (
        free_vram_bytes is not None and free_vram_bytes < _LOW_VRAM_THRESHOLD_BYTES
    ):
        attn_slicing = getattr(pipe, "enable_attention_slicing", None)
        if callable(attn_slicing):
            attn_slicing()

    to_fn = getattr(pipe, "to", None)
    if callable(to_fn):
        to_fn(device)


_PRECOMPUTED_PROMPT_FILES: tuple[str, ...] = (
    "flux2_prompt_textremoval.safetensors",
    "flux2_inpaint_prompt.safetensors",
)


def _resolve_precomputed_prompt_embeds_path(model_dir: Path) -> Path | None:
    for filename in _PRECOMPUTED_PROMPT_FILES:
        candidate = model_dir / filename
        if candidate.is_file():
            return candidate
    return None


def _load_precomputed_prompt_embeds(
    embeds_path: Path,
    *,
    device: str,
    dtype: Any,
) -> Any | None:
    try:
        from safetensors.torch import load_file as load_safetensors_file
    except ImportError:
        return None
    tensors = load_safetensors_file(str(embeds_path), device="cpu")
    if not tensors:
        return None
    embeds = tensors.get("prompt_embeds")
    if embeds is None:
        embeds = next(iter(tensors.values()))
    if hasattr(embeds, "to"):
        target_device = device if device != "cpu" else "cpu"
        embeds = embeds.to(device=target_device, dtype=dtype)
    return embeds


def _load_diffusers_pipeline(
    spec: LocalImageEditModelSpec,
    model_dir: Path,
    *,
    skip_text_encoder: bool = False,
    device_info: DeviceInfo | None = None,
    prefer_cpu: bool = False,
) -> tuple[Any, Any, str]:
    try:
        import torch  # noqa: PLC0415
    except ImportError as exc:
        raise RuntimeDependencyMissingError(spec.key, "torch>=2.5.0") from exc

    try:
        import diffusers  # noqa: PLC0415
    except ImportError as exc:
        raise RuntimeDependencyMissingError(
            spec.key,
            "diffusers>=0.37.0 (with accelerate, safetensors, gguf)",
        ) from exc

    missing = missing_local_image_edit_files(spec.key, model_dir)
    if missing:
        raise ModelFilesMissingError(model_dir, missing)

    release_gpu_memory(force=True)
    device, dtype, free_vram = _select_device_and_dtype(
        torch,
        spec,
        device_info=device_info,
        prefer_cpu=prefer_cpu,
    )
    kind = spec.pipeline_kind

    try:
        if kind == "sd15_instruct_pix2pix":
            load_kwargs: dict[str, Any] = {
                "torch_dtype": dtype,
                "feature_extractor": None,
                "safety_checker": None,
                "requires_safety_checker": False,
                "local_files_only": True,
            }
            if spec.key == "instruct_pix2pix":
                load_kwargs["variant"] = "fp16"
            pipe = diffusers.StableDiffusionInstructPix2PixPipeline.from_pretrained(
                str(model_dir),
                **load_kwargs,
            )
            pipe.scheduler = diffusers.EulerAncestralDiscreteScheduler.from_config(
                pipe.scheduler.config
            )
        elif kind == "sd15_instruct_pix2pix_lcm":
            pipe = diffusers.StableDiffusionInstructPix2PixPipeline.from_pretrained(
                str(model_dir),
                torch_dtype=dtype,
                feature_extractor=None,
                safety_checker=None,
                requires_safety_checker=False,
                local_files_only=True,
            )
            pipe.scheduler = diffusers.LCMScheduler.from_config(pipe.scheduler.config)
        elif kind == "sdxl_instruct_pix2pix":
            pipe = diffusers.StableDiffusionXLInstructPix2PixPipeline.from_pretrained(
                str(model_dir),
                torch_dtype=dtype,
                local_files_only=True,
            )
        elif kind == "flux2_klein":
            klein_kwargs: dict[str, Any] = {
                "torch_dtype": dtype,
                "local_files_only": True,
            }
            if skip_text_encoder:
                klein_kwargs["text_encoder"] = None
                klein_kwargs["tokenizer"] = None
            pipe = diffusers.Flux2KleinPipeline.from_pretrained(
                str(model_dir),
                **klein_kwargs,
            )
        elif kind == "flux2_klein_gguf":
            gguf_rel = spec.gguf_local_rel_path
            if not gguf_rel:
                raise LocalImageEditError(f"Missing GGUF path metadata for {spec.key}.")
            gguf_cfg = diffusers.GGUFQuantizationConfig(compute_dtype=dtype)
            transformer = diffusers.Flux2Transformer2DModel.from_single_file(
                str(model_dir / gguf_rel),
                quantization_config=gguf_cfg,
                config=str(model_dir / "transformer"),
                torch_dtype=dtype,
                local_files_only=True,
            )
            klein_gguf_kwargs: dict[str, Any] = {
                "transformer": transformer,
                "torch_dtype": dtype,
                "local_files_only": True,
            }
            if skip_text_encoder:
                klein_gguf_kwargs["text_encoder"] = None
                klein_gguf_kwargs["tokenizer"] = None
            pipe = diffusers.Flux2KleinPipeline.from_pretrained(
                str(model_dir),
                **klein_gguf_kwargs,
            )
        elif kind == "longcat_image_edit":
            pipe = diffusers.LongCatImageEditPipeline.from_pretrained(
                str(model_dir),
                torch_dtype=dtype,
                local_files_only=True,
            )
        elif kind == "qwen_image_edit_plus":
            pipe = diffusers.QwenImageEditPlusPipeline.from_pretrained(
                str(model_dir),
                torch_dtype=dtype,
                local_files_only=True,
            )
        elif kind == "qwen_image_edit_plus_gguf":
            gguf_rel = spec.gguf_local_rel_path
            if not gguf_rel:
                raise LocalImageEditError(f"Missing GGUF path metadata for {spec.key}.")
            gguf_cfg = diffusers.GGUFQuantizationConfig(compute_dtype=dtype)
            transformer = diffusers.QwenImageTransformer2DModel.from_single_file(
                str(model_dir / gguf_rel),
                quantization_config=gguf_cfg,
                config=str(model_dir / "transformer"),
                torch_dtype=dtype,
                local_files_only=True,
            )
            pipe = diffusers.QwenImageEditPlusPipeline.from_pretrained(
                str(model_dir),
                transformer=transformer,
                torch_dtype=dtype,
                local_files_only=True,
            )
        else:
            raise LocalImageEditError(f"Unsupported pipeline kind: {kind!r}")

        _apply_memory_optimizations(
            pipe,
            spec=spec,
            device=device,
            free_vram_bytes=free_vram,
            torch_mod=torch,
        )
    except (RuntimeDependencyMissingError, ModelFilesMissingError, LocalImageEditError):
        raise
    except Exception as exc:  # noqa: BLE001
        logger.exception("Failed to load local image-edit model %s (%s)", spec.key, spec.name)
        if _is_oom_exception(exc):
            release_gpu_memory(force=True)
            raise GpuOutOfMemoryError(
                f"Insufficient GPU memory while loading {spec.name}. Close other GPU apps or "
                "select a lighter quantized model."
            ) from exc
        raise LocalImageEditError(
            f"Failed to load local model {spec.name}: {_format_exception_detail(exc)}"
        ) from exc

    return pipe, torch, device


class LocalImageEditEngine:

    def __init__(
        self,
        model_id: str,
        *,
        on_invalidate: Callable[[], None] | None = None,
        device_info: DeviceInfo | None = None,
        prefer_cpu: bool = False,
    ) -> None:
        spec = get_local_image_edit_spec(model_id)
        if spec is None:
            raise ValueError(f"Unsupported local image-edit model: {model_id!r}")
        self.spec: LocalImageEditModelSpec = spec
        self._device_info = device_info
        self._prefer_cpu = prefer_cpu
        self._runtime: LazyRuntime[tuple[Any, Any, str]] = LazyRuntime(self._build_runtime)
        self._clean_runtime: LazyRuntime[tuple[Any, Any, str]] = LazyRuntime(
            self._build_clean_runtime
        )
        self._on_invalidate = on_invalidate

    def _invalidate_peer_caches(self) -> None:
        callback = self._on_invalidate or _image_edit_cache_invalidate
        if callback is not None:
            callback()

    def _build_runtime(self) -> tuple[Any, Any, str]:
        model_dir = resolve_local_image_edit_model_dir(self.spec.key)
        if model_dir is None:
            raise LocalImageEditError(
                f"KOMA_MODELS_ROOT is not configured for local model '{self.spec.key}'."
            )
        return _load_diffusers_pipeline(
            self.spec,
            model_dir,
            device_info=self._device_info,
            prefer_cpu=self._prefer_cpu,
        )

    def _build_clean_runtime(self) -> tuple[Any, Any, str]:
        model_dir = resolve_local_image_edit_model_dir(self.spec.key)
        if model_dir is None:
            raise LocalImageEditError(
                f"KOMA_MODELS_ROOT is not configured for local model '{self.spec.key}'."
            )
        return _load_diffusers_pipeline(
            self.spec,
            model_dir,
            skip_text_encoder=True,
            device_info=self._device_info,
            prefer_cpu=self._prefer_cpu,
        )

    def close(self) -> None:
        self._runtime = LazyRuntime(self._build_runtime)
        self._clean_runtime = LazyRuntime(self._build_clean_runtime)
        release_gpu_memory(force=True)

    def _build_call_kwargs(
        self,
        *,
        pipe: Any,
        torch_mod: Any,
        work_image: Image.Image,
        prompt: str,
        model_config: ImageEditModelConfig | None,
        prompt_embeds: Any = None,
    ) -> dict[str, Any]:
        steps = (
            model_config.num_inference_steps
            if model_config is not None and model_config.num_inference_steps is not None
            else self.spec.default_steps
        )
        guidance = (
            model_config.guidance_scale
            if model_config is not None and model_config.guidance_scale is not None
            else self.spec.default_guidance_scale
        )
        fidelity = model_config.input_fidelity if model_config is not None else "high"
        seed = model_config.seed if model_config is not None else None

        image_arg: Any = (
            [work_image]
            if self.spec.pipeline_kind in {"qwen_image_edit_plus", "qwen_image_edit_plus_gguf"}
            else work_image
        )
        candidate: dict[str, Any] = {
            "image": image_arg,
            "num_inference_steps": steps,
            "width": work_image.width,
            "height": work_image.height,
        }
        if prompt_embeds is not None:
            candidate["prompt_embeds"] = prompt_embeds
        else:
            candidate["prompt"] = prompt
        if self.spec.pipeline_kind in {"qwen_image_edit_plus", "qwen_image_edit_plus_gguf"}:
            candidate["true_cfg_scale"] = guidance
            candidate["guidance_scale"] = 1.0
            candidate["negative_prompt"] = " "
        else:
            candidate["guidance_scale"] = guidance

        if self.spec.default_image_guidance_scale is not None:
            candidate["image_guidance_scale"] = 2.0 if fidelity == "high" else 1.2

        if seed is not None:
            candidate["generator"] = torch_mod.Generator(device="cpu").manual_seed(int(seed))

        cancel_event = get_current_cancel_event()
        accepts_step_callback = True
        accepts_tensor_inputs = False
        try:
            sig = inspect.signature(pipe.__call__)
            params = sig.parameters
            accepts_var_kw = any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
            )
            accepts_step_callback = accepts_var_kw or "callback_on_step_end" in params
            accepts_tensor_inputs = accepts_var_kw or "callback_on_step_end_tensor_inputs" in params
            if not accepts_var_kw:
                candidate = {k: v for k, v in candidate.items() if k in params}
        except (TypeError, ValueError):
            pass

        if cancel_event is not None and accepts_step_callback:
            def _on_step_end(pipe_arg: Any, _step: int, _timestep: Any, callback_kwargs: dict[str, Any]) -> dict[str, Any]:
                if cancel_event.is_set():
                    try:
                        pipe_arg._interrupt = True  # noqa: SLF001
                    except Exception:
                        pass
                    raise ExecutionCancelledError("Image-edit inference cancelled during denoising.")
                return callback_kwargs

            candidate["callback_on_step_end"] = _on_step_end
            if accepts_tensor_inputs:
                candidate["callback_on_step_end_tensor_inputs"] = []

        return candidate

    def edit_image_sync(
        self,
        *,
        image: Image.Image,
        mode: str,
        regions: Sequence[dict[str, Any]],
        additional_instructions: str = "",
        aio_options: AioAiOptions | None = None,
        model_config: ImageEditModelConfig | None = None,
        source_language: str | None = None,
        target_language: str | None = None,
    ) -> bytes:
        prompt = prepare_local_edit_prompt(
            spec=self.spec,
            mode=mode,
            regions=regions,
            additional_instructions=additional_instructions,
            aio_options=aio_options,
            source_language=source_language,
            target_language=target_language,
        )
        if self.spec.key == QWEN_TURBO_ID:
            from models.image_edit.qwen_turbo import edit_qwen_turbo

            with lease_cached_engine(self):
                result = edit_qwen_turbo(
                    image,
                    prompt,
                    device_info=self._device_info,
                    prefer_cpu=self._prefer_cpu,
                    seed=model_config.seed if model_config and model_config.seed is not None else 42,
                )
            buffer = BytesIO()
            result.save(buffer, format="PNG")
            return buffer.getvalue()
        work_image, scaled_size, orig_size = _prepare_working_image(
            image,
            max_edge_px=self.spec.max_edge_px,
        )
        raise_if_cancelled()
        if self.spec.pipeline_kind == "sdcpp_gguf":
            from models.image_edit.sdcpp_server import get_sdcpp_manager

            model_dir = resolve_local_image_edit_model_dir(self.spec.key)
            gguf_rel = self.spec.gguf_local_rel_path
            if model_dir is None or not gguf_rel:
                raise ModelFilesMissingError(f"Missing GGUF path for {self.spec.key}")
            model_path = model_dir / gguf_rel
            if not model_path.is_file():
                raise ModelFilesMissingError(f"Missing GGUF model file: {model_path}")
            steps = model_config.steps if model_config and model_config.steps is not None else self.spec.default_steps
            cfg_scale = (
                model_config.guidance_scale
                if model_config and model_config.guidance_scale is not None
                else self.spec.default_guidance_scale
            )
            with lease_cached_engine(self):
                raw_bytes = get_sdcpp_manager().edit_image(
                    model_path=model_path,
                    image=work_image,
                    prompt=prompt,
                    steps=int(steps),
                    cfg_scale=float(cfg_scale),
                )
            with Image.open(BytesIO(raw_bytes)) as sd_img:
                restored = _restore_edited_image(
                    sd_img.convert("RGB"),
                    scaled_size=scaled_size,
                    orig_size=orig_size,
                )
                out_buf = BytesIO()
                restored.save(out_buf, format="PNG")
                return out_buf.getvalue()
        embeds_path: Path | None = None
        if (
            self.spec.pipeline_kind in {"flux2_klein", "flux2_klein_gguf"}
            and mode == "clean"
            and not additional_instructions.strip()
        ):
            model_dir = resolve_local_image_edit_model_dir(self.spec.key)
            if model_dir is not None:
                embeds_path = _resolve_precomputed_prompt_embeds_path(model_dir)

        if embeds_path is not None:
            pipe, torch_mod, device = self._clean_runtime.get()
            dtype = _select_device_and_dtype(
                torch_mod,
                self.spec,
                device_info=self._device_info,
                prefer_cpu=self._prefer_cpu,
            )[1]
            prompt_embeds = _load_precomputed_prompt_embeds(
                embeds_path, device=device, dtype=dtype
            )
            if prompt_embeds is None:
                pipe, torch_mod, _device = self._runtime.get()
        else:
            prompt_embeds = None
            pipe, torch_mod, _device = self._runtime.get()
        raise_if_cancelled()
        call_kwargs = self._build_call_kwargs(
            pipe=pipe,
            torch_mod=torch_mod,
            work_image=work_image,
            prompt=prompt,
            model_config=model_config,
            prompt_embeds=prompt_embeds,
        )

        try:
            with torch_mod.inference_mode():
                result = pipe(**call_kwargs)
            raise_if_cancelled()
        except ExecutionCancelledError:
            self.close()
            self._invalidate_peer_caches()
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("Local image-edit inference failed for %s", self.spec.key)
            self.close()
            self._invalidate_peer_caches()
            if _is_oom_exception(exc):
                raise GpuOutOfMemoryError(
                    f"Out of GPU memory during {self.spec.name} inference. Enable segmentation or "
                    "choose a GGUF/smaller model."
                ) from exc
            raise LocalImageEditError(
                f"{self.spec.name} inference failed: {_format_exception_detail(exc)}"
            ) from exc
        finally:
            release_gpu_memory(force=True)

        images = getattr(result, "images", None)
        if not isinstance(images, Sequence) or not images:
            raise LocalImageEditError(f"{self.spec.name} returned no edited image.")

        edited = _restore_edited_image(
            images[0],
            scaled_size=scaled_size,
            orig_size=orig_size,
        )
        buffer = BytesIO()
        edited.save(buffer, format="PNG")
        return buffer.getvalue()

    async def edit_image_async(
        self,
        *,
        image: Image.Image,
        mode: str,
        regions: Sequence[dict[str, Any]],
        additional_instructions: str = "",
        aio_options: AioAiOptions | None = None,
        model_config: ImageEditModelConfig | None = None,
        source_language: str | None = None,
        target_language: str | None = None,
    ) -> bytes:
        return await run_inference(
            lambda: self.edit_image_sync(
                image=image,
                mode=mode,
                regions=regions,
                additional_instructions=additional_instructions,
                aio_options=aio_options,
                model_config=model_config,
                source_language=source_language,
                target_language=target_language,
            )
        )
