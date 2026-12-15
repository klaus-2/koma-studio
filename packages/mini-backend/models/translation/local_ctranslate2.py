from __future__ import annotations

import inspect
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Protocol, cast

from core.cancellation import raise_if_cancelled
from models.translation.base_translator import TranslationRequest, TranslationTextResult
from models.translation.errors import LocalModelError, UnsupportedLanguagePairError
from models.translation.local_base import LocalTranslatorBase, normalize_output_whitespace
from models.translation.local_transformers import (
    _NLLB_LANGUAGE_CODES,
    canonical_language,
)

_M2M100_LANGUAGE_FALLBACKS: dict[str, str] = {
    "pt-br": "pt",
    "zh-cn": "zh",
    "zh-tw": "zh",
}

_M2M100_SUPPORTED_LANGUAGES: frozenset[str] = frozenset(
    {
        "af", "am", "ar", "ast", "az", "ba", "be", "bg", "bn", "br", "bs", "ca",
        "ceb", "cs", "cy", "da", "de", "el", "en", "es", "et", "fa", "ff", "fi",
        "fr", "fy", "ga", "gd", "gl", "gu", "ha", "he", "hi", "hr", "ht", "hu",
        "hy", "id", "ig", "ilo", "is", "it", "ja", "jv", "ka", "kk", "km", "kn",
        "ko", "lb", "lg", "ln", "lo", "lt", "lv", "mg", "mk", "ml", "mn", "mr",
        "ms", "my", "ne", "nl", "no", "ns", "oc", "or", "pa", "pl", "ps", "pt",
        "ro", "ru", "sd", "si", "sk", "sl", "so", "sq", "sr", "ss", "su", "sv",
        "sw", "ta", "th", "tl", "tn", "tr", "uk", "ur", "uz", "vi", "wo", "xh",
        "yi", "yo", "zh", "zu",
    }
)

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.?!؟。？！…])\s+")
_CJK_HANGUL_CHAR_RE = re.compile(
    r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]"
)
_NON_CJK_TARGET_PREFIXES = frozenset(
    {"en", "pt", "es", "fr", "de", "it", "nl", "pl", "ru", "tr", "vi", "id", "hu", "fi", "ar", "fa", "th"}
)


def resolve_m2m100_language(language: str) -> str | None:
    canon = canonical_language(language)
    mapped = _M2M100_LANGUAGE_FALLBACKS.get(canon, canon)
    return mapped if mapped in _M2M100_SUPPORTED_LANGUAGES else None


def _split_nmt_segments(text: str) -> tuple[list[str], list[str]]:
    """Split multi-line / multi-sentence bubbles into sentence segments for NMT.

    Returns ``(segments, separators)`` where ``len(separators) == max(0, len(segments) - 1)``.
    """
    lines = text.splitlines()
    segments: list[str] = []
    separators: list[str] = []
    for line_idx, raw_line in enumerate(lines):
        stripped = raw_line.strip()
        if not stripped:
            continue
        parts = [p.strip() for p in _SENTENCE_SPLIT_RE.split(stripped) if p.strip()]
        if not parts:
            continue
        if segments:
            separators.append("\n")
        for part_idx, part in enumerate(parts):
            if part_idx > 0:
                separators.append(" ")
            segments.append(part)
    if not segments:
        return [text.strip()], []
    return segments, separators


def _join_nmt_segments(translated_parts: Sequence[str], separators: Sequence[str]) -> str:
    if not translated_parts:
        return ""
    out: list[str] = [translated_parts[0]]
    for sep, part in zip(separators, translated_parts[1:], strict=False):
        if part:
            out.append(sep)
            out.append(part)
    return "".join(out)


def _ct2_translate_batch(
    translator: Any,
    tokenized: Sequence[Sequence[str]],
    *,
    target_prefix: Sequence[Sequence[str]] | None = None,
    beam_size: int = 4,
    repetition_penalty: float = 1.2,
    no_repeat_ngram_size: int = 3,
    disable_unk: bool = True,
) -> Sequence[_TranslationResult]:
    max_src = max((len(seq) for seq in tokenized), default=16)
    max_decoding_length = min(512, max(64, max_src * 3))
    extra_kwargs: dict[str, Any] = {
        "beam_size": beam_size,
        "repetition_penalty": repetition_penalty,
        "no_repeat_ngram_size": no_repeat_ngram_size,
        "disable_unk": disable_unk,
        "max_decoding_length": max_decoding_length,
    }
    if target_prefix is not None:
        extra_kwargs["target_prefix"] = target_prefix
    try:
        return translator.translate_batch(tokenized, **extra_kwargs)
    except TypeError:
        if target_prefix is not None:
            return translator.translate_batch(tokenized, target_prefix=target_prefix)
        return translator.translate_batch(tokenized)


def _decode_ct2_hypothesis(
    tokenizer: Any,
    tokens: Sequence[str],
    expected_prefix: str,
) -> str:
    if not tokens:
        return ""
    body = tokens[1:] if tokens[0] == expected_prefix else tokens
    ids = tokenizer.convert_tokens_to_ids(body)
    try:
        sig = inspect.signature(tokenizer.decode)
        if "skip_special_tokens" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        ):
            decoded = tokenizer.decode(ids, skip_special_tokens=True)
        else:
            decoded = tokenizer.decode(ids)
    except (TypeError, ValueError):
        decoded = tokenizer.decode(ids)
    return normalize_output_whitespace(decoded)


def _needs_echo_retry(source: str, translated: str, target_language: str) -> bool:
    src = source.strip()
    tgt = translated.strip()
    if not src or not tgt:
        return False
    tgt_prefix = canonical_language(target_language).split("-")[0]
    if tgt_prefix not in _NON_CJK_TARGET_PREFIXES:
        return False
    if not _CJK_HANGUL_CHAR_RE.search(src):
        return False
    if tgt == src:
        return True
    non_space = [ch for ch in tgt if not ch.isspace()]
    if not non_space:
        return False
    cjk_count = sum(1 for ch in non_space if _CJK_HANGUL_CHAR_RE.match(ch))
    return (cjk_count / len(non_space)) > 0.5


class _TranslationResult(Protocol):
    hypotheses: Sequence[Sequence[str]]


class _CT2Translator(Protocol):
    def translate_batch(
        self,
        source: Sequence[Sequence[str]],
        *,
        target_prefix: Sequence[Sequence[str]] | None = None,
    ) -> Sequence[_TranslationResult]: ...


class _SentencePieceProcessor(Protocol):
    def encode(
        self,
        input: Sequence[str],  # noqa: A002 — mirrors sentencepiece's parameter name
        *,
        out_type: type[str],
        enable_sampling: bool,
        alpha: float,
        nbest_size: int,
    ) -> list[list[str]]: ...


class _M2M100Tokenizer(Protocol):
    src_lang: str
    lang_code_to_token: dict[str, str]

    def encode(self, text: str) -> list[int]: ...
    def convert_ids_to_tokens(self, ids: Sequence[int]) -> list[str]: ...
    def convert_tokens_to_ids(self, tokens: Sequence[str]) -> list[int]: ...
    def decode(self, token_ids: Sequence[int]) -> str: ...


class _NllbCt2Tokenizer(Protocol):
    src_lang: str

    def encode(self, text: str) -> list[int]: ...
    def convert_ids_to_tokens(self, ids: Sequence[int]) -> list[str]: ...
    def convert_tokens_to_ids(self, tokens: Sequence[str]) -> list[int]: ...
    def decode(self, token_ids: Sequence[int]) -> str: ...


def _first_hypothesis(result: _TranslationResult) -> str:
    return "".join(result.hypotheses[0]) if result.hypotheses else ""


class SugoiLocalTranslator(LocalTranslatorBase):
    key = "sugoi_v4_ja_en_ct2"
    name = "Sugoi v4 JA→EN (CT2)"

    def __init__(self, model_dir: str | Path | None = None, device: str = "cpu") -> None:
        super().__init__(key=self.key, model_dir=model_dir)
        self.device = device
        self._translator: _CT2Translator | None = None
        self._tokenizer: _SentencePieceProcessor | None = None

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        if (request.source_language, request.target_language) != ("ja", "en"):
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

    def _ensure_runtime(self) -> None:
        if self._translator is not None and self._tokenizer is not None:
            return
        try:
            import ctranslate2  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
            import sentencepiece  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
        except ImportError as exc:
            raise LocalModelError(
                "Local translation dependencies (ctranslate2/sentencepiece) are not installed."
            ) from exc

        tokenizer_path = self.model_dir / "spm" / "spm.ja.nopretok.model"
        if not tokenizer_path.is_file():
            raise LocalModelError(f"Sugoi tokenizer not found in {self.model_dir}")

        self._translator = cast(
            _CT2Translator, ctranslate2.Translator(str(self.model_dir), device=self.device)
        )
        self._tokenizer = cast(
            _SentencePieceProcessor,
            sentencepiece.SentencePieceProcessor(model_file=str(tokenizer_path)),  # pyright: ignore[reportCallIssue] - real signature takes model_file; stubs are wrong
        )

    def _runtime(self) -> tuple[_CT2Translator, _SentencePieceProcessor]:
        if self._translator is None or self._tokenizer is None:
            raise LocalModelError("Sugoi runtime is not loaded.")
        return self._translator, self._tokenizer

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        raise_if_cancelled()
        translator, tokenizer = self._runtime()
        normalized = [region.text.replace(".", "@").replace("．", "@") for region in request.regions]
        tokenized = tokenizer.encode(
            normalized, out_type=str, enable_sampling=True, alpha=0.1, nbest_size=-1
        )
        outputs = translator.translate_batch(tokenized)
        translated = [
            normalize_output_whitespace(_first_hypothesis(result).replace("@", "."))
            for result in outputs
        ]
        return [
            self._result(region, text)
            for region, text in zip(request.regions, translated, strict=True)
        ]


class M2M100LocalTranslator(LocalTranslatorBase):
    key = "m2m100_1_2b_ct2"
    name = "M2M100 1.2B (CT2)"

    def __init__(self, model_dir: str | Path | None = None, device: str = "cpu") -> None:
        super().__init__(key=self.key, model_dir=model_dir)
        self.device = device
        self._translator: _CT2Translator | None = None
        self._tokenizer: _M2M100Tokenizer | None = None

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        if (
            resolve_m2m100_language(request.source_language) is None
            or resolve_m2m100_language(request.target_language) is None
        ):
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

    def _ensure_runtime(self) -> None:
        if self._translator is not None and self._tokenizer is not None:
            return
        try:
            import ctranslate2  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
            from transformers import (  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
                AutoTokenizer,
            )
        except ImportError as exc:
            raise LocalModelError(
                "Local translation dependencies (ctranslate2/transformers) are not installed."
            ) from exc

        if not (self.model_dir / "model.bin").is_file():
            raise LocalModelError(f"M2M100 model not found in {self.model_dir}")

        self._translator = cast(
            _CT2Translator, ctranslate2.Translator(str(self.model_dir), device=self.device)
        )
        self._tokenizer = cast(
            _M2M100Tokenizer,
            AutoTokenizer.from_pretrained(str(self.model_dir), clean_up_tokenization_spaces=False),
        )

    def _runtime(self) -> tuple[_CT2Translator, _M2M100Tokenizer]:
        if self._translator is None or self._tokenizer is None:
            raise LocalModelError("M2M100 runtime is not loaded.")
        return self._translator, self._tokenizer

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        raise_if_cancelled()
        translator, tokenizer = self._runtime()
        src_lang = resolve_m2m100_language(request.source_language)
        tgt_lang = resolve_m2m100_language(request.target_language)
        if src_lang is None or tgt_lang is None:
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )
        target_token = tokenizer.lang_code_to_token.get(tgt_lang)
        if target_token is None:
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

        non_empty = [region for region in request.regions if region.text.strip()]
        if not non_empty:
            return [self._result(region, "") for region in request.regions]

        tokenizer.src_lang = src_lang
        tokenized = [
            tokenizer.convert_ids_to_tokens(tokenizer.encode(region.text.strip()))
            for region in non_empty
        ]
        outputs = _ct2_translate_batch(
            translator,
            tokenized,
            target_prefix=[[target_token]] * len(tokenized),
        )
        translated_by_id: dict[str, str] = {}
        for region, result in zip(non_empty, outputs, strict=True):
            translated_by_id[region.id] = (
                _decode_ct2_hypothesis(tokenizer, result.hypotheses[0], target_token)
                if result.hypotheses
                else ""
            )
        return [
            self._result(region, translated_by_id.get(region.id, ""))
            for region in request.regions
        ]


_NLLB_CT2_NAMES: dict[str, str] = {
    "nllb-200-600m-int8": "NLLB-200 600M int8 (CT2)",
    "nllb-200-1.3b-int8-ct2": "NLLB-200 1.3B int8 (CT2)",
}


class NllbCt2LocalTranslator(LocalTranslatorBase):
    def __init__(
        self, model_key: str, model_dir: str | Path | None = None, device: str = "cpu"
    ) -> None:
        if model_key not in _NLLB_CT2_NAMES:
            raise LocalModelError(f"Unknown NLLB CT2 model: {model_key}")
        super().__init__(key=model_key, model_dir=model_dir)
        self.key = model_key
        self.name = _NLLB_CT2_NAMES[model_key]
        self.device = device
        self._translator: _CT2Translator | None = None
        self._tokenizer: _NllbCt2Tokenizer | None = None

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        if (
            canonical_language(request.source_language) not in _NLLB_LANGUAGE_CODES
            or canonical_language(request.target_language) not in _NLLB_LANGUAGE_CODES
        ):
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

    def _nllb_code(self, language: str, request: TranslationRequest) -> str:
        code = _NLLB_LANGUAGE_CODES.get(canonical_language(language))
        if code is None:
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )
        return code

    def _ensure_runtime(self) -> None:
        if self._translator is not None and self._tokenizer is not None:
            return
        try:
            import ctranslate2  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
            from transformers import (  # pyright: ignore[reportMissingImports, reportMissingTypeStubs]
                AutoTokenizer,
            )
        except ImportError as exc:
            raise LocalModelError(
                "Local translation dependencies (ctranslate2/transformers) are not installed."
            ) from exc

        if not (self.model_dir / "model.bin").is_file():
            raise LocalModelError(f"{self.key} model not found in {self.model_dir}")

        self._translator = cast(
            _CT2Translator, ctranslate2.Translator(str(self.model_dir), device=self.device)
        )
        self._tokenizer = cast(
            _NllbCt2Tokenizer,
            AutoTokenizer.from_pretrained(str(self.model_dir), clean_up_tokenization_spaces=False),
        )

    def _runtime(self) -> tuple[_CT2Translator, _NllbCt2Tokenizer]:
        if self._translator is None or self._tokenizer is None:
            raise LocalModelError(f"{self.key} runtime is not loaded.")
        return self._translator, self._tokenizer

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        raise_if_cancelled()
        translator, tokenizer = self._runtime()
        tokenizer.src_lang = self._nllb_code(request.source_language, request)
        target_code = self._nllb_code(request.target_language, request)

        non_empty = [region for region in request.regions if region.text.strip()]
        if not non_empty:
            return [self._result(region, "") for region in request.regions]

        flat_segments: list[str] = []
        region_spans: list[tuple[str, int, int, list[str]]] = []
        for region in non_empty:
            segs, seps = _split_nmt_segments(region.text)
            start = len(flat_segments)
            flat_segments.extend(segs)
            region_spans.append((region.id, start, len(flat_segments), seps))

        tokenized = [
            tokenizer.convert_ids_to_tokens(tokenizer.encode(seg))
            for seg in flat_segments
        ]
        outputs = _ct2_translate_batch(
            translator,
            tokenized,
            target_prefix=[[target_code]] * len(tokenized),
        )
        decoded_segments = [
            _decode_ct2_hypothesis(tokenizer, result.hypotheses[0], target_code)
            if result.hypotheses
            else ""
            for result in outputs
        ]

        # Single-segment retry if a CJK/Hangul segment echoed verbatim into a Latin target.
        retry_indices = [
            idx
            for idx, (src_seg, dec_seg) in enumerate(
                zip(flat_segments, decoded_segments, strict=True)
            )
            if _needs_echo_retry(src_seg, dec_seg, request.target_language)
        ]
        if retry_indices:
            raise_if_cancelled()
            retry_toks = [
                tokenizer.convert_ids_to_tokens(
                    tokenizer.encode(re.sub(r"\s+", " ", flat_segments[idx]).strip())
                )
                for idx in retry_indices
            ]
            retry_outs = _ct2_translate_batch(
                translator,
                retry_toks,
                target_prefix=[[target_code]] * len(retry_toks),
                beam_size=4,
                repetition_penalty=1.25,
                no_repeat_ngram_size=3,
                disable_unk=True,
            )
            for idx, r_out in zip(retry_indices, retry_outs, strict=True):
                if r_out.hypotheses:
                    candidate = _decode_ct2_hypothesis(tokenizer, r_out.hypotheses[0], target_code)
                    if candidate and not _needs_echo_retry(
                        flat_segments[idx], candidate, request.target_language
                    ):
                        decoded_segments[idx] = candidate

        translated_by_id: dict[str, str] = {}
        for region_id, start, end, seps in region_spans:
            translated_by_id[region_id] = _join_nmt_segments(decoded_segments[start:end], seps)

        return [
            self._result(region, translated_by_id.get(region.id, ""))
            for region in request.regions
        ]
