from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import Coroutine, Mapping
from types import ModuleType
from typing import Any, Final, Protocol
from urllib.parse import quote

import httpx

from core.http_retry import post_with_retry
from models.translation.providers import resolve_request_custom_openai_config
from schemas.image_edit import ImageEditModelConfig
from services.cloud_cleaning_prompts import (
    _download_remote_image,
    _extract_gemini_image,
    _extract_gemini_text,
    _extract_openai_like_image,
    _extract_remote_image_url_from_text,
    _extract_text_parts,
    _infer_image_dimensions,
    _text_failure_detail,
    _upstream_error_detail,
)
from services.cloud_cleaning_segments import (
    CloudCleanConfigError,
    CloudCleanProviderError,
)
from services.http_client import get_shared_client
from services.image_edit_engine import (
    build_gemini_generation_config,
    call_openai_images_edits_multipart,
    is_official_openai_api_base,
    select_gemini_aspect_ratio,
)
from services.image_edit_protocols import (
    ImageEditProtocolError,
    call_cloudflare_clean,
    call_fal_clean,
    call_replicate_clean,
    call_stability_clean,
)
from services.openai_compatible import (
    KNOWN_CLEAN_PROTOCOLS,
    build_custom_provider_http_error_detail,
    build_openai_compatible_headers,
    is_gemini_host,
    is_openrouter_host,
    is_vertex_openai_endpoint,
    normalize_openai_compatible_api_base,
    post_openai_compatible_json,
    resolve_clean_protocol,
    resolve_openai_compatible_images_edits_endpoint,
    requires_api_key_for_known_provider,
)

logger = logging.getLogger(__name__)

_PNG_MIME = "image/png"
_GEMINI_RETRY_STATUSES: Final = frozenset({429, 500, 502, 503, 504})
_PROTOCOL_FALLBACK_STATUSES: Final = frozenset({400, 404})
_CLEAN_CUSTOM_PROTOCOL_CACHE: dict[tuple[str, str, str], str] = {}


class _CleanAdapter(Protocol):
    def __call__(self, **kwargs: Any) -> Coroutine[Any, Any, bytes]: ...


_IMAGE_EDIT_CLEAN_ADAPTERS: Final[dict[str, _CleanAdapter]] = {
    "replicate": call_replicate_clean,
    "fal": call_fal_clean,
    "stability": call_stability_clean,
    "cloudflare": call_cloudflare_clean,
}


_FACADE: ModuleType | None = None


def _bind_facade(facade: ModuleType) -> None:
    # Private helpers are monkeypatched on the ``services.cloud_cleaning`` facade by
    # tests and callers. The facade binds itself here so this dispatcher resolves
    # collaborators through the facade, where those patches are visible.
    global _FACADE
    _FACADE = facade


def _facade_override(name: str, original: Any) -> Any:
    if _FACADE is None:
        return original
    patched = getattr(_FACADE, name, None)
    return patched if patched is not None and patched is not original else original


def _resolve_custom_clean_provider(custom_llm: dict[str, Any] | None) -> dict[str, str | None]:
    resolved = resolve_request_custom_openai_config(custom_llm)
    normalized_api_base = normalize_openai_compatible_api_base(resolved["api_base"])
    api_key = str(resolved.get("api_key") or "").strip()
    if requires_api_key_for_known_provider(normalized_api_base) and not api_key:
        if is_vertex_openai_endpoint(normalized_api_base):
            raise CloudCleanConfigError(
                "The Vertex AI OpenAI endpoint requires an IAM access token (Bearer) in the API key field for AI Custom."
            )
        if is_gemini_host(normalized_api_base):
            raise CloudCleanConfigError(
                "Google AI Studio/Gemini requires a valid API key for AI Custom."
            )
        raise CloudCleanConfigError(
            "This custom provider requires a valid API key for AI Custom."
        )

    raw_protocol = str(custom_llm.get("protocol") or "").strip().lower() if isinstance(custom_llm, dict) else ""
    if raw_protocol and raw_protocol != "auto" and raw_protocol not in KNOWN_CLEAN_PROTOCOLS:
        supported = ", ".join(sorted(KNOWN_CLEAN_PROTOCOLS))
        raise CloudCleanConfigError(
            f"Unknown clean protocol {raw_protocol!r} for AI Custom. Supported protocols: {supported}."
        )
    protocol_override: str | None = None if raw_protocol in {"", "auto"} else raw_protocol

    return {
        "api_key": api_key,
        "api_base": normalized_api_base,
        "model": str(resolved["model"]),
        "protocol": protocol_override,
    }


async def _call_openai_compatible_clean(
    *,
    api_base: str,
    api_key: str | None,
    model_name: str,
    system_prompt: str,
    user_prompt: str,
    image_bytes: bytes,
    model_config: ImageEditModelConfig | None = None,
    image_size: tuple[int, int] | None = None,
) -> bytes:
    temperature = (
        model_config.temperature
        if model_config is not None and model_config.temperature is not None
        else 0.1
    )
    top_p = (
        model_config.top_p
        if model_config is not None and model_config.top_p is not None
        else 1.0
    )
    max_tokens = (
        model_config.max_tokens
        if model_config is not None and model_config.max_tokens is not None
        else 512
    )
    payload: dict[str, Any] = {
        "model": model_name,
        "modalities": ["text", "image"],
        "messages": [
            {"role": "system", "content": system_prompt},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_prompt},
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": f"data:{_PNG_MIME};base64,{base64.b64encode(image_bytes).decode('utf-8')}"
                        },
                    },
                ],
            },
        ],
        "temperature": temperature,
        "top_p": top_p,
        "max_tokens": max_tokens,
    }
    if model_config is not None:
        if model_config.seed is not None:
            payload["seed"] = model_config.seed
        if is_openrouter_host(api_base):
            or_img_cfg: dict[str, str] = {}
            if model_config.image_quality in {"1k", "2k", "4k"}:
                or_img_cfg["image_size"] = model_config.image_quality.upper()
            if (
                image_size is not None
                and (
                    model_config.aspect_ratio_strategy == "pad_unpad"
                    or model_config.image_quality != "auto"
                )
            ):
                or_img_cfg["aspect_ratio"] = select_gemini_aspect_ratio(*image_size)
            if or_img_cfg:
                payload["image_config"] = or_img_cfg
    response_payload = await _facade_override(
        "post_openai_compatible_json", post_openai_compatible_json
    )(
        api_base=api_base,
        api_key=api_key,
        payload=payload,
        timeout=180.0,
    )
    image = _extract_openai_like_image(response_payload)
    if image is not None:
        return image

    choices = response_payload.get("choices")
    text = ""
    if isinstance(choices, list) and choices:
        first_choice = choices[0] if isinstance(choices[0], dict) else {}
        message = first_choice.get("message") if isinstance(first_choice, dict) else {}
        if isinstance(message, dict):
            content = message.get("content")
            if isinstance(content, list):
                text = _extract_text_parts(content)
            else:
                text = str(content or "").strip()
    remote_image_url = _extract_remote_image_url_from_text(text)
    if remote_image_url:
        downloaded = await _facade_override("_download_remote_image", _download_remote_image)(
            remote_image_url, get_shared_client()
        )
        if downloaded is not None:
            return downloaded
    if not text:
        raise CloudCleanProviderError("The custom provider did not return an edited image.")
    raise CloudCleanProviderError(
        "The model returned text instead of an edited image; AI Clean requires an "
        f"image-capable model. Model reply: {_text_failure_detail(text)}"
    )


async def _extract_images_edits_bytes(
    response_payload: object, client: httpx.AsyncClient
) -> bytes:
    data_items = (
        response_payload.get("data") if isinstance(response_payload, dict) else None
    )
    if isinstance(data_items, list):
        for item in data_items:
            if not isinstance(item, dict):
                continue
            error = item.get("error")
            if isinstance(error, dict) and str(error.get("message") or "").strip():
                raise CloudCleanProviderError(
                    "The provider rejected the edit request: "
                    f"{_text_failure_detail(str(error.get('message')))}"
                )
            b64_json = str(item.get("b64_json") or "").strip()
            if b64_json:
                return base64.b64decode(b64_json)
            remote_url = str(item.get("url") or "").strip()
            if remote_url:
                downloaded = await _facade_override("_download_remote_image", _download_remote_image)(
                    remote_url, client
                )
                if downloaded is not None:
                    return downloaded
    raise CloudCleanProviderError(
        "The provider did not return an edited image through the images/edits endpoint."
    )


async def _call_images_edits_clean(
    *,
    api_base: str,
    api_key: str | None,
    model_name: str,
    system_prompt: str,
    user_prompt: str,
    image_bytes: bytes,
    client: httpx.AsyncClient,
    model_config: ImageEditModelConfig | None = None,
) -> bytes:
    combined_prompt = f"{system_prompt}\n\n{user_prompt}"

    async def _multipart_edit() -> bytes:
        w, h = _infer_image_dimensions(image_bytes)
        response_payload = await call_openai_images_edits_multipart(
            api_base=api_base,
            api_key=api_key,
            model_name=model_name,
            prompt=combined_prompt,
            image_bytes=image_bytes,
            width=w,
            height=h,
            client=client,
            model_config=model_config,
        )
        return await _extract_images_edits_bytes(response_payload, client)

    if is_official_openai_api_base(api_base):
        return await _multipart_edit()

    payload = {
        "model": model_name,
        "prompt": combined_prompt,
        "images": [
            {
                "image_url": (
                    f"data:{_PNG_MIME};base64,{base64.b64encode(image_bytes).decode('utf-8')}"
                )
            }
        ],
        "response_format": "b64_json",
    }
    headers = build_openai_compatible_headers(api_key)
    response = await post_with_retry(
        client,
        resolve_openai_compatible_images_edits_endpoint(api_base),
        max_retries=3,
        headers=headers or None,
        json=payload,
        follow_redirects=False,
    )
    if response.status_code == 415:
        return await _multipart_edit()
    if response.is_redirect:
        raise CloudCleanProviderError(
            "The images/edits endpoint answered with a redirect; check that the "
            "API Base points at the images/edits route directly."
        )
    response.raise_for_status()
    try:
        response_payload = response.json()
    except ValueError as exc:
        raise CloudCleanProviderError(
            "The provider returned a non-JSON response from the images/edits endpoint."
        ) from exc
    return await _extract_images_edits_bytes(response_payload, client)


async def _call_custom_clean_with_protocol(
    *,
    api_base: str,
    api_key: str | None,
    model_name: str,
    system_prompt: str,
    user_prompt: str,
    image_bytes: bytes,
    model_config: ImageEditModelConfig | None = None,
    image_size: tuple[int, int] | None = None,
) -> bytes:
    extra_chat: dict[str, Any] = {}
    extra_edits: dict[str, Any] = {}
    if model_config is not None:
        extra_chat["model_config"] = model_config
        extra_edits["model_config"] = model_config
    if image_size is not None:
        extra_chat["image_size"] = image_size

    cache_key = (api_base, model_name, api_key or "")
    if _CLEAN_CUSTOM_PROTOCOL_CACHE.get(cache_key) == "images_edits":
        return await _facade_override("_call_images_edits_clean", _call_images_edits_clean)(
            api_base=api_base,
            api_key=api_key,
            model_name=model_name,
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            image_bytes=image_bytes,
            client=get_shared_client(),
            **extra_edits,
        )
    try:
        return await _facade_override(
            "_call_openai_compatible_clean", _call_openai_compatible_clean
        )(
            api_base=api_base,
            api_key=api_key,
            model_name=model_name,
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            image_bytes=image_bytes,
            **extra_chat,
        )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code not in _PROTOCOL_FALLBACK_STATUSES:
            raise
        chat_detail = (
            _upstream_error_detail(exc.response.text)
            or f"HTTP {exc.response.status_code}"
        )
        try:
            edited = await _facade_override("_call_images_edits_clean", _call_images_edits_clean)(
                api_base=api_base,
                api_key=api_key,
                model_name=model_name,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                image_bytes=image_bytes,
                client=get_shared_client(),
                **extra_edits,
            )
        except httpx.HTTPStatusError as fallback_exc:
            fallback_detail = (
                _upstream_error_detail(fallback_exc.response.text)
                or f"HTTP {fallback_exc.response.status_code}"
            )
            raise CloudCleanProviderError(
                "The provider rejected this model on /chat/completions "
                f"({chat_detail}) and on /images/edits ({fallback_detail})."
            ) from fallback_exc
        _CLEAN_CUSTOM_PROTOCOL_CACHE[cache_key] = "images_edits"
        return edited


def _retry_delay(response: httpx.Response, attempt: int) -> float:
    header = response.headers.get("retry-after")
    try:
        return max(1.0, min(10.0, float(header))) if header else float(attempt + 1)
    except (TypeError, ValueError):
        return float(attempt + 1)


async def _post_gemini_with_retry(
    client: httpx.AsyncClient, url: str, payload: Mapping[str, object], *, attempts: int = 3
) -> httpx.Response:
    for attempt in range(attempts):
        response = await client.post(url, json=payload)
        if response.status_code not in _GEMINI_RETRY_STATUSES or attempt == attempts - 1:
            return response
        await asyncio.sleep(_retry_delay(response, attempt))
    raise AssertionError("unreachable: loop always returns on the last attempt")


async def _call_gemini_clean(
    *,
    api_base: str,
    api_key: str,
    model_name: str,
    system_prompt: str,
    user_prompt: str,
    image_bytes: bytes,
    client: httpx.AsyncClient,
    model_config: ImageEditModelConfig | None = None,
    image_size: tuple[int, int] | None = None,
) -> bytes:
    dims = image_size or _infer_image_dimensions(image_bytes)
    payload = {
        "contents": [
            {
                "parts": [
                    {"text": f"{system_prompt}\n\n{user_prompt}"},
                    {
                        "inline_data": {
                            "mime_type": _PNG_MIME,
                            "data": base64.b64encode(image_bytes).decode("utf-8"),
                        }
                    },
                ]
            }
        ],
        "generationConfig": build_gemini_generation_config(model_config, *dims),
    }
    response = await _facade_override("_post_gemini_with_retry", _post_gemini_with_retry)(
        client, f"{api_base.rstrip('/')}/{model_name}:generateContent?key={quote(api_key)}", payload
    )
    response.raise_for_status()
    response_payload = response.json()
    image = _extract_gemini_image(response_payload)
    if image is not None:
        return image
    text_payload = _extract_gemini_text(response_payload)
    remote_image_url = _extract_remote_image_url_from_text(text_payload)
    if remote_image_url:
        downloaded = await _facade_override("_download_remote_image", _download_remote_image)(
            remote_image_url, get_shared_client()
        )
        if downloaded is not None:
            return downloaded
    if not text_payload:
        raise CloudCleanProviderError("The Gemini model did not return an edited image.")
    raise CloudCleanProviderError(
        "The model returned text instead of an edited image; AI Clean requires an "
        f"image-capable model. Model reply: {_text_failure_detail(text_payload)}"
    )


async def _execute_clean_call(
    *,
    provider: str,
    api_base: str,
    api_key: str | None,
    model_name: str,
    system_prompt: str,
    user_prompt: str,
    image_bytes: bytes,
    protocol: str | None = None,
    model_config: ImageEditModelConfig | None = None,
    image_size: tuple[int, int] | None = None,
) -> bytes:
    extra_config: dict[str, Any] = {}
    if model_config is not None:
        extra_config["model_config"] = model_config
    extra_sized: dict[str, Any] = dict(extra_config)
    if image_size is not None:
        extra_sized["image_size"] = image_size

    call_gemini = _facade_override("_call_gemini_clean", _call_gemini_clean)
    call_openai = _facade_override("_call_openai_compatible_clean", _call_openai_compatible_clean)
    call_images = _facade_override("_call_images_edits_clean", _call_images_edits_clean)
    call_custom = _facade_override("_call_custom_clean_with_protocol", _call_custom_clean_with_protocol)

    base: dict[str, Any] = {
        "api_base": api_base,
        "api_key": api_key,
        "model_name": model_name,
        "system_prompt": system_prompt,
        "user_prompt": user_prompt,
        "image_bytes": image_bytes,
    }
    openai_kwargs = {**base, **extra_sized}
    adapter_kwargs = {**base, "api_key": api_key or "", **extra_config}
    images_kwargs = {**base, **extra_config}

    def _with_client(kwargs: dict[str, Any]) -> dict[str, Any]:
        return {**kwargs, "client": get_shared_client()}

    if provider == "gemini_image":
        if not api_key:
            raise CloudCleanConfigError(
                "No API key configured for the Gemini cleaning model."
            )
        return await call_gemini(**_with_client(openai_kwargs))

    if provider in {"custom_image", "openai_compatible_image"}:
        if provider == "openai_compatible_image":
            if is_gemini_host(api_base) and not is_vertex_openai_endpoint(api_base):
                if not api_key:
                    raise CloudCleanConfigError(
                        "Google AI Studio/Gemini requires a valid API key for AI Custom."
                    )
                return await call_gemini(**_with_client(openai_kwargs))
            return await call_openai(**openai_kwargs)

        effective_protocol = resolve_clean_protocol(api_base, protocol)
        if effective_protocol in _IMAGE_EDIT_CLEAN_ADAPTERS:
            try:
                return await _IMAGE_EDIT_CLEAN_ADAPTERS[effective_protocol](**adapter_kwargs)
            except ImageEditProtocolError as exc:
                raise CloudCleanProviderError(str(exc)) from exc
        if effective_protocol == "gemini":
            if not api_key:
                raise CloudCleanConfigError(
                    "Google AI Studio/Gemini requires a valid API key for AI Custom."
                )
            return await call_gemini(**_with_client(openai_kwargs))
        if effective_protocol == "openai_chat":
            return await call_openai(**openai_kwargs)
        if effective_protocol == "openai_images_edits":
            return await call_images(**_with_client(images_kwargs))
        return await call_custom(**openai_kwargs)

    raise CloudCleanConfigError("Unsupported automatic cleaning provider.")
