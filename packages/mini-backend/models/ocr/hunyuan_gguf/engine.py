from __future__ import annotations

import base64
import ctypes
import logging
import os
from collections.abc import Callable
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import release_onnx_gpu_memory
from core.llama_runtime import ensure_llama_cpp_ready
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import (
    LazyRuntime,
    ModelFilesMissingError,
    RuntimeDependencyMissingError,
    build_result,
    missing_files,
)
from models.ocr.hunyuan_gguf.storage import (
    HUNYUAN_OCR_GGUF_FILES,
    HUNYUAN_OCR_GGUF_MODEL_ID,
    resolve_hunyuan_ocr_gguf_model_dir,
)
from models.ocr.registry import get_ocr_cache_clearer
from models.translation.llama_server import LLAMA_SERVER_URL_ENV, LlamaServerChatModel

logger = logging.getLogger(__name__)

_OCR_PROMPT = "Extract all text from this image verbatim."
_STOP_MARKERS = ("<｜hy_end▁of▁sentence｜>", "<｜hy_Assistant｜>", "<｜hy_User｜>")


class _InProcessHunyuanMtmdRuntime:
    """In-process HunyuanOCR 1.5 runtime backed directly by libllama + libmtmd."""

    def __init__(
        self,
        *,
        model_path: Path,
        mmproj_path: Path,
        n_ctx: int = 2048,
        use_gpu: bool = True,
        on_invalidate: Callable[[], None] | None = None,
    ) -> None:
        llama_mod = ensure_llama_cpp_ready(require_mtmd=True, prefer_gpu=use_gpu)
        import llama_cpp.llama_cpp as llama_c  # pyright: ignore[reportMissingImports]
        import llama_cpp.mtmd_cpp as mtmd_c  # pyright: ignore[reportMissingImports]

        self._llama_c = llama_c
        self._mtmd_c = mtmd_c
        self._llama: Any = None
        self._mtmd_ctx: Any = None

        n_gpu_layers = -1 if use_gpu else 0
        if n_gpu_layers != 0:
            clearer = on_invalidate if on_invalidate is not None else get_ocr_cache_clearer()
            release_onnx_gpu_memory(exclude=(clearer,) if clearer is not None else ())

        try:
            self._llama = llama_mod.Llama(
                model_path=str(model_path),
                n_ctx=n_ctx,
                n_gpu_layers=n_gpu_layers,
                verbose=False,
            )
        except Exception:  # noqa: BLE001
            if n_gpu_layers == 0:
                raise
            logger.warning("hunyuan_ocr_gguf.gpu_retry_cpu")
            self._llama = llama_mod.Llama(
                model_path=str(model_path),
                n_ctx=n_ctx,
                n_gpu_layers=0,
                verbose=False,
            )
            use_gpu = False

        try:
            self._mtmd_ctx = self._init_mtmd(mmproj_path, use_gpu=use_gpu)
        except Exception:  # noqa: BLE001
            self.close()
            raise

    def _init_mtmd(self, mmproj_path: Path, *, use_gpu: bool) -> Any:
        mtmd_c = self._mtmd_c
        ctx_params = mtmd_c.mtmd_context_params_default()
        ctx_params.use_gpu = bool(use_gpu)
        ctx_params.print_timings = False
        ctx_params.n_threads = int(getattr(self._llama, "n_threads", 4) or 4)
        mtmd_ctx = mtmd_c.mtmd_init_from_file(
            str(mmproj_path).encode("utf-8"),
            self._llama.model,
            ctx_params,
        )
        if mtmd_ctx is None and use_gpu:
            logger.warning("hunyuan_ocr_gguf.mtmd_gpu_retry_cpu")
            ctx_params.use_gpu = False
            mtmd_ctx = mtmd_c.mtmd_init_from_file(
                str(mmproj_path).encode("utf-8"),
                self._llama.model,
                ctx_params,
            )
        if mtmd_ctx is None:
            raise RuntimeError(f"Failed to initialize mtmd vision projector: {mmproj_path}")
        return mtmd_ctx

    def recognize_crop(self, png_bytes: bytes, *, max_tokens: int = 256) -> str:
        llama = self._llama
        llama_c = self._llama_c
        mtmd_c = self._mtmd_c
        mtmd_ctx = self._mtmd_ctx
        if llama is None or mtmd_ctx is None:
            raise RuntimeError("HunyuanOCR in-process runtime is closed.")

        llama.reset()
        media_marker = mtmd_c.mtmd_default_marker().decode("utf-8")
        # Matches HunyuanOCR.Q4_K_M.gguf tokenizer.chat_template; BOS is explicit so add_special=False.
        prompt = f"<｜hy_begin▁of▁sentence｜>{media_marker}{_OCR_PROMPT}<｜hy_User｜>"
        prompt_bytes = prompt.encode("utf-8")

        buf = (ctypes.c_uint8 * len(png_bytes)).from_buffer_copy(png_bytes)
        bitmap = mtmd_c.mtmd_helper_bitmap_init_from_buf(mtmd_ctx, buf, len(png_bytes), False)
        if bitmap is None:
            raise RuntimeError("Failed to decode crop image into mtmd bitmap.")

        chunks = mtmd_c.mtmd_input_chunks_init()
        if chunks is None:
            mtmd_c.mtmd_bitmap_free(bitmap)
            raise RuntimeError("Failed to allocate mtmd_input_chunks.")

        try:
            input_text = mtmd_c.mtmd_input_text()
            input_text.text = prompt_bytes
            if hasattr(input_text, "text_len"):
                input_text.text_len = len(prompt_bytes)
            input_text.add_special = False
            input_text.parse_special = True

            bitmap_array = (mtmd_c.mtmd_bitmap_p_ctypes * 1)(bitmap)
            tok_rc = mtmd_c.mtmd_tokenize(
                mtmd_ctx,
                chunks,
                ctypes.byref(input_text),
                bitmap_array,
                1,
            )
            if tok_rc != 0:
                raise RuntimeError(f"mtmd_tokenize failed with code {tok_rc}")

            new_n_past = llama_c.llama_pos(0)
            n_batch = int(getattr(llama, "n_batch", 512) or 512)
            eval_rc = mtmd_c.mtmd_helper_eval_chunks(
                mtmd_ctx,
                llama.ctx,
                chunks,
                llama_c.llama_pos(0),
                llama_c.llama_seq_id(0),
                n_batch,
                True,
                ctypes.byref(new_n_past),
            )
            if eval_rc != 0:
                raise RuntimeError(f"mtmd_helper_eval_chunks failed with code {eval_rc}")

            llama.n_tokens = int(new_n_past.value)
            eos_token = int(llama.token_eos())
            vocab = llama_c.llama_model_get_vocab(llama.model)
            is_eog_fn = getattr(llama_c, "llama_vocab_is_eog", None)
            generated_tokens: list[int] = []
            for _ in range(max_tokens):
                raise_if_cancelled()
                token = int(llama.sample(temp=0.0))
                if token == eos_token or (is_eog_fn is not None and bool(is_eog_fn(vocab, token))):
                    break
                generated_tokens.append(token)
                llama.eval([token])

            text = llama.detokenize(generated_tokens).decode("utf-8", errors="replace")
            for marker in _STOP_MARKERS:
                if marker in text:
                    text = text.split(marker, 1)[0]
            return text.strip()
        finally:
            mtmd_c.mtmd_input_chunks_free(chunks)
            mtmd_c.mtmd_bitmap_free(bitmap)

    def close(self) -> None:
        mtmd_ctx = self._mtmd_ctx
        self._mtmd_ctx = None
        if mtmd_ctx is not None:
            try:
                self._mtmd_c.mtmd_free(mtmd_ctx)
            except Exception:  # noqa: BLE001
                pass
        llama = self._llama
        self._llama = None
        if llama is not None:
            close_fn = getattr(llama, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:  # noqa: BLE001
                    pass


class HunyuanGgufOcrEngine(BaseOCR):
    key = HUNYUAN_OCR_GGUF_MODEL_ID
    name = "HunyuanOCR 1.5 (GGUF)"
    batch_size = 8

    def __init__(
        self,
        *,
        model_dir: str | Path | None = None,
        use_gpu: bool = True,
        on_invalidate: Callable[[], None] | None = None,
    ) -> None:
        resolved = (
            Path(model_dir).expanduser().resolve()
            if model_dir is not None
            else resolve_hunyuan_ocr_gguf_model_dir()
        )
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for hunyuan_ocr_1_5_gguf.")
        self.model_dir = resolved
        self.use_gpu = use_gpu
        self._on_invalidate = on_invalidate
        self._runtime: LazyRuntime[Any] = LazyRuntime(self._load_runtime)

    def _load_runtime(self) -> Any:
        missing = missing_files(self.model_dir, HUNYUAN_OCR_GGUF_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)
        external_url = os.getenv(LLAMA_SERVER_URL_ENV, "").strip()
        if external_url:
            return LlamaServerChatModel(base_url=external_url)
        try:
            return _InProcessHunyuanMtmdRuntime(
                model_path=self.model_dir / HUNYUAN_OCR_GGUF_FILES[0],
                mmproj_path=self.model_dir / HUNYUAN_OCR_GGUF_FILES[1],
                n_ctx=2048,
                use_gpu=self.use_gpu,
                on_invalidate=self._on_invalidate,
            )
        except Exception as exc:  # noqa: BLE001
            raise RuntimeDependencyMissingError(
                self.key, f"in-process llama.cpp/mtmd ({exc})"
            ) from exc

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "en",
    ) -> list[OCRTextResult]:
        _ = language
        runtime = self._runtime.get()
        rgb = image.convert("RGB")
        results: list[OCRTextResult] = []
        for region in regions:
            raise_if_cancelled()
            x1, y1, x2, y2 = region.bbox
            crop = rgb.crop((max(0, x1), max(0, y1), min(rgb.width, x2), min(rgb.height, y2)))
            if crop.width <= 0 or crop.height <= 0:
                results.append(OCRTextResult.empty(region, model_key=self.key))
                continue
            buf = BytesIO()
            crop.save(buf, format="PNG")
            png_bytes = buf.getvalue()

            if isinstance(runtime, LlamaServerChatModel):
                uri = f"data:image/png;base64,{base64.b64encode(png_bytes).decode('ascii')}"
                messages: list[dict[str, object]] = [
                    {
                        "role": "user",
                        "content": [
                            {"type": "image_url", "image_url": {"url": uri}},
                            {"type": "text", "text": _OCR_PROMPT},
                        ],
                    }
                ]
                payload: Any = runtime.create_chat_completion(
                    messages=messages, temperature=0.0, max_tokens=256
                )
                text = ""
                if isinstance(payload, dict):
                    choices = payload.get("choices")
                    if isinstance(choices, list) and choices:
                        msg = choices[0].get("message") if isinstance(choices[0], dict) else None
                        if isinstance(msg, dict) and isinstance(msg.get("content"), str):
                            text = str(msg["content"]).strip()
            else:
                text = runtime.recognize_crop(png_bytes, max_tokens=256)

            results.append(
                build_result(region, model_key=self.key, text=text, score=0.90 if text else 0.0)
            )
        return results

    def release(self) -> None:
        val = getattr(self._runtime, "_value", None)
        if val is not None and hasattr(val, "close"):
            val.close()
        self._runtime = LazyRuntime(self._load_runtime)
