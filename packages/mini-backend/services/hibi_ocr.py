"""Structured remote and BYOK OCR adapters ported from Hibi.

Adapted from Hibi src-tauri/src/google_lens_ocr.rs, src-tauri/src/services_extra.rs,
and src/lib/ocr/googleLensProto.ts.
MIT License

Copyright (c) 2026 Hibi Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import json
import math
import secrets
import struct
import time
from typing import Final

import httpx

from core.cancellation import raise_if_cancelled
from core.languages import normalize_language_code
from models.errors import ModelConfigurationError
from models.ocr.hibi_native import (
    HibiOcrLine,
    HibiOcrWord,
    HibiStructuredOcrResult,
    NormalizedBox,
    clamp_normalized_box,
    synthesize_structured_result,
    union_normalized_boxes,
)
from services.openai_compatible import is_loopback_url

DEFAULT_OCR_SPACE_ENDPOINT: Final = "https://api.ocr.space/parse/image"
DEFAULT_GOOGLE_LENS_ENDPOINT: Final = "https://lensfrontend-pa.googleapis.com/v1/crupload"
_LENS_USER_AGENT: Final = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

WIRE_VARINT: Final = 0
WIRE_FIXED64: Final = 1
WIRE_LENGTH_DELIMITED: Final = 2
WIRE_START_GROUP: Final = 3
WIRE_END_GROUP: Final = 4
WIRE_FIXED32: Final = 5

LENS_MAX_PROTO_DEPTH: Final = 16
LENS_MAX_REPEATED_ITEMS: Final = 5_000
LENS_MIN_IMAGE_BYTES: Final = 16
LENS_MAX_IMAGE_BYTES: Final = 20 * 1024 * 1024
OCR_SPACE_MAX_IMAGE_BYTES: Final = 20 * 1024 * 1024
MAX_REMOTE_RESPONSE_BYTES: Final = 10 * 1024 * 1024
DEFAULT_REMOTE_TIMEOUT_S: Final = 25.0


class HibiProviderConfigError(ModelConfigurationError):
    """Missing credential, invalid configuration, or out-of-contract input (HTTP 400)."""


class HibiRemoteOcrError(Exception):
    """Remote OCR transport, rate-limit, auth, or malformed-payload failure (HTTP 502)."""

    def __init__(
        self,
        message: str,
        *,
        provider: str,
        code: str = "remote_ocr_error",
        status_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.provider = provider
        self.code = code
        self.status_code = status_code


def sanitize_error_detail(message: str, *secrets_to_scrub: str | None) -> str:
    cleaned = message.strip()
    for secret in secrets_to_scrub:
        token = (secret or "").strip()
        if token:
            cleaned = cleaned.replace(token, "[redacted]")
    cleaned = " ".join(cleaned.split())
    if len(cleaned) > 400:
        return f"{cleaned[:397]}..."
    return cleaned


def _as_finite_float(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


async def _send_bounded_post(
    *,
    url: str,
    provider: str,
    headers: Mapping[str, str],
    content: bytes,
    timeout_s: float = DEFAULT_REMOTE_TIMEOUT_S,
    max_response_bytes: int = MAX_REMOTE_RESPONSE_BYTES,
    secret_to_scrub: str | None = None,
    client: httpx.AsyncClient | None = None,
) -> tuple[int, bytes]:
    """Execute a cancellable POST with a hard upper bound on response bytes."""
    raise_if_cancelled()
    owns_client = client is None
    active_client = client or httpx.AsyncClient(
        timeout=timeout_s,
        trust_env=not is_loopback_url(url),
    )
    try:
        chunks = bytearray()
        async with active_client.stream(
            "POST",
            url,
            headers=dict(headers),
            content=content,
            timeout=timeout_s,
        ) as response:
            status_code = response.status_code
            async for chunk in response.aiter_bytes():
                raise_if_cancelled()
                if len(chunks) + len(chunk) > max_response_bytes:
                    raise HibiRemoteOcrError(
                        sanitize_error_detail(
                            f"{provider} response exceeded the {max_response_bytes} byte limit.",
                            secret_to_scrub,
                        ),
                        provider=provider,
                        code="response_too_large",
                        status_code=status_code,
                    )
                chunks.extend(chunk)
        return status_code, bytes(chunks)
    except HibiRemoteOcrError:
        raise
    except httpx.TimeoutException as exc:
        raise HibiRemoteOcrError(
            sanitize_error_detail(f"{provider} request timed out: {exc}", secret_to_scrub),
            provider=provider,
            code="timeout",
        ) from exc
    except httpx.HTTPError as exc:
        raise HibiRemoteOcrError(
            sanitize_error_detail(f"{provider} transport error: {exc}", secret_to_scrub),
            provider=provider,
            code="transport_error",
        ) from exc
    finally:
        if owns_client:
            await active_client.aclose()


# ---------------------------------------------------------------------------
#  OCR.Space Structured Adapter
# ---------------------------------------------------------------------------

_OCR_SPACE_LANG_MAP: Final[Mapping[str, str]] = {
    "ar": "ara",
    "ara": "ara",
    "bg": "bul",
    "bul": "bul",
    "chs": "chs",
    "cht": "cht",
    "cs": "cze",
    "cze": "cze",
    "da": "dan",
    "dan": "dan",
    "de": "ger",
    "deu": "ger",
    "dut": "dut",
    "el": "gre",
    "en": "eng",
    "eng": "eng",
    "es": "spa",
    "fi": "fin",
    "fin": "fin",
    "fr": "fre",
    "fra": "fre",
    "fre": "fre",
    "ger": "ger",
    "gre": "gre",
    "hr": "hrv",
    "hrv": "hrv",
    "hu": "hun",
    "hun": "hun",
    "it": "ita",
    "ita": "ita",
    "ja": "jpn",
    "jpn": "jpn",
    "ko": "kor",
    "kor": "kor",
    "nl": "dut",
    "nld": "dut",
    "no": "nor",
    "nor": "nor",
    "pl": "pol",
    "pol": "pol",
    "por": "por",
    "pt": "por",
    "pt-br": "por",
    "ru": "rus",
    "rus": "rus",
    "spa": "spa",
    "sv": "swe",
    "swe": "swe",
    "tr": "tur",
    "tur": "tur",
    "zh": "chs",
    "zh-cn": "chs",
    "zh-tw": "cht",
}


def map_language_to_ocr_space_code(language: str) -> str:
    cleaned = language.strip().lower().replace("_", "-")
    if not cleaned or cleaned == "auto":
        return "eng"
    if cleaned in _OCR_SPACE_LANG_MAP:
        return _OCR_SPACE_LANG_MAP[cleaned]
    normalized = normalize_language_code(cleaned, default="", allow_auto=False)
    return _OCR_SPACE_LANG_MAP.get(normalized, "eng")


def _is_rate_limit_message(status_code: int, text: str) -> bool:
    lower = text.lower()
    return (
        status_code == 429
        or "rate limit" in lower
        or "too many requests" in lower
        or "maximum number of requests" in lower
        or "e101" in lower
    )


def _build_ocr_space_multipart(
    *,
    png_bytes: bytes,
    api_key: str,
    ocr_space_lang: str,
) -> tuple[str, bytes]:
    boundary = f"----KomaHibiOcrBoundary{secrets.token_hex(8)}"
    fields = (
        ("apikey", api_key),
        ("language", ocr_space_lang),
        ("filetype", "PNG"),
        ("scale", "true"),
        ("OCREngine", "2"),
        ("isOverlayRequired", "true"),
    )
    parts: list[bytes] = []
    for name, value in fields:
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode(
                "utf-8"
            )
        )
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="capture.png"\r\n'
        f"Content-Type: image/png\r\n\r\n".encode("utf-8")
    )
    parts.append(png_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


def parse_ocr_space_response(
    *,
    status_code: int,
    body: str,
    image_width: int,
    image_height: int,
    language_hint: str,
    elapsed_ms: int,
    secret_to_scrub: str | None = None,
) -> HibiStructuredOcrResult:
    """Validate and parse an OCR.Space JSON response into structured lines/words."""
    if status_code == 429:
        raise HibiRemoteOcrError(
            sanitize_error_detail(
                f"OCR.Space rate limited the request (HTTP 429): {body}", secret_to_scrub
            ),
            provider="hibi_ocr_space",
            code="rate_limited",
            status_code=429,
        )
    if status_code in (401, 403):
        raise HibiRemoteOcrError(
            sanitize_error_detail(
                f"OCR.Space rejected credentials (HTTP {status_code}).", secret_to_scrub
            ),
            provider="hibi_ocr_space",
            code="auth_rejected",
            status_code=status_code,
        )

    try:
        parsed: object = json.loads(body)
    except json.JSONDecodeError as exc:
        if _is_rate_limit_message(status_code, body):
            raise HibiRemoteOcrError(
                sanitize_error_detail(f"OCR.Space rate limited: {body}", secret_to_scrub),
                provider="hibi_ocr_space",
                code="rate_limited",
                status_code=status_code,
            ) from exc
        raise HibiRemoteOcrError(
            sanitize_error_detail(
                f"OCR.Space returned invalid JSON (HTTP {status_code}).", secret_to_scrub
            ),
            provider="hibi_ocr_space",
            code="invalid_response",
            status_code=status_code,
        ) from exc

    if not isinstance(parsed, Mapping):
        raise HibiRemoteOcrError(
            "OCR.Space returned a non-object JSON payload.",
            provider="hibi_ocr_space",
            code="invalid_response",
            status_code=status_code,
        )

    err_top = str(parsed.get("error") or "").strip()
    if err_top:
        code = "rate_limited" if _is_rate_limit_message(status_code, err_top) else "upstream_error"
        raise HibiRemoteOcrError(
            sanitize_error_detail(f"OCR.Space error: {err_top}", secret_to_scrub),
            provider="hibi_ocr_space",
            code=code,
            status_code=status_code,
        )

    raw_err_msg = parsed.get("ErrorMessage")
    err_msg = ""
    if isinstance(raw_err_msg, list):
        err_msg = "; ".join(str(x).strip() for x in raw_err_msg if str(x).strip())
    elif isinstance(raw_err_msg, str):
        err_msg = raw_err_msg.strip()
    if err_msg:
        code = "rate_limited" if _is_rate_limit_message(status_code, err_msg) else "upstream_error"
        raise HibiRemoteOcrError(
            sanitize_error_detail(f"OCR.Space error: {err_msg}", secret_to_scrub),
            provider="hibi_ocr_space",
            code=code,
            status_code=status_code,
        )

    if parsed.get("IsErroredOnProcessing") is True:
        details = str(parsed.get("ErrorDetails") or "").strip() or "OCR processing failed"
        code = "rate_limited" if _is_rate_limit_message(status_code, details) else "upstream_error"
        raise HibiRemoteOcrError(
            sanitize_error_detail(f"OCR.Space processing error: {details}", secret_to_scrub),
            provider="hibi_ocr_space",
            code=code,
            status_code=status_code,
        )

    exit_code = parsed.get("OCRExitCode")
    if isinstance(exit_code, int) and not isinstance(exit_code, bool) and exit_code >= 3:
        raise HibiRemoteOcrError(
            f"OCR.Space exited with code {exit_code}.",
            provider="hibi_ocr_space",
            code="upstream_error",
            status_code=status_code,
        )

    if not 200 <= status_code < 300:
        raise HibiRemoteOcrError(
            sanitize_error_detail(f"OCR.Space returned HTTP {status_code}.", secret_to_scrub),
            provider="hibi_ocr_space",
            code="upstream_error",
            status_code=status_code,
        )

    img_w = float(max(1, image_width))
    img_h = float(max(1, image_height))
    lines: list[HibiOcrLine] = []
    fallback_parts: list[str] = []

    parsed_results = parsed.get("ParsedResults")
    if isinstance(parsed_results, list):
        for res in parsed_results:
            if not isinstance(res, Mapping):
                continue
            pt = str(res.get("ParsedText") or "").strip()
            if pt:
                fallback_parts.append(pt)
            overlay = res.get("TextOverlay")
            overlay_lines = overlay.get("Lines") if isinstance(overlay, Mapping) else None
            if not isinstance(overlay_lines, list):
                continue
            for ln in overlay_lines:
                if not isinstance(ln, Mapping):
                    continue
                words: list[HibiOcrWord] = []
                raw_words = ln.get("Words")
                if isinstance(raw_words, list):
                    for wd in raw_words:
                        if not isinstance(wd, Mapping):
                            continue
                        wt = str(wd.get("WordText") or "").strip()
                        left = _as_finite_float(wd.get("Left"))
                        top = _as_finite_float(wd.get("Top"))
                        width = _as_finite_float(wd.get("Width"))
                        height = _as_finite_float(wd.get("Height"))
                        if (
                            not wt
                            or left is None
                            or top is None
                            or width is None
                            or height is None
                            or width <= 0.0
                            or height <= 0.0
                        ):
                            continue
                        words.append(
                            HibiOcrWord(
                                id=f"os-w-{len(lines)}-{len(words)}",
                                text=wt,
                                bbox=clamp_normalized_box(
                                    left / img_w,
                                    top / img_h,
                                    width / img_w,
                                    height / img_h,
                                ),
                                confidence=None,
                            )
                        )

                line_text = str(ln.get("LineText") or "").strip() or " ".join(
                    w.text for w in words
                )
                if not line_text:
                    continue

                ln_left = _as_finite_float(ln.get("Left"))
                ln_top = _as_finite_float(ln.get("Top"))
                ln_width = _as_finite_float(ln.get("Width"))
                ln_height = _as_finite_float(ln.get("Height"))
                if (
                    ln_left is not None
                    and ln_top is not None
                    and ln_width is not None
                    and ln_height is not None
                    and ln_width > 0.0
                    and ln_height > 0.0
                ):
                    line_bbox: NormalizedBox | None = clamp_normalized_box(
                        ln_left / img_w,
                        ln_top / img_h,
                        ln_width / img_w,
                        ln_height / img_h,
                    )
                else:
                    line_bbox = union_normalized_boxes([w.bbox for w in words])
                if line_bbox is None:
                    continue

                lines.append(
                    HibiOcrLine(
                        id=f"os-line-{len(lines) + 1}",
                        line_index=len(lines),
                        text=line_text,
                        bbox=line_bbox,
                        words=tuple(words),
                        confidence=None,
                    )
                )

    if lines:
        return HibiStructuredOcrResult(
            text="\n".join(line.text for line in lines),
            lines=tuple(lines),
            geometry_source="real",
            observed_language=None,
            language_hint=language_hint,
            executor="hibi_ocr_space",
            provider_id="hibi_ocr_space",
            image_width=max(1, image_width),
            image_height=max(1, image_height),
            elapsed_ms=max(1, elapsed_ms),
        )

    return synthesize_structured_result(
        "\n".join(fallback_parts),
        provider_id="hibi_ocr_space",
        executor="hibi_ocr_space",
        language_hint=language_hint,
        observed_language=None,
        image_width=image_width,
        image_height=image_height,
        elapsed_ms=elapsed_ms,
    )


async def recognize_ocr_space_structured(
    *,
    png_bytes: bytes,
    image_width: int,
    image_height: int,
    language: str,
    api_key: str,
    endpoint: str = DEFAULT_OCR_SPACE_ENDPOINT,
    timeout_s: float = DEFAULT_REMOTE_TIMEOUT_S,
    max_response_bytes: int = MAX_REMOTE_RESPONSE_BYTES,
    client: httpx.AsyncClient | None = None,
) -> HibiStructuredOcrResult:
    cleaned_key = api_key.strip()
    if not cleaned_key:
        raise HibiProviderConfigError(
            "OCR.Space requires an explicit API key (MINI_BACKEND_OCR_SPACE_API_KEY or request config)."
        )
    if len(png_bytes) < LENS_MIN_IMAGE_BYTES or len(png_bytes) > OCR_SPACE_MAX_IMAGE_BYTES:
        raise HibiProviderConfigError(
            "Image size is outside the allowed range for OCR.Space OCR."
        )
    target_url = endpoint.strip() or DEFAULT_OCR_SPACE_ENDPOINT
    ocr_space_lang = map_language_to_ocr_space_code(language)
    content_type, body = _build_ocr_space_multipart(
        png_bytes=png_bytes, api_key=cleaned_key, ocr_space_lang=ocr_space_lang
    )
    started = time.perf_counter()
    status_code, raw_bytes = await _send_bounded_post(
        url=target_url,
        provider="hibi_ocr_space",
        headers={"Content-Type": content_type, "User-Agent": "KomaStudio/1.0"},
        content=body,
        timeout_s=timeout_s,
        max_response_bytes=max_response_bytes,
        secret_to_scrub=cleaned_key,
        client=client,
    )
    elapsed_ms = int((time.perf_counter() - started) * 1000)
    return parse_ocr_space_response(
        status_code=status_code,
        body=raw_bytes.decode("utf-8", errors="replace"),
        image_width=image_width,
        image_height=image_height,
        language_hint=language,
        elapsed_ms=elapsed_ms,
        secret_to_scrub=cleaned_key,
    )


# ---------------------------------------------------------------------------
#  Google Lens (Chromium Protobuf3) Wire Codec & Structured Adapter
# ---------------------------------------------------------------------------

class ProtoWriter:
    """Zero-dependency bounded Protobuf3 wire encoder."""

    def __init__(self) -> None:
        self._buf = bytearray()

    def write_varint(self, value: int) -> None:
        v = value & 0xFFFF_FFFF_FFFF_FFFF
        while v > 0x7F:
            self._buf.append((v & 0x7F) | 0x80)
            v >>= 7
        self._buf.append(v & 0x7F)

    def write_tag(self, field_number: int, wire_type: int) -> None:
        self.write_varint((field_number << 3) | (wire_type & 0x07))

    def write_uint64_field(self, field_number: int, value: int) -> None:
        if value == 0:
            return
        self.write_tag(field_number, WIRE_VARINT)
        self.write_varint(value)

    def write_int32_field(
        self, field_number: int, value: int, *, write_zero: bool = False
    ) -> None:
        if value == 0 and not write_zero:
            return
        self.write_tag(field_number, WIRE_VARINT)
        self.write_varint(value & 0xFFFF_FFFF_FFFF_FFFF)

    def write_float32_field(
        self, field_number: int, value: float, *, write_zero: bool = False
    ) -> None:
        if value == 0.0 and not write_zero:
            return
        self.write_tag(field_number, WIRE_FIXED32)
        self._buf.extend(struct.pack("<f", value))

    def write_bytes_field(self, field_number: int, data: bytes) -> None:
        if not data:
            return
        self.write_tag(field_number, WIRE_LENGTH_DELIMITED)
        self.write_varint(len(data))
        self._buf.extend(data)

    def write_string_field(self, field_number: int, text: str) -> None:
        if not text:
            return
        self.write_bytes_field(field_number, text.encode("utf-8"))

    def write_message_field(self, field_number: int, sub: ProtoWriter) -> None:
        if sub._buf:
            self.write_bytes_field(field_number, bytes(sub._buf))

    def finish(self) -> bytes:
        return bytes(self._buf)


class _ProtoReader:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._pos = 0

    def has_more(self) -> bool:
        return self._pos < len(self._data)

    def _fail(self, message: str) -> HibiRemoteOcrError:
        return HibiRemoteOcrError(
            message, provider="hibi_google_lens", code="invalid_protobuf"
        )

    def read_varint(self) -> int:
        result = 0
        shift = 0
        for _ in range(10):
            if self._pos >= len(self._data):
                raise self._fail("Truncated protobuf while reading varint.")
            byte = self._data[self._pos]
            self._pos += 1
            result |= (byte & 0x7F) << shift
            if (byte & 0x80) == 0:
                return result
            shift += 7
        raise self._fail("Invalid protobuf varint (exceeds 64 bits).")

    def read_int32(self) -> int:
        raw = self.read_varint() & 0xFFFF_FFFF
        return raw - 0x1_0000_0000 if raw >= 0x8000_0000 else raw

    def read_tag(self) -> tuple[int, int]:
        tag = self.read_varint()
        field_number = tag >> 3
        wire_type = tag & 0x07
        if field_number == 0:
            raise self._fail("Invalid protobuf tag (fieldNumber == 0).")
        return field_number, wire_type

    def read_float32(self) -> float:
        if self._pos + 4 > len(self._data):
            raise self._fail("Truncated protobuf while reading float32.")
        value: float = struct.unpack("<f", self._data[self._pos:self._pos + 4])[0]
        self._pos += 4
        return value

    def read_bytes(self) -> bytes:
        length = self.read_varint()
        if length > len(self._data) - self._pos:
            raise self._fail("Length-delimited field exceeds protobuf buffer bounds.")
        out = self._data[self._pos:self._pos + length]
        self._pos += length
        return out

    def read_string(self) -> str:
        return self.read_bytes().decode("utf-8", errors="replace")

    def skip_field(self, wire_type: int, depth: int) -> None:
        if depth > LENS_MAX_PROTO_DEPTH:
            raise self._fail("Maximum protobuf nesting depth exceeded.")
        if wire_type == WIRE_VARINT:
            self.read_varint()
        elif wire_type == WIRE_FIXED64:
            if self._pos + 8 > len(self._data):
                raise self._fail("Truncated protobuf while skipping fixed64.")
            self._pos += 8
        elif wire_type == WIRE_LENGTH_DELIMITED:
            self.read_bytes()
        elif wire_type == WIRE_FIXED32:
            if self._pos + 4 > len(self._data):
                raise self._fail("Truncated protobuf while skipping fixed32.")
            self._pos += 4
        elif wire_type == WIRE_START_GROUP:
            while self.has_more():
                _, inner_wt = self.read_tag()
                if inner_wt == WIRE_END_GROUP:
                    return
                self.skip_field(inner_wt, depth + 1)
            raise self._fail("Unclosed protobuf group.")
        elif wire_type == WIRE_END_GROUP:
            return
        else:
            raise self._fail(f"Unknown protobuf wire type: {wire_type}.")


@dataclass(frozen=True, slots=True)
class LensCenterRotatedBox:
    center_x: float
    center_y: float
    width: float
    height: float
    rotation_z: float = 0.0
    coordinate_type: int = 1


@dataclass(frozen=True, slots=True)
class LensWordProto:
    plain_text: str
    text_separator: str
    box: LensCenterRotatedBox | None
    formula_latex: str = ""


@dataclass(frozen=True, slots=True)
class LensLineProto:
    words: tuple[LensWordProto, ...]
    box: LensCenterRotatedBox | None


@dataclass(frozen=True, slots=True)
class LensParagraphProto:
    paragraph_id: int
    lines: tuple[LensLineProto, ...]
    box: LensCenterRotatedBox | None
    content_language: str = ""


@dataclass(frozen=True, slots=True)
class LensDecodedResponse:
    error_type: int | None
    content_language: str
    paragraphs: tuple[LensParagraphProto, ...]


_LENS_LOCALE_MAP: Final[Mapping[str, tuple[str, str]]] = {
    "por": ("pt-BR", "BR"),
    "pt": ("pt-BR", "BR"),
    "pt-br": ("pt-BR", "BR"),
    "spa": ("es-ES", "ES"),
    "es": ("es-ES", "ES"),
    "jpn": ("ja-JP", "JP"),
    "ja": ("ja-JP", "JP"),
    "kor": ("ko-KR", "KR"),
    "ko": ("ko-KR", "KR"),
    "chs": ("zh-CN", "CN"),
    "zh": ("zh-CN", "CN"),
    "zh-cn": ("zh-CN", "CN"),
    "cht": ("zh-TW", "TW"),
    "zh-tw": ("zh-TW", "TW"),
    "fre": ("fr-FR", "FR"),
    "fra": ("fr-FR", "FR"),
    "fr": ("fr-FR", "FR"),
    "ger": ("de-DE", "DE"),
    "deu": ("de-DE", "DE"),
    "de": ("de-DE", "DE"),
    "ita": ("it-IT", "IT"),
    "it": ("it-IT", "IT"),
    "rus": ("ru-RU", "RU"),
    "ru": ("ru-RU", "RU"),
}


def map_language_to_lens_locale(language: str) -> tuple[str, str]:
    cleaned = language.strip().lower().replace("_", "-")
    return _LENS_LOCALE_MAP.get(cleaned, ("en-US", "US"))


def encode_lens_overlay_request(
    *,
    image_bytes: bytes,
    image_width: int,
    image_height: int,
    language: str,
    region: str,
) -> bytes:
    uuid_val = secrets.randbits(64) or 1
    analytics_id = secrets.token_bytes(16)
    width = max(1, image_width)
    height = max(1, image_height)

    req_id = ProtoWriter()
    req_id.write_uint64_field(1, uuid_val)
    req_id.write_int32_field(2, 1)
    req_id.write_int32_field(3, 1)
    req_id.write_bytes_field(4, analytics_id)

    locale = ProtoWriter()
    locale.write_string_field(1, language)
    locale.write_string_field(2, region)
    locale.write_string_field(3, "UTC")

    auto_filter = ProtoWriter()
    auto_filter.write_int32_field(1, 0, write_zero=True)
    filters = ProtoWriter()
    filters.write_message_field(1, auto_filter)

    rendering = ProtoWriter()
    rendering.write_int32_field(1, 1)

    client_ctx = ProtoWriter()
    client_ctx.write_int32_field(1, 3)  # PLATFORM_WEB
    client_ctx.write_int32_field(2, 4)  # SURFACE_CHROMIUM
    client_ctx.write_message_field(4, locale)
    client_ctx.write_string_field(6, "com.google.chrome")
    client_ctx.write_message_field(17, filters)
    client_ctx.write_message_field(20, rendering)

    req_ctx = ProtoWriter()
    req_ctx.write_message_field(3, req_id)
    req_ctx.write_message_field(4, client_ctx)

    payload = ProtoWriter()
    payload.write_bytes_field(1, image_bytes)
    meta = ProtoWriter()
    meta.write_int32_field(1, width)
    meta.write_int32_field(2, height)
    image_data = ProtoWriter()
    image_data.write_message_field(1, payload)
    image_data.write_message_field(3, meta)

    objects_req = ProtoWriter()
    objects_req.write_message_field(1, req_ctx)
    objects_req.write_message_field(3, image_data)

    root = ProtoWriter()
    root.write_message_field(1, objects_req)
    return root.finish()


def _decode_center_rotated_box(data: bytes, depth: int) -> LensCenterRotatedBox:
    reader = _ProtoReader(data)
    cx = cy = w = h = rot = 0.0
    coord_type = 1
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_FIXED32:
            cx = reader.read_float32()
        elif field_num == 2 and wt == WIRE_FIXED32:
            cy = reader.read_float32()
        elif field_num == 3 and wt == WIRE_FIXED32:
            w = reader.read_float32()
        elif field_num == 4 and wt == WIRE_FIXED32:
            h = reader.read_float32()
        elif field_num == 5 and wt == WIRE_FIXED32:
            rot = reader.read_float32()
        elif field_num == 6 and wt == WIRE_VARINT:
            coord_type = reader.read_int32()
        else:
            reader.skip_field(wt, depth + 1)
    return LensCenterRotatedBox(cx, cy, w, h, rot, coord_type)


def _decode_geometry(data: bytes, depth: int) -> LensCenterRotatedBox | None:
    if depth > LENS_MAX_PROTO_DEPTH:
        return None
    reader = _ProtoReader(data)
    out: LensCenterRotatedBox | None = None
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_LENGTH_DELIMITED:
            out = _decode_center_rotated_box(reader.read_bytes(), depth + 1)
        else:
            reader.skip_field(wt, depth + 1)
    return out


def _decode_word(data: bytes, depth: int) -> LensWordProto:
    reader = _ProtoReader(data)
    plain_text = ""
    text_separator = ""
    box: LensCenterRotatedBox | None = None
    formula_latex = ""
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_LENGTH_DELIMITED:
            plain_text = reader.read_string()
        elif field_num == 2 and wt == WIRE_LENGTH_DELIMITED:
            text_separator = reader.read_string()
        elif field_num == 3 and wt == WIRE_LENGTH_DELIMITED:
            box = _decode_geometry(reader.read_bytes(), depth + 1)
        elif field_num == 5 and wt == WIRE_LENGTH_DELIMITED:
            sub = _ProtoReader(reader.read_bytes())
            while sub.has_more():
                inner_f, inner_wt = sub.read_tag()
                if inner_f == 1 and inner_wt == WIRE_LENGTH_DELIMITED:
                    formula_latex = sub.read_string()
                else:
                    sub.skip_field(inner_wt, depth + 2)
        else:
            reader.skip_field(wt, depth + 1)
    return LensWordProto(plain_text, text_separator, box, formula_latex)


def _decode_line(data: bytes, depth: int) -> LensLineProto:
    reader = _ProtoReader(data)
    words: list[LensWordProto] = []
    box: LensCenterRotatedBox | None = None
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_LENGTH_DELIMITED:
            if len(words) < LENS_MAX_REPEATED_ITEMS:
                words.append(_decode_word(reader.read_bytes(), depth + 1))
            else:
                reader.skip_field(wt, depth + 1)
        elif field_num == 2 and wt == WIRE_LENGTH_DELIMITED:
            box = _decode_geometry(reader.read_bytes(), depth + 1)
        else:
            reader.skip_field(wt, depth + 1)
    return LensLineProto(tuple(words), box)


def _decode_paragraph(data: bytes, depth: int) -> LensParagraphProto:
    reader = _ProtoReader(data)
    paragraph_id = 0
    lines: list[LensLineProto] = []
    box: LensCenterRotatedBox | None = None
    content_language = ""
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_VARINT:
            paragraph_id = reader.read_int32()
        elif field_num == 2 and wt == WIRE_LENGTH_DELIMITED:
            if len(lines) < LENS_MAX_REPEATED_ITEMS:
                lines.append(_decode_line(reader.read_bytes(), depth + 1))
            else:
                reader.skip_field(wt, depth + 1)
        elif field_num == 3 and wt == WIRE_LENGTH_DELIMITED:
            box = _decode_geometry(reader.read_bytes(), depth + 1)
        elif field_num == 5 and wt == WIRE_LENGTH_DELIMITED:
            content_language = reader.read_string()
        else:
            reader.skip_field(wt, depth + 1)
    return LensParagraphProto(paragraph_id, tuple(lines), box, content_language)


def _decode_text_layout(data: bytes, depth: int) -> tuple[LensParagraphProto, ...]:
    reader = _ProtoReader(data)
    paragraphs: list[LensParagraphProto] = []
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_LENGTH_DELIMITED:
            if len(paragraphs) < LENS_MAX_REPEATED_ITEMS:
                paragraphs.append(_decode_paragraph(reader.read_bytes(), depth + 1))
            else:
                reader.skip_field(wt, depth + 1)
        else:
            reader.skip_field(wt, depth + 1)
    return tuple(paragraphs)


def _decode_text_message(
    data: bytes, depth: int
) -> tuple[str, tuple[LensParagraphProto, ...]]:
    reader = _ProtoReader(data)
    content_language = ""
    paragraphs: tuple[LensParagraphProto, ...] = ()
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_LENGTH_DELIMITED:
            paragraphs = _decode_text_layout(reader.read_bytes(), depth + 1)
        elif field_num == 2 and wt == WIRE_LENGTH_DELIMITED:
            content_language = reader.read_string()
        else:
            reader.skip_field(wt, depth + 1)
    return content_language, paragraphs


def decode_lens_overlay_response(data: bytes) -> LensDecodedResponse:
    reader = _ProtoReader(data)
    error_type: int | None = None
    content_language = ""
    paragraphs: tuple[LensParagraphProto, ...] = ()
    while reader.has_more():
        field_num, wt = reader.read_tag()
        if field_num == 1 and wt == WIRE_LENGTH_DELIMITED:
            err_reader = _ProtoReader(reader.read_bytes())
            while err_reader.has_more():
                ef, ewt = err_reader.read_tag()
                if ef == 1 and ewt == WIRE_VARINT:
                    error_type = err_reader.read_int32()
                else:
                    err_reader.skip_field(ewt, 2)
        elif field_num == 2 and wt == WIRE_LENGTH_DELIMITED:
            obj_reader = _ProtoReader(reader.read_bytes())
            while obj_reader.has_more():
                of, owt = obj_reader.read_tag()
                if of == 2 and owt == WIRE_LENGTH_DELIMITED:
                    lang, paras = _decode_text_message(obj_reader.read_bytes(), 2)
                    if lang:
                        content_language = lang
                    paragraphs = paras
                else:
                    obj_reader.skip_field(owt, 2)
        else:
            reader.skip_field(wt, 1)
    return LensDecodedResponse(error_type, content_language, paragraphs)


def _lens_box_to_normalized(
    box: LensCenterRotatedBox, image_width: int, image_height: int
) -> NormalizedBox:
    img_w = float(max(1, image_width))
    img_h = float(max(1, image_height))
    is_image_space = box.coordinate_type == 2
    cx = box.center_x / img_w if is_image_space else box.center_x
    cy = box.center_y / img_h if is_image_space else box.center_y
    w = box.width / img_w if is_image_space else box.width
    h = box.height / img_h if is_image_space else box.height
    if abs(box.rotation_z) > 0.01:
        cos_a = abs(math.cos(box.rotation_z))
        sin_a = abs(math.sin(box.rotation_z))
        w, h = w * cos_a + h * sin_a, w * sin_a + h * cos_a
    return clamp_normalized_box(cx - w / 2.0, cy - h / 2.0, w, h)


def _join_lens_words(words: Sequence[LensWordProto]) -> str:
    parts: list[str] = []
    last_idx = len(words) - 1
    for idx, word in enumerate(words):
        token = word.plain_text or word.formula_latex
        if not token:
            continue
        parts.append(token)
        if idx < last_idx and word.text_separator:
            parts.append(word.text_separator)
    return "".join(parts).strip()


def lens_response_to_structured(
    decoded: LensDecodedResponse,
    *,
    image_width: int,
    image_height: int,
    language_hint: str,
    elapsed_ms: int,
) -> HibiStructuredOcrResult:
    """Convert decoded Lens protobuf into typed structured lines and words.

    Line bounding boxes fall back to the union of word boxes when a line omits
    its own geometry, and confidence stays ``None`` (never fabricating 0.96).
    """
    lines: list[HibiOcrLine] = []
    for para in decoded.paragraphs:
        for ln in para.lines:
            line_text = _join_lens_words(ln.words)
            if not line_text:
                continue
            words: list[HibiOcrWord] = []
            for wi, wd in enumerate(ln.words):
                wt = (wd.plain_text.strip() or wd.formula_latex.strip())
                if not wt or wd.box is None:
                    continue
                words.append(
                    HibiOcrWord(
                        id=f"lens-w-{len(lines)}-{wi}",
                        text=wt,
                        bbox=_lens_box_to_normalized(wd.box, image_width, image_height),
                        confidence=None,
                    )
                )

            if ln.box is not None:
                line_bbox: NormalizedBox | None = _lens_box_to_normalized(
                    ln.box, image_width, image_height
                )
            else:
                line_bbox = union_normalized_boxes([w.bbox for w in words])
                if line_bbox is None and para.box is not None:
                    line_bbox = _lens_box_to_normalized(para.box, image_width, image_height)
            if line_bbox is None:
                continue

            lines.append(
                HibiOcrLine(
                    id=f"lens-line-{len(lines) + 1}",
                    line_index=len(lines),
                    text=line_text,
                    bbox=line_bbox,
                    words=tuple(words),
                    confidence=None,
                )
            )

    raw_observed = decoded.content_language.strip()
    observed_lang = (
        normalize_language_code(raw_observed, default="", allow_auto=False) or raw_observed.lower()
        if raw_observed
        else None
    )
    return HibiStructuredOcrResult(
        text="\n".join(line.text for line in lines),
        lines=tuple(lines),
        geometry_source="real",
        observed_language=observed_lang,
        language_hint=language_hint,
        executor="hibi_google_lens",
        provider_id="hibi_google_lens",
        image_width=max(1, image_width),
        image_height=max(1, image_height),
        elapsed_ms=max(1, elapsed_ms),
    )


async def recognize_google_lens_structured(
    *,
    image_bytes: bytes,
    image_width: int,
    image_height: int,
    language: str,
    api_key: str,
    endpoint: str = DEFAULT_GOOGLE_LENS_ENDPOINT,
    timeout_s: float = DEFAULT_REMOTE_TIMEOUT_S,
    max_response_bytes: int = MAX_REMOTE_RESPONSE_BYTES,
    client: httpx.AsyncClient | None = None,
) -> HibiStructuredOcrResult:
    cleaned_key = api_key.strip()
    if not cleaned_key:
        raise HibiProviderConfigError(
            "Google Lens (Chromium Proto) requires explicit configuration "
            "(MINI_BACKEND_GOOGLE_LENS_API_KEY or request config)."
        )
    if len(image_bytes) < LENS_MIN_IMAGE_BYTES or len(image_bytes) > LENS_MAX_IMAGE_BYTES:
        raise HibiProviderConfigError(
            "Image size is outside the allowed range (16 B .. 20 MiB) for Google Lens OCR."
        )

    locale_lang, locale_region = map_language_to_lens_locale(language)
    payload = encode_lens_overlay_request(
        image_bytes=image_bytes,
        image_width=image_width,
        image_height=image_height,
        language=locale_lang,
        region=locale_region,
    )
    target_url = endpoint.strip() or DEFAULT_GOOGLE_LENS_ENDPOINT
    started = time.perf_counter()
    status_code, resp_bytes = await _send_bounded_post(
        url=target_url,
        provider="hibi_google_lens",
        headers={
            "Content-Type": "application/x-protobuf",
            "Accept": "application/x-protobuf",
            "User-Agent": _LENS_USER_AGENT,
            "Accept-Language": f"{locale_lang},en;q=0.9",
            "X-Goog-Api-Key": cleaned_key,
        },
        content=payload,
        timeout_s=timeout_s,
        max_response_bytes=max_response_bytes,
        secret_to_scrub=cleaned_key,
        client=client,
    )

    if status_code == 429:
        raise HibiRemoteOcrError(
            "Google Lens (Chromium Proto) reached the request limit (HTTP 429).",
            provider="hibi_google_lens",
            code="rate_limited",
            status_code=429,
        )
    if status_code in (401, 403):
        raise HibiRemoteOcrError(
            f"Google Lens (Chromium Proto) rejected credentials/session (HTTP {status_code}).",
            provider="hibi_google_lens",
            code="auth_rejected",
            status_code=status_code,
        )
    if not 200 <= status_code < 300:
        raise HibiRemoteOcrError(
            f"Google Lens (Chromium Proto) returned HTTP {status_code}.",
            provider="hibi_google_lens",
            code="upstream_error",
            status_code=status_code,
        )

    decoded = decode_lens_overlay_response(resp_bytes)
    if decoded.error_type is not None and decoded.error_type != 0:
        raise HibiRemoteOcrError(
            f"Google Lens (Chromium Proto) returned server error code {decoded.error_type}.",
            provider="hibi_google_lens",
            code="upstream_error",
            status_code=status_code,
        )

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    return lens_response_to_structured(
        decoded,
        image_width=image_width,
        image_height=image_height,
        language_hint=language,
        elapsed_ms=elapsed_ms,
    )


# ---------------------------------------------------------------------------
#  BYOK Structured Parser (reuses existing cloud_ocr BYOK adapters)
# ---------------------------------------------------------------------------

def parse_vlm_structured_text(
    raw_text: str,
    *,
    provider_id: str,
    executor: str,
    language_hint: str,
    image_width: int,
    image_height: int,
    elapsed_ms: int,
) -> HibiStructuredOcrResult:
    """Parse optional VLM JSON lines as ``estimated`` geometry, else ``synthetic``."""
    trimmed = raw_text.strip()
    if not trimmed:
        return synthesize_structured_result(
            "",
            provider_id=provider_id,
            executor=executor,
            language_hint=language_hint,
            observed_language=None,
            image_width=image_width,
            image_height=image_height,
            elapsed_ms=elapsed_ms,
        )

    cleaned = trimmed
    for prefix in ("```json", "```JSON", "```"):
        if cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix):].strip()
            break
    if cleaned.endswith("```"):
        cleaned = cleaned[:-3].strip()

    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start >= 0 and end > start:
        try:
            parsed: object = json.loads(cleaned[start:end + 1])
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, Mapping):
            raw_lines = parsed.get("lines")
            if isinstance(raw_lines, list):
                lines: list[HibiOcrLine] = []
                for entry in raw_lines:
                    if not isinstance(entry, Mapping):
                        continue
                    text = str(entry.get("text") or "").strip()
                    if not text:
                        continue
                    bbox: NormalizedBox | None = None
                    raw_bbox = entry.get("bbox")
                    raw_b2d = entry.get("box_2d")
                    if isinstance(raw_bbox, list) and len(raw_bbox) == 4:
                        vals = [_as_finite_float(v) for v in raw_bbox]
                        if all(v is not None for v in vals):
                            v0, v1, v2, v3 = (
                                float(vals[0] or 0.0),
                                float(vals[1] or 0.0),
                                float(vals[2] or 0.0),
                                float(vals[3] or 0.0),
                            )
                            scale = 1000.0 if max(v0, v1, v2, v3) > 1.05 else 1.0
                            bbox = clamp_normalized_box(
                                v0 / scale, v1 / scale, v2 / scale, v3 / scale
                            )
                    elif isinstance(raw_b2d, list) and len(raw_b2d) == 4:
                        vals = [_as_finite_float(v) for v in raw_b2d]
                        if all(v is not None for v in vals):
                            y_min, x_min, y_max, x_max = (
                                float(vals[0] or 0.0),
                                float(vals[1] or 0.0),
                                float(vals[2] or 0.0),
                                float(vals[3] or 0.0),
                            )
                            scale = 1000.0 if max(y_min, x_min, y_max, x_max) > 1.05 else 1.0
                            bbox = clamp_normalized_box(
                                x_min / scale,
                                y_min / scale,
                                max(0.005, (x_max - x_min) / scale),
                                max(0.005, (y_max - y_min) / scale),
                            )
                    if bbox is None:
                        continue
                    raw_conf = _as_finite_float(entry.get("confidence"))
                    conf = (
                        round(raw_conf, 4)
                        if raw_conf is not None and 0.0 < raw_conf <= 1.0
                        else None
                    )
                    lines.append(
                        HibiOcrLine(
                            id=f"llm-line-{len(lines) + 1}",
                            line_index=len(lines),
                            text=text,
                            bbox=bbox,
                            words=(),
                            confidence=conf,
                        )
                    )
                if lines:
                    return HibiStructuredOcrResult(
                        text="\n".join(line.text for line in lines),
                        lines=tuple(lines),
                        geometry_source="estimated",
                        observed_language=None,
                        language_hint=language_hint,
                        executor=executor,
                        provider_id=provider_id,
                        image_width=max(1, image_width),
                        image_height=max(1, image_height),
                        elapsed_ms=max(1, elapsed_ms),
                    )

    return synthesize_structured_result(
        cleaned,
        provider_id=provider_id,
        executor=executor,
        language_hint=language_hint,
        observed_language=None,
        image_width=image_width,
        image_height=image_height,
        elapsed_ms=elapsed_ms,
    )
