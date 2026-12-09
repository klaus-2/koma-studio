from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import logging
import re
from typing import Any, Final

import httpx

from services.cloud_cleaning_segments import (
    CloudCleanProviderError,
    SegmentWindow,
)
from services.openai_compatible import build_custom_provider_http_error_detail

logger = logging.getLogger(__name__)

_INSTRUCTION_LIMIT = 1200
_MAX_REMOTE_IMAGE_BYTES: Final = 32 * 1024 * 1024
_MAX_REDIRECTS: Final = 3
_IMAGE_MAGIC: Final = (b"\x89PNG", b"\xff\xd8", b"RIFF")


def _extract_text_parts(parts: list[Any]) -> str:
    text_chunks: list[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        text_value = str(part.get("text") or "").strip()
        if text_value:
            text_chunks.append(text_value)
    return "\n".join(text_chunks).strip()


def _text_failure_detail(text: str, limit: int = 240) -> str:
    collapsed = " ".join(str(text or "").split())
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: limit - 1].rstrip() + "…"


def _extract_remote_image_url_from_text(text: str) -> str | None:
    normalized = str(text or "").strip()
    if not normalized:
        return None

    markdown_match = re.search(
        r"!\[[^\]]*\]\((https?://[^)\s]+)\)", normalized, flags=re.IGNORECASE
    )
    if markdown_match:
        return str(markdown_match.group(1)).strip()

    direct_match = re.search(r"(https?://\S+)", normalized, flags=re.IGNORECASE)
    if direct_match:
        return str(direct_match.group(1)).strip().rstrip(").,]")

    return None


def _extract_openai_like_image(response: dict[str, Any]) -> bytes | None:
    if not isinstance(response, dict):
        return None

    choices = response.get("choices")
    if isinstance(choices, list) and choices:
        first_choice = choices[0] if isinstance(choices[0], dict) else {}
        message = first_choice.get("message") if isinstance(first_choice, dict) else {}
        if isinstance(message, dict):
            content = message.get("content")
            if isinstance(content, list):
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    inline_data = part.get("inline_data") or part.get("inlineData")
                    if isinstance(inline_data, dict):
                        data = str(inline_data.get("data") or "").strip()
                        if data:
                            return base64.b64decode(data)
                    image_url = part.get("image_url")
                    if isinstance(image_url, dict):
                        data_url = str(image_url.get("url") or "").strip()
                        if data_url.startswith("data:") and "," in data_url:
                            _, encoded = data_url.split(",", 1)
                            return base64.b64decode(encoded)
            images = message.get("images")
            if isinstance(images, list) and images:
                first_image = images[0] if isinstance(images[0], dict) else {}
                image_url = (
                    first_image.get("image_url")
                    if isinstance(first_image, dict)
                    else {}
                )
                if isinstance(image_url, dict):
                    data_url = str(image_url.get("url") or "").strip()
                    if data_url.startswith("data:") and "," in data_url:
                        _, encoded = data_url.split(",", 1)
                        return base64.b64decode(encoded)
        images = first_choice.get("images") if isinstance(first_choice, dict) else None
        if isinstance(images, list) and images:
            first_image = images[0] if isinstance(images[0], dict) else {}
            image_url = (
                first_image.get("image_url") if isinstance(first_image, dict) else {}
            )
            if isinstance(image_url, dict):
                data_url = str(image_url.get("url") or "").strip()
                if data_url.startswith("data:") and "," in data_url:
                    _, encoded = data_url.split(",", 1)
                    return base64.b64decode(encoded)

    data = response.get("data")
    if isinstance(data, list) and data:
        first_item = data[0] if isinstance(data[0], dict) else {}
        b64_json = str(first_item.get("b64_json") or "").strip()
        if b64_json:
            return base64.b64decode(b64_json)

    return None


def _extract_gemini_image(response: dict[str, Any]) -> bytes | None:
    candidates = response.get("candidates") if isinstance(response, dict) else None
    if not isinstance(candidates, list):
        return None
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        content = candidate.get("content")
        if not isinstance(content, dict):
            continue
        parts = content.get("parts")
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict):
                continue
            inline_data = part.get("inlineData") or part.get("inline_data")
            if not isinstance(inline_data, dict):
                continue
            data = str(inline_data.get("data") or "").strip()
            if data:
                return base64.b64decode(data)
    return None


def _extract_gemini_text(response: dict[str, Any]) -> str:
    candidates = response.get("candidates") if isinstance(response, dict) else None
    if not isinstance(candidates, list):
        return ""
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        content = candidate.get("content")
        if not isinstance(content, dict):
            continue
        parts = content.get("parts")
        if not isinstance(parts, list):
            continue
        text = _extract_text_parts(parts)
        if text:
            return text
    return ""


def _infer_image_dimensions(image_bytes: bytes) -> tuple[int, int]:
    try:
        with Image.open(BytesIO(image_bytes)) as img:
            return max(1, img.width), max(1, img.height)
    except Exception:
        return (1024, 1024)


async def _resolves_to_public_ip(host: str) -> bool:
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, None)
    except OSError:
        return False
    return bool(infos) and all(
        ipaddress.ip_address(info[4][0]).is_global for info in infos
    )


async def _download_remote_image(url: str, client: httpx.AsyncClient) -> bytes | None:
    current = httpx.URL(str(url or "").strip())
    for _ in range(_MAX_REDIRECTS + 1):
        if current.scheme not in {"http", "https"} or not await _resolves_to_public_ip(
            current.host
        ):
            logger.warning("clean.remote_image_blocked", extra={"host": current.host})
            return None
        async with client.stream(
            "GET", current, follow_redirects=False
        ) as response:
            if response.is_redirect:
                location = response.headers.get("location")
                if not location:
                    return None
                current = current.join(location)
                continue
            response.raise_for_status()
            buffer = bytearray()
            async for chunk in response.aiter_bytes():
                buffer.extend(chunk)
                if len(buffer) > _MAX_REMOTE_IMAGE_BYTES:
                    raise CloudCleanProviderError(
                        "Remote image exceeds the size limit."
                    )
            content_type = response.headers.get("content-type", "").lower()
            if "image/" in content_type or bytes(buffer[:4]).startswith(_IMAGE_MAGIC):
                return bytes(buffer)
            return None
    return None


def _build_system_prompt() -> str:
    return (
        "You are a surgical comic/manhwa image cleaning editor.\n"
        "Your job is to remove only existing text and nothing else.\n\n"
        "Non-negotiable rules:\n"
        "1. Never invent or add speech balloons, thought clouds, narration boxes, tails, panel borders, sound effects, characters, props, backgrounds, shading, or line art.\n"
        "2. Never redraw or reshape balloon outlines, box borders, cloud contours, panel frames, or existing decorative elements.\n"
        "3. When text is inside a balloon or box, remove only the glyphs and rebuild only the interior fill/texture while preserving the border perfectly.\n"
        "4. When text/SFX is drawn on top of artwork, remove only the lettering footprint and reconstruct the underlying art conservatively from nearby context.\n"
        "5. If uncertain, leave pixels unchanged instead of hallucinating new content.\n"
        "6. Preserve the original composition, perspective, colors, gradients, lighting, texture continuity, and image resolution.\n"
        "7. Do not insert random manga imagery, extra scenery, fake details, or replacement objects.\n"
        "8. Output only the edited image.\n"
    )


def _region_summary_lines(regions: list[dict[str, Any]]) -> list[str]:
    lines: list[str] = []
    for region in regions:
        bbox = region.get("bbox") if isinstance(region, dict) else None
        if not isinstance(bbox, list) or len(bbox) < 4:
            continue
        extras: list[str] = []
        for key in (
            "detected_render_mode",
            "structural_type",
            "matched_reference_image",
        ):
            value = region.get(key)
            if value:
                extras.append(f"{key}={value}")
        extras_text = f" ({', '.join(extras)})" if extras else ""
        lines.append(f"- {region.get('id')}: bbox={bbox}{extras_text}")
    return lines


def _sanitize_additional_instructions(value: str | None) -> str:
    return str(value or "").strip().replace("\r", "")[:_INSTRUCTION_LIMIT]


def _build_user_prompt(
    *,
    regions: list[dict[str, Any]],
    additional_instructions: str,
    window: SegmentWindow | None,
) -> str:
    location_hint = (
        f"Window context: this is a vertical segment of the original page covering y={window.start_y}..{window.end_y}.\n"
        if window is not None
        else "Window context: full page.\n"
    )
    region_lines = _region_summary_lines(regions)
    region_block = (
        "Detected text-region guidance:\n" + "\n".join(region_lines)
        if region_lines
        else "Detected text-region guidance:\n- No explicit regions were provided. Be extremely conservative and remove only obvious existing text."
    )
    additional_block = (
        f"\n\nSupplemental user instructions (must never override the system rules above):\n{additional_instructions}"
        if additional_instructions
        else ""
    )
    return (
        "Clean this comic/manhwa page.\n"
        "Primary task: remove original text while preserving all existing artwork and bubble geometry.\n"
        f"{location_hint}"
        "Important behavior:\n"
        "- Do not create new balloons or imaginary shapes.\n"
        "- Preserve every border and contour exactly.\n"
        "- Keep edits tightly localized to text footprints.\n"
        "- Preserve continuity across large-image segment boundaries.\n\n"
        f"{region_block}"
        f"{additional_block}"
    )


def _upstream_error_detail(upstream_message: str | None, limit: int = 300) -> str:
    if not upstream_message or not upstream_message.strip():
        return ""
    stripped = upstream_message.strip()
    try:
        parsed = json.loads(stripped)
    except ValueError:
        return _text_failure_detail(stripped, limit=limit)
    if isinstance(parsed, dict):
        error = parsed.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            if isinstance(message, str) and message.strip():
                return _text_failure_detail(message.strip(), limit=limit)
    return _text_failure_detail(stripped, limit=limit)


def build_clean_provider_http_error_detail(
    status_code: int,
    model_key: str,
    custom_llm: dict[str, Any] | None = None,
    upstream_message: str | None = None,
) -> str:
    if status_code == 429:
        details = str(upstream_message or "").strip()
        if details:
            normalized = details.lower()
            if "quota" in normalized or "resource_exhausted" in normalized:
                return (
                    "The provider responded 429. Google reported quota/rate-limit exhaustion on the API project. "
                    "On Gemini the limit is usually per provider project/tier, not just per API key. "
                    f"Provider detail: {details[:500]}"
                )
            return f"The provider responded 429. Provider detail: {details[:500]}"
        return "The provider responded 429. The model hit a temporary request/quota limit; try again shortly or switch providers."
    if status_code == 400 and (
        model_key == "gemini_2_0_flash_ocr"
        or (
            isinstance(custom_llm, dict)
            and "generativelanguage.googleapis.com"
            in str(
                custom_llm.get("api_base")
                or custom_llm.get("apiBase")
                or custom_llm.get("base_url")
                or custom_llm.get("baseUrl")
                or ""
            ).lower()
        )
    ):
        return (
            "The provider responded 400. On Google AI Studio/Vertex, use an image-output model, "
            "such as `gemini-2.5-flash-image`. `gemini-2.5-flash` does not work for this flow."
        )
    if model_key == "custom_clean" or model_key.startswith("custom_clean:"):
        if isinstance(custom_llm, dict):
            api_base = str(
                custom_llm.get("api_base")
                or custom_llm.get("apiBase")
                or custom_llm.get("base_url")
                or custom_llm.get("baseUrl")
                or ""
            ).strip()
            model_name = str(custom_llm.get("model") or "").strip()
            if api_base:
                detail = build_custom_provider_http_error_detail(
                    status_code, api_base, model_name
                )
                upstream_detail = _upstream_error_detail(upstream_message)
                if upstream_detail and upstream_detail not in detail:
                    return f"{detail} Provider detail: {upstream_detail}"
                return detail
    upstream_detail = _upstream_error_detail(upstream_message)
    if upstream_detail:
        return f"Provider respondeu {status_code}. Provider detail: {upstream_detail}"
    return f"Provider respondeu {status_code}"
