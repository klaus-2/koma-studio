from __future__ import annotations

import base64
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image

from core.cancellation import raise_if_cancelled
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import LazyRuntime, ModelFilesMissingError, RuntimeDependencyMissingError, build_result, missing_files
from models.ocr.hunyuan_gguf.storage import (
    HUNYUAN_OCR_GGUF_FILES,
    HUNYUAN_OCR_GGUF_MODEL_ID,
    resolve_hunyuan_ocr_gguf_model_dir,
)
import os
from models.translation.llama_server import (
    LLAMA_SERVER_URL_ENV,
    LlamaServerChatModel,
    resolve_llama_server_binary,
)
from models.translation.llama_server_provision import ensure_llama_server_binary


class HunyuanGgufOcrEngine(BaseOCR):
    key = HUNYUAN_OCR_GGUF_MODEL_ID
    name = "HunyuanOCR 1.5 (GGUF)"
    batch_size = 8

    def __init__(self, *, model_dir: str | Path | None = None, use_gpu: bool = True) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_hunyuan_ocr_gguf_model_dir()
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for hunyuan_ocr_1_5_gguf.")
        self.model_dir = resolved
        self.use_gpu = use_gpu
        self._runtime: LazyRuntime[LlamaServerChatModel] = LazyRuntime(self._load_runtime)

    def _load_runtime(self) -> LlamaServerChatModel:
        missing = missing_files(self.model_dir, HUNYUAN_OCR_GGUF_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)
        external_url = os.getenv(LLAMA_SERVER_URL_ENV, "").strip()
        if external_url:
            return LlamaServerChatModel(base_url=external_url)
        binary = resolve_llama_server_binary()
        if binary is None:
            try:
                binary = ensure_llama_server_binary()
            except Exception as exc:  # noqa: BLE001
                raise RuntimeDependencyMissingError(self.key, f"llama-server ({exc})") from exc
        n_gpu_layers = -1 if self.use_gpu else 0
        try:
            return LlamaServerChatModel(
                binary_path=binary,
                model_path=self.model_dir / HUNYUAN_OCR_GGUF_FILES[0],
                mmproj_path=self.model_dir / HUNYUAN_OCR_GGUF_FILES[1],
                n_ctx=2048,
                n_gpu_layers=n_gpu_layers,
            )
        except Exception:  # noqa: BLE001
            if n_gpu_layers == 0:
                raise
            return LlamaServerChatModel(
                binary_path=binary,
                model_path=self.model_dir / HUNYUAN_OCR_GGUF_FILES[0],
                mmproj_path=self.model_dir / HUNYUAN_OCR_GGUF_FILES[1],
                n_ctx=2048,
                n_gpu_layers=0,
            )

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "en",
    ) -> list[OCRTextResult]:
        _ = language
        server = self._runtime.get()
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
            uri = f"data:image/png;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"
            messages: list[dict[str, object]] = [
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": uri}},
                        {"type": "text", "text": "Extract all text from this image verbatim."},
                    ],
                }
            ]
            payload: Any = server.create_chat_completion(messages=messages, temperature=0.0, max_tokens=256)
            text = ""
            if isinstance(payload, dict):
                choices = payload.get("choices")
                if isinstance(choices, list) and choices:
                    msg = choices[0].get("message") if isinstance(choices[0], dict) else None
                    if isinstance(msg, dict) and isinstance(msg.get("content"), str):
                        text = str(msg["content"]).strip()
            results.append(build_result(region, model_key=self.key, text=text, score=0.90 if text else 0.0))
        return results

    def release(self) -> None:
        val = getattr(self._runtime, "_value", None)
        if val is not None and hasattr(val, "close"):
            val.close()
        self._runtime = LazyRuntime(self._load_runtime)
