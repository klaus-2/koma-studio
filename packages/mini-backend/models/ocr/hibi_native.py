"""Structured OCR result contract and local OS / Tesseract adapters ported from Hibi.

Adapted from Hibi src-tauri/src/services_extra.rs and src/lib/ocr/browserOcrEngine.ts.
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

import asyncio
import base64
from collections.abc import Awaitable, Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
from io import BytesIO
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Final, Literal

from PIL import Image

from core.cancellation import ExecutionCancelledError, raise_if_cancelled
from core.languages import normalize_language_code
from models.errors import (
    MissingDependencyError,
    ModelConfigurationError,
    ModelNotInstalledError,
)
from models.geometry import BBox
from models.ocr.hibi_geometry import HibiLine, project_line

type GeometrySource = Literal["real", "estimated", "synthetic"]

WINRT_MAX_DIMENSION: Final = 10_000
_WINRT_UPSCALE_MIN_W: Final = 300
_WINRT_UPSCALE_MIN_H: Final = 100
_WINRT_UPSCALE_MAX_DIM: Final = 4_000
_TESS_MIN_UPSCALE_DIM: Final = 640
_TESS_MAX_CROP_DIM: Final = 2_200
_DEFAULT_SUBPROCESS_TIMEOUT_S: Final = 25.0
_CREATE_NO_WINDOW: Final = 0x0800_0000 if sys.platform == "win32" else 0
_WINRT_ERR_PREFIX: Final = "__HIBI_OCR_ERR__:"


class NativeOcrUnavailableError(MissingDependencyError):
    """OS native OCR or local Tesseract binary is unavailable on this host."""


class NativeOcrLanguageUnavailableError(ModelNotInstalledError):
    """Requested explicit OCR language pack or traineddata is absent or invalid."""


class NativeOcrInputLimitError(ModelConfigurationError):
    """Image dimensions exceed the native OS OCR engine's supported limit."""


@dataclass(frozen=True, slots=True)
class NormalizedBox:
    x: float
    y: float
    w: float
    h: float

    def to_xywh(self) -> tuple[float, float, float, float]:
        return (self.x, self.y, self.w, self.h)


@dataclass(frozen=True, slots=True)
class HibiOcrWord:
    id: str
    text: str
    bbox: NormalizedBox
    confidence: float | None = None


@dataclass(frozen=True, slots=True)
class HibiOcrLine:
    id: str
    line_index: int
    text: str
    bbox: NormalizedBox
    words: tuple[HibiOcrWord, ...] = ()
    confidence: float | None = None


@dataclass(frozen=True, slots=True)
class HibiStructuredOcrResult:
    text: str
    lines: tuple[HibiOcrLine, ...]
    geometry_source: GeometrySource
    observed_language: str | None
    language_hint: str
    executor: str
    provider_id: str
    image_width: int
    image_height: int
    elapsed_ms: int

    def to_hibi_lines(
        self, *, crop: BBox, image_size: tuple[int, int]
    ) -> list[HibiLine]:
        """Project only real structured lines into original image coordinates."""
        projected: list[HibiLine] = []
        for line in self.lines:
            mapped = project_line(
                line.text,
                line.bbox.to_xywh(),
                crop=crop,
                image_size=image_size,
                geometry_source=self.geometry_source,
            )
            if mapped is not None:
                projected.append(mapped)
        return projected


def clamp_normalized_box(x: float, y: float, w: float, h: float) -> NormalizedBox:
    cx = x if math.isfinite(x) else 0.0
    cy = y if math.isfinite(y) else 0.0
    cw = w if math.isfinite(w) else 0.005
    ch = h if math.isfinite(h) else 0.005
    cx = min(max(cx, 0.0), 0.995)
    cy = min(max(cy, 0.0), 0.995)
    cw = min(max(cw, 0.005), 1.0 - cx)
    ch = min(max(ch, 0.005), 1.0 - cy)
    return NormalizedBox(x=cx, y=cy, w=cw, h=ch)


def union_normalized_boxes(boxes: Sequence[NormalizedBox]) -> NormalizedBox | None:
    if not boxes:
        return None
    min_x = min(box.x for box in boxes)
    min_y = min(box.y for box in boxes)
    max_x = max(box.x + box.w for box in boxes)
    max_y = max(box.y + box.h for box in boxes)
    return clamp_normalized_box(
        min_x,
        min_y,
        max(0.005, max_x - min_x),
        max(0.005, max_y - min_y),
    )


def synthesize_structured_result(
    text: str,
    *,
    provider_id: str,
    executor: str,
    language_hint: str,
    observed_language: str | None,
    image_width: int,
    image_height: int,
    elapsed_ms: int,
) -> HibiStructuredOcrResult:
    raw_lines = [line.strip() for line in text.replace("\r\n", "\n").splitlines() if line.strip()]
    count = len(raw_lines)
    max_chars = max((len(line) for line in raw_lines), default=12)
    max_chars = max(12, max_chars)
    slot_h = 0.86 / count if count > 0 else 0.08
    box_h = min(max(slot_h * 0.72, 0.032), 0.11)
    lines: list[HibiOcrLine] = []
    for idx, line_text in enumerate(raw_lines):
        width_ratio = min(max((len(line_text) / max_chars) * 0.86, 0.22), 0.88)
        top_ratio = min(max(0.07 + idx * slot_h + (slot_h - box_h) * 0.25, 0.0), 0.96)
        lines.append(
            HibiOcrLine(
                id=f"synth-line-{idx + 1}",
                line_index=idx,
                text=line_text,
                bbox=clamp_normalized_box(0.06, top_ratio, width_ratio, box_h),
                words=(),
                confidence=None,
            )
        )
    return HibiStructuredOcrResult(
        text="\n".join(raw_lines),
        lines=tuple(lines),
        geometry_source="synthetic",
        observed_language=observed_language,
        language_hint=language_hint,
        executor=executor,
        provider_id=provider_id,
        image_width=max(1, image_width),
        image_height=max(1, image_height),
        elapsed_ms=max(1, elapsed_ms),
    )


_WINRT_LANG_MAP: Final[Mapping[str, str]] = {
    "ar": "ar",
    "ara": "ar",
    "bg": "bg",
    "bul": "bg",
    "chs": "zh-Hans",
    "cht": "zh-Hant",
    "cs": "cs",
    "cze": "cs",
    "da": "da",
    "dan": "da",
    "de": "de",
    "deu": "de",
    "dut": "nl",
    "el": "el",
    "en": "en",
    "eng": "en",
    "es": "es",
    "fi": "fi",
    "fin": "fi",
    "fr": "fr",
    "fra": "fr",
    "fre": "fr",
    "ger": "de",
    "gre": "el",
    "hr": "hr",
    "hrv": "hr",
    "hu": "hu",
    "hun": "hu",
    "it": "it",
    "ita": "it",
    "ja": "ja",
    "jpn": "ja",
    "ko": "ko",
    "kor": "ko",
    "nb": "nb",
    "nl": "nl",
    "nld": "nl",
    "no": "nb",
    "nor": "nb",
    "pl": "pl",
    "pol": "pl",
    "por": "pt",
    "pt": "pt",
    "pt-br": "pt-BR",
    "ru": "ru",
    "rus": "ru",
    "spa": "es",
    "sv": "sv",
    "swe": "sv",
    "tr": "tr",
    "tur": "tr",
    "zh": "zh-Hans",
    "zh-cn": "zh-Hans",
    "zh-hans": "zh-Hans",
    "zh-hant": "zh-Hant",
    "zh-tw": "zh-Hant",
}

_TESSERACT_LANG_MAP: Final[Mapping[str, str]] = {
    "ar": "ara",
    "ara": "ara",
    "bg": "bul",
    "bul": "bul",
    "ces": "ces",
    "chi_sim": "chi_sim",
    "chi_tra": "chi_tra",
    "chs": "chi_sim",
    "cht": "chi_tra",
    "cs": "ces",
    "cze": "ces",
    "da": "dan",
    "dan": "dan",
    "de": "deu",
    "deu": "deu",
    "dut": "nld",
    "el": "ell",
    "ell": "ell",
    "en": "eng",
    "eng": "eng",
    "es": "spa",
    "fi": "fin",
    "fin": "fin",
    "fr": "fra",
    "fra": "fra",
    "fre": "fra",
    "ger": "deu",
    "gre": "ell",
    "he": "heb",
    "heb": "heb",
    "hi": "hin",
    "hin": "hin",
    "hr": "hrv",
    "hrv": "hrv",
    "hu": "hun",
    "hun": "hun",
    "id": "ind",
    "ind": "ind",
    "it": "ita",
    "ita": "ita",
    "ja": "jpn",
    "jpn": "jpn",
    "ko": "kor",
    "kor": "kor",
    "nl": "nld",
    "nld": "nld",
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
    "th": "tha",
    "tha": "tha",
    "tr": "tur",
    "tur": "tur",
    "uk": "ukr",
    "ukr": "ukr",
    "vi": "vie",
    "vie": "vie",
    "zh": "chi_sim",
    "zh-cn": "chi_sim",
    "zh-tw": "chi_tra",
}


def map_language_to_winrt_tag(language: str) -> str | None:
    cleaned = language.strip().lower().replace("_", "-")
    if not cleaned or cleaned == "auto":
        return None
    if cleaned in _WINRT_LANG_MAP:
        return _WINRT_LANG_MAP[cleaned]
    normalized = normalize_language_code(cleaned, default="", allow_auto=True)
    if not normalized or normalized == "auto":
        return None
    return _WINRT_LANG_MAP.get(normalized, normalized)


def resolve_winrt_language(
    language_hint: str, available_tags: Sequence[str]
) -> str | None:
    """Match an explicit language strictly against installed WinRT packages.

    Returns ``None`` only when ``language_hint`` is ``auto``/empty (allowing the
    OS profile default). Raises ``NativeOcrLanguageUnavailableError`` when an
    explicit language has no installed recognizer, preventing silent fallback to
    the user profile language.
    """
    want = map_language_to_winrt_tag(language_hint)
    if want is None:
        return None
    if not available_tags:
        raise NativeOcrLanguageUnavailableError(
            f"Windows OCR has no recognizer language packs installed for '{language_hint}'."
        )
    want_lower = want.lower()
    for tag in available_tags:
        if tag.lower() == want_lower:
            return tag
    # Keep Simplified and Traditional Chinese distinct even when base is 'zh'.
    if want_lower.startswith("zh-"):
        script_token = "hans" if "hans" in want_lower else "hant"
        for tag in available_tags:
            if tag.lower().startswith("zh-") and script_token in tag.lower():
                return tag
        raise NativeOcrLanguageUnavailableError(
            f"Windows OCR language pack for '{language_hint}' ({want}) is not installed "
            f"(available: {', '.join(available_tags)})."
        )
    want_base = want_lower.split("-", 1)[0]
    for tag in available_tags:
        tag_lower = tag.lower()
        if tag_lower == want_base or tag_lower.startswith(f"{want_base}-"):
            return tag
    raise NativeOcrLanguageUnavailableError(
        f"Windows OCR language pack for '{language_hint}' ({want}) is not installed "
        f"(available: {', '.join(available_tags)})."
    )


def map_language_to_tesseract_code(language: str) -> str | None:
    cleaned = language.strip().lower().replace("_", "-")
    if not cleaned or cleaned == "auto":
        return None
    if cleaned in _TESSERACT_LANG_MAP:
        return _TESSERACT_LANG_MAP[cleaned]
    normalized = normalize_language_code(cleaned, default="", allow_auto=True)
    if not normalized or normalized == "auto":
        return None
    return _TESSERACT_LANG_MAP.get(normalized)


def _normalize_observed_tag(raw_tag: object) -> str | None:
    if not isinstance(raw_tag, str):
        return None
    cleaned = raw_tag.strip()
    if not cleaned:
        return None
    normalized = normalize_language_code(cleaned, default="", allow_auto=False)
    return normalized or cleaned.lower()


def _as_finite_float(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


def parse_winrt_payload(
    payload: Mapping[str, object],
    *,
    language_hint: str,
    fallback_width: int,
    fallback_height: int,
    elapsed_ms: int,
) -> HibiStructuredOcrResult:
    raw_w = payload.get("width")
    raw_h = payload.get("height")
    width = int(raw_w) if isinstance(raw_w, (int, float)) and raw_w >= 1 else max(1, fallback_width)
    height = int(raw_h) if isinstance(raw_h, (int, float)) and raw_h >= 1 else max(1, fallback_height)
    observed = _normalize_observed_tag(payload.get("recognizer_language"))

    raw_lines = payload.get("lines")
    lines: list[HibiOcrLine] = []
    if isinstance(raw_lines, list):
        for idx, item in enumerate(raw_lines):
            if not isinstance(item, Mapping):
                continue
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            words: list[HibiOcrWord] = []
            raw_words = item.get("words")
            if isinstance(raw_words, list):
                for wi, word_item in enumerate(raw_words):
                    if not isinstance(word_item, Mapping):
                        continue
                    wt = str(word_item.get("text") or "").strip()
                    wx = _as_finite_float(word_item.get("x"))
                    wy = _as_finite_float(word_item.get("y"))
                    ww = _as_finite_float(word_item.get("w"))
                    wh = _as_finite_float(word_item.get("h"))
                    if not wt or wx is None or wy is None or ww is None or wh is None:
                        continue
                    if ww <= 0.0 or wh <= 0.0:
                        continue
                    words.append(
                        HibiOcrWord(
                            id=f"winrt-w-{idx}-{wi}",
                            text=wt,
                            bbox=clamp_normalized_box(wx, wy, ww, wh),
                            confidence=None,
                        )
                    )
            lx = _as_finite_float(item.get("x"))
            ly = _as_finite_float(item.get("y"))
            lw = _as_finite_float(item.get("w"))
            lh = _as_finite_float(item.get("h"))
            if (
                lx is not None
                and ly is not None
                and lw is not None
                and lh is not None
                and lw > 0.0
                and lh > 0.0
            ):
                line_bbox: NormalizedBox | None = clamp_normalized_box(lx, ly, lw, lh)
            else:
                line_bbox = union_normalized_boxes([w.bbox for w in words])
            if line_bbox is None:
                continue
            lines.append(
                HibiOcrLine(
                    id=f"winrt-line-{len(lines) + 1}",
                    line_index=len(lines),
                    text=text,
                    bbox=line_bbox,
                    words=tuple(words),
                    confidence=None,
                )
            )

    return HibiStructuredOcrResult(
        text="\n".join(line.text for line in lines),
        lines=tuple(lines),
        geometry_source="real",
        observed_language=observed,
        language_hint=language_hint,
        executor="winrt",
        provider_id="native",
        image_width=width,
        image_height=height,
        elapsed_ms=max(1, elapsed_ms),
    )


_WINRT_LIST_SCRIPT: Final = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  $tags = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
  Write-Output (ConvertTo-Json -InputObject $tags -Compress)
} catch {
  Write-Output '[]'
}
"""

_WINRT_OCR_SCRIPT: Final = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$imgPath = $env:HIBI_OCR_IMG
$want = $env:HIBI_OCR_LANG
$allowFallback = ($env:HIBI_OCR_ALLOW_FALLBACK -eq '1')
if ([string]::IsNullOrWhiteSpace($imgPath) -or !(Test-Path -LiteralPath $imgPath)) {
  Write-Output '__HIBI_OCR_ERR__:Missing temp image'
  exit 0
}
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  function AwaitWinRT($op, $resultType) {
    $m = $asTaskGeneric.MakeGenericMethod($resultType)
    $t = $m.Invoke($null, @($op))
    $t.Wait()
    return $t.Result
  }
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
  $null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

  $avail = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  $chosen = $null
  if (-not [string]::IsNullOrWhiteSpace($want)) {
    foreach ($l in $avail) {
      if ($l.LanguageTag -ieq $want) { $chosen = $l; break }
    }
    if ($chosen -eq $null -and -not $want.StartsWith('zh-', [System.StringComparison]::OrdinalIgnoreCase)) {
      $wantBase = ($want -split '-')[0]
      foreach ($l in $avail) {
        if ($l.LanguageTag -ieq $wantBase -or $l.LanguageTag.StartsWith($wantBase + '-', [System.StringComparison]::OrdinalIgnoreCase)) {
          $chosen = $l; break
        }
      }
    }
    if ($chosen -eq $null -and -not $allowFallback) {
      Write-Output ('__HIBI_OCR_ERR__:LANGUAGE_UNAVAILABLE:' + $want)
      exit 0
    }
  }
  $engine = $null
  if ($chosen -ne $null) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($chosen) }
  if ($engine -eq $null -and $allowFallback) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if ($engine -eq $null -and $allowFallback -and $avail.Count -gt 0) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($avail[0]) }
  if ($engine -eq $null) {
    Write-Output '__HIBI_OCR_ERR__:No Windows OCR recognizer language installed'
    exit 0
  }

  $file = AwaitWinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
  $stream = AwaitWinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = AwaitWinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sbmp = AwaitWinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $wImg = [double][Math]::Max(1, $sbmp.PixelWidth)
    $hImg = [double][Math]::Max(1, $sbmp.PixelHeight)
    $res = AwaitWinRT ($engine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
    $outLines = @()
    if ($res -ne $null) {
      foreach ($ln in $res.Lines) {
        if (-not $ln.Text) { continue }
        $minX = 1e9; $minY = 1e9; $maxX = 0.0; $maxY = 0.0
        $wArr = @()
        foreach ($wd in $ln.Words) {
          $r = $wd.BoundingRect
          if ($r.X -lt $minX) { $minX = $r.X }
          if ($r.Y -lt $minY) { $minY = $r.Y }
          if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
          if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
          $wArr += @{ text = $wd.Text; x = ($r.X / $wImg); y = ($r.Y / $hImg); w = ($r.Width / $wImg); h = ($r.Height / $hImg) }
        }
        if ($minX -lt 1e8) {
          $outLines += @{
            text = $ln.Text
            x = ($minX / $wImg)
            y = ($minY / $hImg)
            w = (($maxX - $minX) / $wImg)
            h = (($maxY - $minY) / $hImg)
            words = $wArr
          }
        }
      }
    }
    $recLang = ''
    if ($engine.RecognizerLanguage -ne $null) { $recLang = [string]$engine.RecognizerLanguage.LanguageTag }
    $payload = @{ width = [int]$wImg; height = [int]$hImg; recognizer_language = $recLang; lines = $outLines }
    Write-Output ($payload | ConvertTo-Json -Depth 6 -Compress)
  } finally {
    $stream.Dispose()
  }
} catch {
  Write-Output ('__HIBI_OCR_ERR__:' + $_.Exception.Message)
}
"""


def _encode_powershell(script: str) -> str:
    return base64.b64encode(script.encode("utf-16-le")).decode("ascii")


def _prepare_winrt_png(image: Image.Image) -> tuple[bytes, int, int]:
    width, height = image.size
    if width <= 0 or height <= 0:
        raise NativeOcrInputLimitError("Image dimensions must be positive for Windows OCR.")
    if width > WINRT_MAX_DIMENSION or height > WINRT_MAX_DIMENSION:
        raise NativeOcrInputLimitError(
            f"Image ({width}x{height}) exceeds Windows WinRT OCR maximum dimension ({WINRT_MAX_DIMENSION}px)."
        )
    rgb = image.convert("RGB")
    if (
        (width < _WINRT_UPSCALE_MIN_W or height < _WINRT_UPSCALE_MIN_H)
        and width * 2 <= _WINRT_UPSCALE_MAX_DIM
        and height * 2 <= _WINRT_UPSCALE_MAX_DIM
    ):
        rgb = rgb.resize((width * 2, height * 2), Image.Resampling.BICUBIC)
    buf = BytesIO()
    rgb.save(buf, format="PNG")
    return buf.getvalue(), width, height


def _run_cancellable_subprocess(
    args: Sequence[str],
    *,
    env: Mapping[str, str] | None = None,
    timeout_s: float = _DEFAULT_SUBPROCESS_TIMEOUT_S,
) -> subprocess.CompletedProcess[str]:
    raise_if_cancelled()
    proc = subprocess.Popen(
        list(args),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=dict(env) if env is not None else None,
        creationflags=_CREATE_NO_WINDOW,
    )
    deadline = time.monotonic() + max(0.5, timeout_s)
    try:
        while True:
            raise_if_cancelled()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                proc.kill()
                proc.communicate()
                raise TimeoutError(f"Subprocess timed out after {timeout_s:.1f}s.")
            try:
                stdout, stderr = proc.communicate(timeout=min(0.2, remaining))
                return subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)
            except subprocess.TimeoutExpired:
                continue
    except ExecutionCancelledError:
        proc.kill()
        proc.communicate()
        raise


class WinRTOcrAdapter:
    """Windows WinRT OCR adapter that refuses unsupported explicit languages."""

    def __init__(
        self,
        *,
        timeout_s: float = _DEFAULT_SUBPROCESS_TIMEOUT_S,
        powershell_exe: str = "powershell.exe",
        available_languages_provider: Callable[[], Sequence[str]] | None = None,
    ) -> None:
        self._timeout_s = timeout_s
        self._powershell_exe = powershell_exe
        self._available_languages_provider = available_languages_provider
        self._cached_languages: tuple[str, ...] | None = None
        self._lock = threading.Lock()

    def is_available(self) -> bool:
        return sys.platform == "win32" and bool(shutil.which(self._powershell_exe))

    def list_available_languages(self, *, refresh: bool = False) -> tuple[str, ...]:
        if self._available_languages_provider is not None:
            return tuple(self._available_languages_provider())
        with self._lock:
            if not refresh and self._cached_languages is not None:
                return self._cached_languages
        if not self.is_available():
            return ()
        encoded = _encode_powershell(_WINRT_LIST_SCRIPT)
        completed = _run_cancellable_subprocess(
            [
                self._powershell_exe,
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                encoded,
            ],
            timeout_s=min(self._timeout_s, 15.0),
        )
        raw = completed.stdout.strip()
        tags: tuple[str, ...] = ()
        if raw:
            try:
                parsed: object = json.loads(raw)
            except json.JSONDecodeError:
                parsed = []
            if isinstance(parsed, str):
                tags = (parsed,)
            elif isinstance(parsed, list):
                tags = tuple(str(item).strip() for item in parsed if str(item).strip())
        with self._lock:
            self._cached_languages = tags
        return tags

    def recognize_sync(
        self, image: Image.Image, *, language: str = "auto"
    ) -> HibiStructuredOcrResult:
        if not self.is_available():
            raise NativeOcrUnavailableError("Windows WinRT OCR is not available on this platform.")
        available = self.list_available_languages()
        resolved_tag = resolve_winrt_language(language, available)
        if resolved_tag is None and not available:
            raise NativeOcrLanguageUnavailableError(
                "No Windows OCR recognizer language packs are installed on this host."
            )

        png_bytes, orig_w, orig_h = _prepare_winrt_png(image)
        started = time.perf_counter()
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                prefix="koma_hibi_winrt_", suffix=".png", delete=False
            ) as handle:
                handle.write(png_bytes)
                tmp_path = Path(handle.name)

            env = dict(os.environ)
            env["HIBI_OCR_IMG"] = str(tmp_path)
            env["HIBI_OCR_LANG"] = resolved_tag or ""
            env["HIBI_OCR_ALLOW_FALLBACK"] = "1" if resolved_tag is None else "0"
            completed = _run_cancellable_subprocess(
                [
                    self._powershell_exe,
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-EncodedCommand",
                    _encode_powershell(_WINRT_OCR_SCRIPT),
                ],
                env=env,
                timeout_s=self._timeout_s,
            )
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass

        stdout = completed.stdout.strip()
        if stdout.startswith(_WINRT_ERR_PREFIX):
            err_msg = stdout[len(_WINRT_ERR_PREFIX):].strip()
            if err_msg.startswith("LANGUAGE_UNAVAILABLE:"):
                raise NativeOcrLanguageUnavailableError(
                    f"Windows OCR language pack for '{language}' is not installed."
                )
            raise NativeOcrUnavailableError(f"Windows WinRT OCR failed: {err_msg}")
        if not stdout:
            stderr = completed.stderr.strip() or "Windows WinRT OCR produced no output."
            raise NativeOcrUnavailableError(stderr)

        try:
            payload: object = json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise NativeOcrUnavailableError(
                f"Failed to parse Windows WinRT OCR output: {exc}"
            ) from exc
        if not isinstance(payload, Mapping):
            raise NativeOcrUnavailableError("Windows WinRT OCR returned unexpected JSON payload.")

        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return parse_winrt_payload(
            payload,
            language_hint=language,
            fallback_width=orig_w,
            fallback_height=orig_h,
            elapsed_ms=elapsed_ms,
        )

    async def recognize(
        self, image: Image.Image, *, language: str = "auto"
    ) -> HibiStructuredOcrResult:
        return await asyncio.to_thread(self.recognize_sync, image, language=language)


def parse_tesseract_tsv(
    tsv_text: str,
    *,
    image_width: int,
    image_height: int,
    language_hint: str,
    observed_language: str | None,
    elapsed_ms: int,
) -> HibiStructuredOcrResult:
    """Parse Tesseract TSV output into structured lines and words."""
    img_w = float(max(1, image_width))
    img_h = float(max(1, image_height))
    rows = tsv_text.splitlines()
    if not rows:
        return HibiStructuredOcrResult(
            text="",
            lines=(),
            geometry_source="real",
            observed_language=observed_language,
            language_hint=language_hint,
            executor="tesseract",
            provider_id="tesseract",
            image_width=max(1, image_width),
            image_height=max(1, image_height),
            elapsed_ms=max(1, elapsed_ms),
        )

    header = rows[0].split("\t")
    col = {name: idx for idx, name in enumerate(header)}
    required = ("level", "block_num", "par_num", "line_num", "left", "top", "width", "height", "conf", "text")
    if any(name not in col for name in required):
        raise NativeOcrUnavailableError("Tesseract TSV output is missing required columns.")

    line_order: list[tuple[int, int, int]] = []
    line_boxes: dict[tuple[int, int, int], NormalizedBox] = {}
    line_words: dict[tuple[int, int, int], list[HibiOcrWord]] = {}

    for row in rows[1:]:
        parts = row.split("\t")
        if len(parts) <= col["text"]:
            continue
        try:
            level = int(parts[col["level"]])
            key = (
                int(parts[col["block_num"]]),
                int(parts[col["par_num"]]),
                int(parts[col["line_num"]]),
            )
            left = float(parts[col["left"]])
            top = float(parts[col["top"]])
            width = float(parts[col["width"]])
            height = float(parts[col["height"]])
        except ValueError:
            continue

        if level == 4 and width > 0.0 and height > 0.0:
            if key not in line_words:
                line_order.append(key)
                line_words[key] = []
            line_boxes[key] = clamp_normalized_box(
                left / img_w, top / img_h, width / img_w, height / img_h
            )
        elif level == 5:
            word_text = parts[col["text"]].strip()
            if not word_text or width <= 0.0 or height <= 0.0:
                continue
            if key not in line_words:
                line_order.append(key)
                line_words[key] = []
            raw_conf = _as_finite_float(
                float(parts[col["conf"]]) if parts[col["conf"]].strip() else None
            )
            conf: float | None = None
            if raw_conf is not None and 0.0 <= raw_conf <= 100.0:
                conf = round(raw_conf / 100.0, 4)
            words_list = line_words[key]
            words_list.append(
                HibiOcrWord(
                    id=f"tess-w-{len(line_order)}-{len(words_list)}",
                    text=word_text,
                    bbox=clamp_normalized_box(
                        left / img_w, top / img_h, width / img_w, height / img_h
                    ),
                    confidence=conf,
                )
            )

    lines: list[HibiOcrLine] = []
    for key in line_order:
        words = line_words.get(key, [])
        if not words:
            continue
        bbox = line_boxes.get(key) or union_normalized_boxes([w.bbox for w in words])
        if bbox is None:
            continue
        confs = [w.confidence for w in words if w.confidence is not None]
        avg_conf = round(sum(confs) / len(confs), 4) if confs else None
        lines.append(
            HibiOcrLine(
                id=f"tess-line-{len(lines) + 1}",
                line_index=len(lines),
                text=" ".join(w.text for w in words),
                bbox=bbox,
                words=tuple(words),
                confidence=avg_conf,
            )
        )

    return HibiStructuredOcrResult(
        text="\n".join(line.text for line in lines),
        lines=tuple(lines),
        geometry_source="real",
        observed_language=observed_language,
        language_hint=language_hint,
        executor="tesseract",
        provider_id="tesseract",
        image_width=max(1, image_width),
        image_height=max(1, image_height),
        elapsed_ms=max(1, elapsed_ms),
    )


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(65_536):
            digest.update(chunk)
    return digest.hexdigest()


class TesseractOcrAdapter:
    """Reusable local Tesseract adapter with verified traineddata and warm worker."""

    def __init__(
        self,
        *,
        tesseract_cmd: str | None = None,
        tessdata_dir: str | Path | None = None,
        pinned_sha256: Mapping[str, str] | None = None,
        timeout_s: float = _DEFAULT_SUBPROCESS_TIMEOUT_S,
    ) -> None:
        self._tesseract_cmd = tesseract_cmd
        self._tessdata_dir = Path(tessdata_dir) if tessdata_dir is not None else None
        self._pinned_sha256 = {
            k.lower(): v.lower() for k, v in (pinned_sha256 or {}).items()
        }
        self._timeout_s = timeout_s
        self._lock = threading.Lock()
        self._verified_files: dict[tuple[Path, str], tuple[int, int]] = {}
        self._executor: ThreadPoolExecutor | None = None

    def _resolve_binary(self) -> str:
        cmd = self._tesseract_cmd or os.getenv("MINI_BACKEND_TESSERACT_CMD", "").strip() or "tesseract"
        resolved = shutil.which(cmd) if not Path(cmd).is_file() else cmd
        if not resolved:
            raise NativeOcrUnavailableError("Tesseract executable is not installed on this host.")
        return resolved

    def _resolve_tessdata_dir(self) -> Path | None:
        if self._tessdata_dir is not None:
            return self._tessdata_dir
        env_dir = os.getenv("MINI_BACKEND_TESSDATA_DIR") or os.getenv("TESSDATA_PREFIX")
        if env_dir and env_dir.strip():
            return Path(env_dir.strip())
        return None

    def verify_traineddata(self, tess_lang: str) -> Path:
        tessdata_dir = self._resolve_tessdata_dir()
        if tessdata_dir is None:
            raise NativeOcrLanguageUnavailableError(
                f"Tesseract traineddata directory is not configured for '{tess_lang}'."
            )
        candidate = tessdata_dir / f"{tess_lang}.traineddata"
        if not candidate.is_file():
            raise NativeOcrLanguageUnavailableError(
                f"Tesseract traineddata '{tess_lang}.traineddata' not found in {tessdata_dir}."
            )
        stat = candidate.stat()
        if stat.st_size <= 0:
            raise NativeOcrLanguageUnavailableError(
                f"Tesseract traineddata '{tess_lang}.traineddata' is empty."
            )
        cache_key = (candidate, tess_lang)
        fingerprint = (stat.st_mtime_ns, stat.st_size)
        with self._lock:
            if self._verified_files.get(cache_key) == fingerprint:
                return candidate
        expected_sha = self._pinned_sha256.get(tess_lang.lower())
        if expected_sha is not None:
            actual_sha = _sha256_file(candidate)
            if actual_sha.lower() != expected_sha:
                raise NativeOcrLanguageUnavailableError(
                    f"Tesseract traineddata '{tess_lang}.traineddata' failed SHA-256 verification."
                )
        with self._lock:
            self._verified_files[cache_key] = fingerprint
        return candidate

    def is_available(self) -> bool:
        try:
            self._resolve_binary()
            return True
        except NativeOcrUnavailableError:
            return False

    def _ensure_executor(self) -> ThreadPoolExecutor:
        with self._lock:
            if self._executor is None:
                self._executor = ThreadPoolExecutor(
                    max_workers=1, thread_name_prefix="koma-tesseract"
                )
            return self._executor

    def _prepare_image(self, image: Image.Image) -> tuple[Image.Image, int, int]:
        width, height = image.size
        if width <= 0 or height <= 0:
            raise NativeOcrInputLimitError("Image dimensions must be positive for Tesseract OCR.")
        rgb = image.convert("RGB")
        longest = max(width, height)
        if longest < _TESS_MIN_UPSCALE_DIM:
            scale = min(2.0, _TESS_MIN_UPSCALE_DIM / longest)
            rgb = rgb.resize(
                (max(1, round(width * scale)), max(1, round(height * scale))),
                Image.Resampling.BICUBIC,
            )
        elif longest > _TESS_MAX_CROP_DIM and max(width / height, height / width) <= 2.5:
            scale = _TESS_MAX_CROP_DIM / longest
            rgb = rgb.resize(
                (max(1, round(width * scale)), max(1, round(height * scale))),
                Image.Resampling.BICUBIC,
            )
        return rgb, rgb.width, rgb.height

    def recognize_sync(
        self, image: Image.Image, *, language: str = "en"
    ) -> HibiStructuredOcrResult:
        binary = self._resolve_binary()
        tess_lang = map_language_to_tesseract_code(language)
        if tess_lang is None:
            raise NativeOcrLanguageUnavailableError(
                f"No Tesseract language mapping available for '{language}'."
            )
        traineddata = self.verify_traineddata(tess_lang)
        prepared, prep_w, prep_h = self._prepare_image(image)
        started = time.perf_counter()
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                prefix="koma_hibi_tess_", suffix=".png", delete=False
            ) as handle:
                prepared.save(handle, format="PNG")
                tmp_path = Path(handle.name)
            completed = _run_cancellable_subprocess(
                [
                    binary,
                    str(tmp_path),
                    "stdout",
                    "--tessdata-dir",
                    str(traineddata.parent),
                    "-l",
                    tess_lang,
                    "--oem",
                    "1",
                    "--psm",
                    "6",
                    "tsv",
                ],
                timeout_s=self._timeout_s,
            )
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass

        if completed.returncode != 0:
            err = completed.stderr.strip() or f"Tesseract exited with code {completed.returncode}."
            raise NativeOcrUnavailableError(err)

        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return parse_tesseract_tsv(
            completed.stdout,
            image_width=prep_w,
            image_height=prep_h,
            language_hint=language,
            observed_language=None,
            elapsed_ms=elapsed_ms,
        )

    async def recognize(
        self, image: Image.Image, *, language: str = "en"
    ) -> HibiStructuredOcrResult:
        loop = asyncio.get_running_loop()
        executor = self._ensure_executor()
        return await loop.run_in_executor(
            executor, lambda: self.recognize_sync(image, language=language)
        )

    def release(self) -> None:
        with self._lock:
            executor = self._executor
            self._executor = None
            self._verified_files.clear()
        if executor is not None:
            executor.shutdown(wait=True, cancel_futures=True)

    def close(self) -> None:
        self.release()


type LocalOcrFallbackRunner = Callable[
    [Image.Image, str], Awaitable[HibiStructuredOcrResult]
]


async def recognize_local_with_fallback(
    image: Image.Image,
    *,
    language: str = "auto",
    winrt_adapter: WinRTOcrAdapter | None = None,
    tesseract_adapter: TesseractOcrAdapter | None = None,
    local_ocr_fallback: LocalOcrFallbackRunner | None = None,
) -> HibiStructuredOcrResult:
    """Run local-only native OCR with optional local-engine fallback.

    Never invokes any remote or network OCR service when local engines are
    unavailable or refuse an unsupported language.
    """
    errors: list[str] = []

    if winrt_adapter is not None and winrt_adapter.is_available():
        try:
            return await winrt_adapter.recognize(image, language=language)
        except (
            NativeOcrUnavailableError,
            NativeOcrLanguageUnavailableError,
            NativeOcrInputLimitError,
        ) as exc:
            errors.append(str(exc))

    if tesseract_adapter is not None and tesseract_adapter.is_available():
        try:
            return await tesseract_adapter.recognize(image, language=language)
        except (
            NativeOcrUnavailableError,
            NativeOcrLanguageUnavailableError,
            NativeOcrInputLimitError,
        ) as exc:
            errors.append(str(exc))

    if local_ocr_fallback is not None:
        return await local_ocr_fallback(image, language)

    if errors:
        raise NativeOcrLanguageUnavailableError(" | ".join(errors))
    raise NativeOcrUnavailableError(
        f"No local OCR provider is available for language '{language}'."
    )
