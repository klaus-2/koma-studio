"""AI comic cleaning facade.

Decomposed into ``cloud_cleaning_segments`` (regions, cut planning, composition),
``cloud_cleaning_prompts`` (prompt building, response extraction, remote image
fetching) and ``cloud_cleaning_providers`` (provider calls and dispatch). Every
historical name stays importable from ``services.cloud_cleaning`` because tests
monkeypatch private helpers here.
"""
from __future__ import annotations

import logging
import sys
from io import BytesIO
from typing import Any, Final

import httpx
from PIL import Image

from core.cloud_registry import get_clean_model_spec, get_env_value
from core.config import normalize_stage_model_key
from core.http_retry import post_with_retry
from models.image_edit import is_local_image_edit_model_key
from models.translation.providers import resolve_request_custom_openai_config
from schemas.image_edit import ImageEditModelConfig
from services import cloud_cleaning_providers as _providers
from services.cloud_cleaning_segments import (
    _MAX_CONCURRENT_SEGMENT_CALLS,
    _build_segment_alpha,
    _choose_cut,
    _clean_segments,
    _clip_bbox,
    _compose_segments,
    _crop_to_png,
    _ensure_image_size,
    _image_to_png_bytes,
    _parse_regions,
    _plan_segments,
    _project_regions_to_window,
    _region_crosses_cut,
    _score_cut,
    _should_split_image,
    CleanRegion,
    CloudCleanConfigError,
    CloudCleanError,
    CloudCleanProviderError,
)
from services.cloud_cleaning_prompts import (
    _build_system_prompt,
    _build_user_prompt,
    _download_remote_image,
    _extract_gemini_image,
    _extract_gemini_text,
    _extract_openai_like_image,
    _extract_remote_image_url_from_text,
    _extract_text_parts,
    _infer_image_dimensions,
    _region_summary_lines,
    _resolves_to_public_ip,
    _sanitize_additional_instructions,
    _text_failure_detail,
    _upstream_error_detail,
    build_clean_provider_http_error_detail,
)
from services.cloud_cleaning_providers import (
    _CLEAN_CUSTOM_PROTOCOL_CACHE,
    _GEMINI_RETRY_STATUSES,
    _IMAGE_EDIT_CLEAN_ADAPTERS,
    _PNG_MIME,
    _PROTOCOL_FALLBACK_STATUSES,
    _call_custom_clean_with_protocol,
    _call_gemini_clean,
    _call_images_edits_clean,
    _call_openai_compatible_clean,
    _execute_clean_call,
    _extract_images_edits_bytes,
    _post_gemini_with_retry,
    _resolve_custom_clean_provider,
    _retry_delay,
)
from services.image_edit_engine import (
    SegmentWindow,
    build_gemini_generation_config,
    call_openai_images_edits_multipart,
    is_official_openai_api_base,
    letterbox_pad_image,
    letterbox_unpad_image,
    plan_segments_with_config,
    run_local_segmented_image_edit,
    select_gemini_aspect_ratio,
    validate_output_image_bytes,
)
from services.image_edit_protocols import (
    ImageEditProtocolError,
    call_cloudflare_clean,
    call_fal_clean,
    call_replicate_clean,
    call_stability_clean,
)
from services.http_client import get_shared_client
from services.openai_compatible import (
    KNOWN_CLEAN_PROTOCOLS,
    build_custom_provider_http_error_detail,
    build_openai_compatible_headers,
    is_gemini_host,
    is_openrouter_host,
    is_vertex_openai_endpoint,
    normalize_openai_compatible_api_base,
    post_openai_compatible_json,
    requires_api_key_for_known_provider,
    resolve_clean_protocol,
    resolve_openai_compatible_images_edits_endpoint,
)

_MAX_DIRECT_EDGE: Final = 1800
_MAX_DIRECT_PIXELS: Final = 2_800_000
_SEGMENT_HEIGHT: Final = 1400
_SEGMENT_OVERLAP: Final = 160
_CUT_SEARCH_RADIUS: Final = 220
_CUT_SEARCH_STEP: Final = 12
_INSTRUCTION_LIMIT: Final = 1200
_MAX_REMOTE_IMAGE_BYTES: Final = 32 * 1024 * 1024
_MAX_REDIRECTS: Final = 3
_IMAGE_MAGIC: Final = (b"\x89PNG", b"\xff\xd8", b"RIFF")
logger = logging.getLogger(__name__)

_providers._bind_facade(sys.modules[__name__])


async def _dispatch_clean_call(**kwargs: Any) -> bytes:
    # Resolved through this module's globals so facade monkeypatches take effect.
    return await _execute_clean_call(**kwargs)


def _dispatch_user_prompt(**kwargs: Any) -> str:
    return _build_user_prompt(**kwargs)


async def clean_image_with_ai(
    *,
    image_bytes: bytes,
    model_key: str,
    regions_payload: list[dict[str, Any]] | None,
    additional_instructions: str | None,
    custom_llm: dict[str, Any] | None,
    model_config: ImageEditModelConfig | None = None,
) -> tuple[str, bytes]:
    canonical_model_key = normalize_stage_model_key("clean", model_key)
    image = Image.open(BytesIO(image_bytes)).convert("RGB")
    width, height = image.size
    parsed_regions = _parse_regions(regions_payload)
    windows = _plan_windows(image, parsed_regions, model_config)
    normalized_additional_instructions = _sanitize_additional_instructions(
        additional_instructions
    )

    if is_local_image_edit_model_key(canonical_model_key):
        cleaned_bytes, _segment_count = await run_local_segmented_image_edit(
            image=image,
            windows=windows,
            bboxes=[region.bbox for region in parsed_regions],
            segment_regions_fn=lambda window: _project_regions_to_window(
                parsed_regions, window, width
            ),
            model_key=canonical_model_key,
            mode="clean",
            additional_instructions=normalized_additional_instructions,
            model_config=model_config,
            preserve_artwork=False,
        )
        return canonical_model_key, cleaned_bytes

    spec = get_clean_model_spec(canonical_model_key)
    if spec is None:
        raise CloudCleanConfigError("Unsupported automatic cleaning model.")

    provider = str(spec.get("provider") or "")
    model_name = str(spec.get("model") or "").strip()
    api_key = get_env_value(*tuple(spec.get("api_key_envs", ())))
    api_base = get_env_value(
        *tuple(spec.get("api_base_envs", ())),
        default=str(spec.get("default_api_base") or ""),
    )
    protocol_override: str | None = None

    if provider == "custom_image":
        custom_config = _resolve_custom_clean_provider(custom_llm)
        model_name = custom_config["model"]
        api_key = custom_config["api_key"]
        api_base = custom_config["api_base"]
        protocol_override = custom_config.get("protocol")

    cleaned_segments = await _clean_segments(
        image=image,
        windows=windows,
        regions=parsed_regions,
        provider=provider,
        api_base=api_base,
        api_key=api_key,
        model_name=model_name,
        system_prompt=_build_system_prompt(),
        additional_instructions=normalized_additional_instructions,
        protocol=protocol_override,
        model_config=model_config,
        execute_clean_call=_dispatch_clean_call,
        build_user_prompt=_dispatch_user_prompt,
    )

    if len(cleaned_segments) == 1:
        single = _ensure_image_size(cleaned_segments[0], width, height)
        return canonical_model_key, _image_to_png_bytes(single)

    return canonical_model_key, _compose_segments(
        original=image,
        windows=windows,
        cleaned_segments=cleaned_segments,
    )


def _plan_windows(
    image: Image.Image,
    parsed_regions: list[CleanRegion],
    model_config: ImageEditModelConfig | None,
) -> list[SegmentWindow]:
    if model_config is None:
        return _plan_segments(image, parsed_regions)
    return plan_segments_with_config(
        image, [region.bbox for region in parsed_regions], model_config
    )
