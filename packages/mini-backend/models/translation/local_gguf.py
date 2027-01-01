"""Local GGUF translation via llama-cpp-python."""

from __future__ import annotations

import inspect
import logging
import os
import re
from collections.abc import Callable
from pathlib import Path
from typing import Protocol, cast

from core.cancellation import ExecutionCancelledError, raise_if_cancelled
from core.device import (
    _resolve_forced_profile,
    get_device_info,
    is_low_vram_gpu,
    release_onnx_gpu_memory,
)
from core.languages import get_language_label
from core.llama_runtime import ensure_llama_cpp_ready
from core.threads import INTRA_OP_THREADS_ENV, env_thread_limit
from models.translation.base_translator import (
    TranslationInputRegion,
    TranslationRequest,
    TranslationTextResult,
)
from models.translation.chunking import estimate_tokens, split_regions_by_token_budget
from models.translation.errors import LocalModelError, UnsupportedLanguagePairError
from models.translation.gguf_manifests import (
    GGUFModelConfig,
    load_custom_gguf_configs,
)
from models.translation.index_translate import (
    INDEX_KEY,
    INDEX_LANGUAGES,
    index_batch_prompt,
    index_prompt,
    index_user_notes,
    is_suspect_batch_translation,
    parse_index_batch_json,
    split_index_text,
)
from models.translation.json_types import JsonValue
from models.translation.llama_server import (
    GGUF_BACKEND_ENV,
    LLAMA_SERVER_URL_ENV,
    LlamaServerChatModel,
    resolve_llama_server_binary,
)
from models.translation.llama_server_provision import ensure_llama_server_binary
from models.translation.local_base import LocalTranslatorBase

logger = logging.getLogger(__name__)

_translator_cache_invalidate: Callable[[], None] | None = None


def set_translator_cache_invalidate(invalidate: Callable[[], None]) -> None:
    """Registered by the factory so engines never import it back."""
    global _translator_cache_invalidate
    _translator_cache_invalidate = invalidate


_JA = frozenset({"ja"})
_EN = frozenset({"en"})
_ZH_CN = frozenset({"zh", "zh-cn"})
_HUNYUAN_LANGUAGES = frozenset(
    {
        "zh", "zh-cn", "zh-tw", "en", "fr", "pt", "pt-br", "es", "ja", "tr", "ru", "ar", "ko",
        "th", "it", "de", "vi", "ms", "id", "tl", "hi", "pl", "nl", "km", "my", "fa", "gu", "ur",
        "te", "mr", "he", "bn", "ta", "uk", "bo", "kk", "mn", "ug", "yue", "cs",
    }
)
_SOTA_MULTILINGUAL_LANGUAGES = _HUNYUAN_LANGUAGES | frozenset({"hu", "fi", "sv", "no", "da", "ro", "el"})
_EUROLLM_LANGUAGES = frozenset(
    {
        "en", "pt", "pt-br", "es", "fr", "de", "it", "nl", "pl", "ru", "uk", "cs", "tr", "hu",
        "fi", "sv", "no", "da", "ro", "el", "ja", "zh", "zh-cn", "zh-tw", "ko", "ar",
    }
)

GGUF_MODEL_CONFIGS: dict[str, GGUFModelConfig] = {
    INDEX_KEY: GGUFModelConfig(
        "Index-Translate-9B.Q4_K_M.gguf", INDEX_LANGUAGES | {"auto"}, INDEX_LANGUAGES,
        name="Index-Translate 9B (Q4_K_M)",
    ),
    "vntl_llama3_8b_v2": GGUFModelConfig("vntl-llama3-8b-v2-hf-q8_0.gguf", _JA, _EN),
    "lfm2_350m_enjp_mt": GGUFModelConfig(
        "LFM2-350M-ENJP-MT-Q4_0.gguf", _JA | _EN, _EN | _JA, n_ctx=1024
    ),
    "sakura_galtransl_7b_v3_7": GGUFModelConfig("Sakura-Galtransl-7B-v3.7-IQ4_XS.gguf", _JA, _ZH_CN),
    "sakura_1_5b_qwen2_5_v1_0": GGUFModelConfig("sakura-1.5b-qwen2.5-v1.0-Q5KS.gguf", _JA, _ZH_CN),
    "hunyuan_7b_mt_v1_0": GGUFModelConfig(
        "Hunyuan-MT-7B-q4_k_m.gguf", _HUNYUAN_LANGUAGES, _HUNYUAN_LANGUAGES
    ),
    "hy_mt3_1_8b": GGUFModelConfig(
        "Hy-MT3-1.8B-Q4_K_M.gguf", _HUNYUAN_LANGUAGES, _HUNYUAN_LANGUAGES, n_ctx=4096
    ),
    "hy_mt3_7b": GGUFModelConfig(
        "Hy-MT3-7B-Q4_K_M.gguf", _HUNYUAN_LANGUAGES, _HUNYUAN_LANGUAGES, n_ctx=4096
    ),
    "hy_mt3_30b_a3b": GGUFModelConfig(
        "Hy-MT3-30B-A3B-Q4_K_M.gguf", _HUNYUAN_LANGUAGES, _HUNYUAN_LANGUAGES, n_ctx=4096, cpu_moe=True
    ),
    "gemma4_e4b_mt": GGUFModelConfig(
        "gemma-4-E4B-it-Q4_K_M.gguf",
        _SOTA_MULTILINGUAL_LANGUAGES,
        _SOTA_MULTILINGUAL_LANGUAGES,
        n_ctx=4096,
        mmproj_file="mmproj-F16.gguf",
    ),
    "gemma4_12b_mt": GGUFModelConfig(
        "gemma-4-12b-it-Q4_K_M.gguf",
        _SOTA_MULTILINGUAL_LANGUAGES,
        _SOTA_MULTILINGUAL_LANGUAGES,
        n_ctx=4096,
        mmproj_file="mmproj-F16.gguf",
    ),
    "gemma4_26b_a4b_mt": GGUFModelConfig(
        "gemma-4-26B-A4B-it-UD-Q4_K_M.gguf",
        _SOTA_MULTILINGUAL_LANGUAGES,
        _SOTA_MULTILINGUAL_LANGUAGES,
        n_ctx=4096,
        mmproj_file="mmproj-F16.gguf",
        cpu_moe=True,
    ),
    "qwen3_8b_mt": GGUFModelConfig(
        "Qwen3-8B-Q4_K_M.gguf",
        _SOTA_MULTILINGUAL_LANGUAGES,
        _SOTA_MULTILINGUAL_LANGUAGES,
        n_ctx=4096,
        no_think=True,
    ),
    "eurollm_9b_2512": GGUFModelConfig(
        "EuroLLM-9B-Instruct-2512.Q4_K_M.gguf",
        _EUROLLM_LANGUAGES,
        _EUROLLM_LANGUAGES,
        n_ctx=4096,
    ),
    "translategemma_4b": GGUFModelConfig(
        "translategemma-4b-it.Q4_K_M.gguf",
        _SOTA_MULTILINGUAL_LANGUAGES,
        _SOTA_MULTILINGUAL_LANGUAGES,
        n_ctx=4096,
        mmproj_file="translategemma-4b-it.mmproj-Q8_0.gguf",
    ),
    "hunyuan_mt_chimera_7b": GGUFModelConfig(
        "Hunyuan-MT-Chimera-7B-q4_k_m.gguf",
        _HUNYUAN_LANGUAGES,
        _HUNYUAN_LANGUAGES,
        n_ctx=4096,
    ),
    "galtransl_v4_4b": GGUFModelConfig(
        "Galtransl-v4-4B-2601-Q5_K_S.gguf", _JA, _ZH_CN, n_ctx=4096
    ),
    "sakura_14b_qwen3": GGUFModelConfig(
        "sakura-14b-qwen3-v1.5-iq4xs.gguf", _JA, _ZH_CN, n_ctx=4096, no_think=True
    ),
}

_SYSTEM_PROMPT = (
    "You are a professional manga translator. "
    "Translate {source_language} manga dialogue into natural {target_language} "
    "that fits inside speech bubbles. "
    "Preserve character voice, emotional tone, relationship nuance, emphasis, "
    "and sound effects naturally. Keep the wording concise. "
    "Do not add notes, explanations, or romanization. "
    'If the input contains <block id="N">...</block>, translate only the text '
    "inside each block. Keep every block tag exactly unchanged, including ids, "
    "order, and block count. Do not merge blocks, split blocks, or add any text "
    "outside the blocks."
)
_BLOCK_PATTERN = re.compile(r'<block\s+id="([^"]+)">(.*?)</block>', re.DOTALL)
_THINK_PATTERN = re.compile(r"<think>.*?</think>", re.DOTALL)
_TEMPERATURE = 0.1
_MAX_TOKENS = 1000


class _ChatModel(Protocol):
    def create_chat_completion(
        self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int
    ) -> JsonValue: ...


def _format_blocks(regions: tuple[TranslationInputRegion, ...]) -> str:
    return "\n".join(
        f'<block id="{region.id}">{region.text.strip()}</block>'
        for region in regions
        if region.text.strip()
    )


def _parse_block_translations(
    raw: str, regions: tuple[TranslationInputRegion, ...]
) -> dict[str, str]:
    results = {match.group(1): match.group(2).strip() for match in _BLOCK_PATTERN.finditer(raw)}
    if results or not regions:
        return results
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    return {region.id: line for region, line in zip(regions, lines, strict=False)}


def _completion_text(output: JsonValue) -> str:
    if not isinstance(output, dict):
        return ""
    choices = output.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    first = choices[0]
    if not isinstance(first, dict):
        return ""
    message = first.get("message")
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    return content.strip() if isinstance(content, str) else ""


def _stream_delta_text(chunk: object) -> str:
    if not isinstance(chunk, dict):
        return ""
    choices = chunk.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    first = choices[0]
    if not isinstance(first, dict):
        return ""
    delta = first.get("delta")
    if isinstance(delta, dict):
        content = delta.get("content")
        if isinstance(content, str):
            return content
    message = first.get("message")
    if isinstance(message, dict):
        content = message.get("content")
        if isinstance(content, str):
            return content
    return ""


def _has_degenerate_repetition(text: str) -> bool:
    if len(text) < 160:
        return False
    tail = text[-256:]
    for span in (24, 32, 48, 64):
        if len(tail) < span * 4:
            continue
        unit = tail[-span:]
        if unit.strip() and tail.endswith(unit * 4):
            return True
    return False


def _completion_kwarg_support(llm: _ChatModel) -> tuple[bool, bool]:
    if isinstance(llm, LlamaServerChatModel):
        return False, False
    fn = getattr(llm, "create_chat_completion", None)
    if not callable(fn):
        return False, False
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False, False
    params = sig.parameters
    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    supports_stream = "stream" in params or has_var_kw
    supports_repeat = "repeat_penalty" in params or has_var_kw
    return supports_stream, supports_repeat


def _run_chat_completion_cancellable(
    llm: _ChatModel,
    *,
    messages: list[dict[str, object]],
    temperature: float,
    max_tokens: int,
    disable_thinking: bool = False,
) -> str:
    raise_if_cancelled()
    if disable_thinking and isinstance(llm, LlamaServerChatModel):
        return _completion_text(llm.create_chat_completion(
            messages=messages, temperature=temperature, max_tokens=max_tokens,
            chat_template_kwargs={"enable_thinking": False},
        ))
    supports_stream, supports_repeat = _completion_kwarg_support(llm)
    if not supports_stream:
        output = llm.create_chat_completion(
            messages=messages,
            temperature=temperature,
            max_tokens=max_tokens,
        )
        return _completion_text(output)

    kwargs: dict[str, object] = {
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": True,
    }
    if supports_repeat:
        kwargs["repeat_penalty"] = 1.0 if disable_thinking else 1.1

    stream_iter = llm.create_chat_completion(**kwargs)  # type: ignore[call-arg]
    if isinstance(stream_iter, dict):
        return _completion_text(stream_iter)

    parts: list[str] = []
    chunk_count = 0
    close_fn = getattr(stream_iter, "close", None)
    try:
        for chunk in stream_iter:  # type: ignore[union-attr]
            raise_if_cancelled()
            delta = _stream_delta_text(chunk)
            if delta:
                parts.append(delta)
                chunk_count += 1
                if chunk_count % 16 == 0 and _has_degenerate_repetition("".join(parts)):
                    logger.warning("translation.gguf.degenerate_repetition_stopped")
                    break
    finally:
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                logger.warning("translation.gguf.stream_close_failed", exc_info=True)
    return "".join(parts).strip()


class GGUFLocalTranslator(LocalTranslatorBase):
    def __init__(
        self,
        model_key: str,
        model_dir: str | Path | None = None,
        *,
        on_invalidate: Callable[[], None] | None = None,
        prefer_cpu: bool = False,
    ) -> None:
        config = GGUF_MODEL_CONFIGS.get(model_key) or load_custom_gguf_configs().get(
            model_key
        )
        if config is None:
            raise LocalModelError(f"Unknown GGUF model: {model_key}")
        super().__init__(key=model_key, model_dir=model_dir)
        self.key = model_key
        self.name = config.name or model_key.replace("_", " ").title()
        self._config = config
        self._llm: _ChatModel | None = None
        self._on_invalidate = on_invalidate
        self._prefer_cpu = prefer_cpu

    def _invalidate_peer_caches(self) -> Callable[[], None]:
        """Own-cache clearer to exclude from ONNX GPU eviction."""
        if self._on_invalidate is not None:
            return self._on_invalidate
        if _translator_cache_invalidate is not None:
            return _translator_cache_invalidate
        return lambda: None

    def _validate_language_pair(self, request: TranslationRequest) -> None:
        source = request.source_language.lower()
        target = request.target_language.lower()
        if source not in self._config.source_languages or target not in self._config.target_languages:
            raise UnsupportedLanguagePairError(
                self.key, request.source_language, request.target_language
            )

    def _effective_n_gpu_layers(self) -> int:
        if self._prefer_cpu or self._config.n_gpu_layers == 0:
            return 0
        if _resolve_forced_profile() == "cpu":
            return 0
        if self.key == INDEX_KEY:
            device = get_device_info()
            if not device.has_gpu:
                return 0
            if is_low_vram_gpu(device):
                return 6 if (device.vram_gb or 0) >= 4 else 0
        return self._config.n_gpu_layers

    def _effective_n_ctx(self) -> int:
        if self._effective_n_gpu_layers() == 0:
            return self._config.n_ctx
        if self._config.n_ctx > 2048 and is_low_vram_gpu(get_device_info()):
            return 2048
        return self._config.n_ctx

    def _build_llama_cpp(
        self, gguf_path: Path, n_threads: int | None
    ) -> _ChatModel:
        raise_if_cancelled()
        requested_gpu_layers = self._effective_n_gpu_layers()
        llama_mod = ensure_llama_cpp_ready(prefer_gpu=requested_gpu_layers != 0)
        Llama = llama_mod.Llama
        effective_n_ctx = self._effective_n_ctx()

        def _create(n_gpu_layers: int) -> _ChatModel:
            raise_if_cancelled()
            cpu_options: dict[str, bool] = {}
            if n_gpu_layers != 0:
                release_onnx_gpu_memory(exclude=(self._invalidate_peer_caches(),))
            else:
                # Zero model layers still allow llama.cpp to offload individual operations.
                cpu_options = {"offload_kqv": False, "op_offload": False}
            if self.key == INDEX_KEY:
                from llama_cpp.llama_chat_format import Jinja2ChatFormatter

                model = Llama(
                    model_path=str(gguf_path), n_ctx=effective_n_ctx,
                    n_gpu_layers=n_gpu_layers, n_batch=128, n_threads=n_threads,
                    verbose=False, **cpu_options,
                )
                try:
                    model.chat_handler = Jinja2ChatFormatter(
                        template="{% set enable_thinking = false %}" + model.metadata["tokenizer.chat_template"],
                        eos_token="<|im_end|>", bos_token="",
                    ).to_chat_handler()
                except Exception:
                    model.close()
                    raise
                return model
            if n_threads is not None:
                return cast(
                    _ChatModel,
                    Llama(
                        model_path=str(gguf_path),
                        n_ctx=effective_n_ctx,
                        n_gpu_layers=n_gpu_layers,
                        n_threads=n_threads,
                        verbose=False,
                        **cpu_options,
                    ),
                )
            return cast(
                _ChatModel,
                Llama(
                    model_path=str(gguf_path),
                    n_ctx=effective_n_ctx,
                    n_gpu_layers=n_gpu_layers,
                    verbose=False,
                    **cpu_options,
                ),
            )

        try:
            return _create(requested_gpu_layers)
        except ExecutionCancelledError:
            raise
        except Exception:
            if requested_gpu_layers == 0:
                raise
            logger.warning(
                "translation.gguf.llama_cpp_gpu_retry_cpu",
                extra={"translator": self.key},
            )
            return _create(0)

    def _build_llama_server(
        self, gguf_path: Path, n_threads: int | None
    ) -> _ChatModel:
        binary_path = resolve_llama_server_binary() or ensure_llama_server_binary()
        if not gguf_path.is_file():
            raise LocalModelError(f"GGUF model not found: {gguf_path}")
        mmproj_path: Path | None = None
        if self._config.mmproj_file:
            candidate = self.model_dir / self._config.mmproj_file
            if candidate.is_file():
                mmproj_path = candidate
        requested_gpu_layers = self._effective_n_gpu_layers()
        if requested_gpu_layers != 0:
            release_onnx_gpu_memory(exclude=(self._invalidate_peer_caches(),))
        try:
            return LlamaServerChatModel(
                binary_path=binary_path,
                model_path=gguf_path,
                n_ctx=self._config.n_ctx,
                n_gpu_layers=requested_gpu_layers,
                n_threads=n_threads,
                cpu_moe=self._config.cpu_moe,
                mmproj_path=mmproj_path,
            )
        except LocalModelError:
            if requested_gpu_layers == 0:
                raise
            logger.warning(
                "translation.gguf.llama_server_gpu_retry_cpu",
                extra={"translator": self.key},
            )
            return LlamaServerChatModel(
                binary_path=binary_path,
                model_path=gguf_path,
                n_ctx=self._config.n_ctx,
                n_gpu_layers=0,
                n_threads=n_threads,
                cpu_moe=self._config.cpu_moe,
                mmproj_path=mmproj_path,
            )

    def _ensure_runtime(self) -> None:
        if self._llm is not None:
            return
        backend = os.getenv(GGUF_BACKEND_ENV, "").strip().lower()
        external_url = os.getenv(LLAMA_SERVER_URL_ENV, "").strip()
        n_threads = env_thread_limit(INTRA_OP_THREADS_ENV)
        gguf_path = self.model_dir / self._config.gguf_file

        if backend and backend not in {"auto", "llama-server", "llama_cpp"}:
            raise LocalModelError(f"Unsupported {GGUF_BACKEND_ENV}: {backend!r}")

        if backend != "llama_cpp" and external_url:
            logger.info(
                "translation.gguf.loading",
                extra={"translator": self.key, "backend": "llama-server-url"},
            )
            self._llm = LlamaServerChatModel(base_url=external_url)
            return

        if backend == "llama-server":
            logger.info(
                "translation.gguf.loading",
                extra={"translator": self.key, "path": str(gguf_path), "backend": "llama-server"},
            )
            self._llm = self._build_llama_server(gguf_path, n_threads)
            return

        if backend != "llama_cpp" and self._config.cpu_moe:
            logger.info(
                "translation.gguf.loading",
                extra={"translator": self.key, "path": str(gguf_path), "backend": "llama-server"},
            )
            self._llm = self._build_llama_server(gguf_path, n_threads)
            return

        if not gguf_path.is_file():
            raise LocalModelError(f"GGUF model not found: {gguf_path}")

        raise_if_cancelled()
        try:
            logger.info(
                "translation.gguf.loading",
                extra={"translator": self.key, "path": str(gguf_path), "backend": "llama_cpp"},
            )
            self._llm = self._build_llama_cpp(gguf_path, n_threads)
            return
        except ExecutionCancelledError:
            raise
        except ImportError as exc:
            raise LocalModelError("llama-cpp-python is not installed.") from exc
        except LocalModelError:
            raise
        except Exception as exc:
            raise LocalModelError(
                f"Failed to load GGUF model '{self.key}' in-process: {exc}"
            ) from exc

    def _close_llm(self, llm: _ChatModel | None) -> None:
        if llm is None:
            return
        close_fn = getattr(llm, "close", None)
        if not callable(close_fn):
            return
        try:
            close_fn()
        except Exception:
            logger.warning("translation.gguf.close_failed", exc_info=True)

    def _exit_inference(self) -> None:
        with self._close_lock:
            self._in_inference = False
            if not self._close_pending:
                return
            llm = self._llm
            self._llm = None
            self._close_pending = False
        self._close_llm(llm)

    def close(self) -> None:
        """Drop the runtime. A live inference call closes it when it exits."""
        with self._close_lock:
            if self._in_inference:
                self._close_pending = True
                return
            llm = self._llm
            self._llm = None
            self._close_pending = False
        self._close_llm(llm)

    def _infer_simple_per_region(
        self,
        request: TranslationRequest,
        non_empty: tuple[TranslationInputRegion, ...],
        output_budget: int,
    ) -> list[TranslationTextResult]:
        target_label = get_language_label(request.target_language)
        system_prompt = f"Translate to {target_label}."
        if self.key == "hy_mt3_1_8b":
            system_prompt += " Return only the translation. If the text cannot be translated, copy it unchanged."
        translations: dict[str, str] = {}
        for region in non_empty:
            raise_if_cancelled()
            raw_content = _run_chat_completion_cancellable(
                self._llm,  # type: ignore[arg-type]
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": region.text.strip()},
                ],
                temperature=_TEMPERATURE,
                max_tokens=min(output_budget, 256),
            )
            raw = _THINK_PATTERN.sub("", raw_content).strip()
            match = _BLOCK_PATTERN.search(raw)
            translations[region.id] = match.group(2).strip() if match else raw
        return [self._result(region, translations.get(region.id, "")) for region in request.regions]

    def _infer_index_single(
        self,
        region: TranslationInputRegion,
        request: TranslationRequest,
        *,
        effective_n_ctx: int,
        output_budget: int,
        note_context: str,
    ) -> str:
        input_budget = max(128, (effective_n_ctx - 192) // 2)
        pieces = split_index_text(region.text.strip(), input_budget, estimate_tokens)
        translated_pieces: list[str] = []
        for piece in pieces:
            raise_if_cancelled()
            prompt = index_prompt(piece, request.target_language, request.glossary, note_context)
            if note_context and estimate_tokens(prompt) + 288 > effective_n_ctx:
                prompt = index_prompt(piece, request.target_language, request.glossary)
            available = max(64, effective_n_ctx - estimate_tokens(prompt) - 32)
            piece_max_tokens = min(
                output_budget,
                available,
                max(256, estimate_tokens(piece) * 2),
            )
            raw_piece = _run_chat_completion_cancellable(
                self._llm,  # type: ignore[arg-type]
                messages=[{"role": "user", "content": prompt}],
                temperature=0.0,
                max_tokens=piece_max_tokens,
                disable_thinking=True,
            )
            translated_pieces.append(_THINK_PATTERN.sub("", raw_piece).strip())
        return "\n".join(translated_pieces)

    def _infer_index_translate(
        self,
        request: TranslationRequest,
        non_empty: tuple[TranslationInputRegion, ...],
        *,
        effective_n_ctx: int,
        output_budget: int,
    ) -> list[TranslationTextResult]:
        user_notes = index_user_notes(request.extra_context, request.glossary)
        note_context = "\n".join(f"[note] {note}" for note in user_notes)
        index_results: dict[str, str] = {}

        if len(non_empty) == 1:
            only = non_empty[0]
            index_results[only.id] = self._infer_index_single(
                only,
                request,
                effective_n_ctx=effective_n_ctx,
                output_budget=output_budget,
                note_context=note_context,
            )
            return [self._result(region, index_results.get(region.id, "")) for region in request.regions]

        batch_chunks = split_regions_by_token_budget(
            non_empty,
            context_window=effective_n_ctx,
            max_output_tokens=min(output_budget, max(256, effective_n_ctx // 2)),
            system_tokens=160,
            safety_margin=128,
            region_text_fn=lambda region: f'  "00": "{region.text.strip()}",\n',
        )
        for chunk in batch_chunks:
            raise_if_cancelled()
            if len(chunk.regions) == 1:
                only = chunk.regions[0]
                index_results[only.id] = self._infer_index_single(
                    only,
                    request,
                    effective_n_ctx=effective_n_ctx,
                    output_budget=output_budget,
                    note_context=note_context,
                )
                continue
            keyed_items = [
                (f"{idx:02d}", region.text.strip())
                for idx, region in enumerate(chunk.regions, start=1)
            ]
            expected_keys = [key for key, _ in keyed_items]
            prompt = index_batch_prompt(
                keyed_items,
                request.target_language,
                request.glossary,
                user_notes,
            )
            available = max(128, effective_n_ctx - estimate_tokens(prompt) - 32)
            batch_max_tokens = min(
                output_budget,
                available,
                max(256, sum(estimate_tokens(text) for _, text in keyed_items) * 3 + 96),
            )
            raw_batch = _run_chat_completion_cancellable(
                self._llm,  # type: ignore[arg-type]
                messages=[{"role": "user", "content": prompt}],
                temperature=0.0,
                max_tokens=batch_max_tokens,
                disable_thinking=True,
            )
            parsed = parse_index_batch_json(raw_batch, expected_keys)
            for key, region in zip(expected_keys, chunk.regions, strict=True):
                candidate = parsed.get(key)
                peer_sources = [peer.text for peer in chunk.regions if peer.id != region.id]
                peer_translations = [parsed.get(peer_key, "") for peer_key in expected_keys if peer_key != key]
                if candidate is not None and not is_suspect_batch_translation(
                    region.text.strip(),
                    candidate,
                    peer_sources,
                    peer_translations,
                ):
                    index_results[region.id] = candidate
                else:
                    index_results[region.id] = self._infer_index_single(
                        region,
                        request,
                        effective_n_ctx=effective_n_ctx,
                        output_budget=output_budget,
                        note_context=note_context,
                    )
        return [self._result(region, index_results.get(region.id, "")) for region in request.regions]

    def _infer(self, request: TranslationRequest) -> list[TranslationTextResult]:
        if self._llm is None:
            raise LocalModelError(f"{self.key} runtime is not loaded.")
        non_empty = tuple(region for region in request.regions if region.text.strip())
        if not non_empty:
            return [self._result(region, "") for region in request.regions]
        effective_n_ctx = self._effective_n_ctx()
        output_budget = min(_MAX_TOKENS, max(128, effective_n_ctx // 2))
        if self.key == INDEX_KEY:
            return self._infer_index_translate(
                request,
                non_empty,
                effective_n_ctx=effective_n_ctx,
                output_budget=output_budget,
            )
        if self.key in {"lfm2_350m_enjp_mt", "hunyuan_7b_mt_v1_0"}:
            return self._infer_simple_per_region(request, non_empty, output_budget)
        system_prompt = _SYSTEM_PROMPT.format(
            source_language=get_language_label(request.source_language),
            target_language=get_language_label(request.target_language),
        )
        chunks = split_regions_by_token_budget(
            non_empty,
            context_window=effective_n_ctx,
            max_output_tokens=output_budget,
            system_tokens=estimate_tokens(system_prompt),
            safety_margin=64,
            region_text_fn=lambda region: f'<block id="{region.id}">{region.text.strip()}</block>',
        )
        translations: dict[str, str] = {}
        for chunk in chunks:
            raise_if_cancelled()
            user_content = _format_blocks(chunk.regions)
            if self._config.no_think:
                user_content = f"/no_think\n{user_content}"
            raw_content = _run_chat_completion_cancellable(
                self._llm,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_content},
                ],
                temperature=_TEMPERATURE,
                max_tokens=output_budget,
            )
            raw_text = _THINK_PATTERN.sub("", raw_content).strip()
            translations.update(
                _parse_block_translations(raw_text, chunk.regions)
            )
        if self.key == "hy_mt3_1_8b" and len(non_empty) > 1 and all(
            translations.get(region.id) == region.text.strip() for region in non_empty
        ):
            return self._infer_simple_per_region(request, non_empty, output_budget)
        return [self._result(region, translations.get(region.id, "")) for region in request.regions]
