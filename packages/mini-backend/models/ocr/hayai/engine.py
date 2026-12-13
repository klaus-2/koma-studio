from __future__ import annotations

import inspect
from collections.abc import Callable
from pathlib import Path
from typing import Any

from PIL import Image

from core.cancellation import raise_if_cancelled
from core.device import (
    DeviceInfo,
    get_device_info,
    is_low_vram_gpu,
    release_gpu_memory,
    release_onnx_gpu_memory,
    resolve_torch_device,
    torch_device_ordinal,
)
from models.ocr.base_ocr import BaseOCR, OCRInputRegion, OCRTextResult
from models.ocr.common import LazyRuntime, ModelFilesMissingError, RuntimeDependencyMissingError, build_result, missing_files
from models.ocr.hayai.storage import HAYAI_FILES, HAYAI_MODEL_ID, resolve_hayai_model_dir
from models.ocr.registry import get_ocr_cache_clearer


class HayaiOcrEngine(BaseOCR):
    key = HAYAI_MODEL_ID
    name = "Hayai OCR v2.7 Supernova"
    batch_size = 8

    def __init__(
        self,
        *,
        model_dir: str | Path | None = None,
        use_gpu: bool = True,
        device_info: DeviceInfo | None = None,
        on_invalidate: Callable[[], None] | None = None,
    ) -> None:
        resolved = Path(model_dir).expanduser().resolve() if model_dir is not None else resolve_hayai_model_dir()
        if resolved is None:
            raise RuntimeError("KOMA_MODELS_ROOT is not configured for hayai_ocr_v2_7.")
        self.model_dir = resolved
        self.use_gpu = use_gpu
        self._device_info = device_info
        self._on_invalidate = on_invalidate
        self._runtime: LazyRuntime[tuple[Any, Any, Any, str, Any, bool, int]] = LazyRuntime(self._load_runtime)

    def _invalidate_peer_caches(self) -> Callable[[], None] | None:
        if self._on_invalidate is not None:
            return self._on_invalidate
        return get_ocr_cache_clearer()

    def _load_runtime(self) -> tuple[Any, Any, Any, str, Any, bool, int]:
        try:
            import torch  # noqa: PLC0415
            from transformers import AutoModel, AutoProcessor  # noqa: PLC0415
        except ImportError as exc:
            raise RuntimeDependencyMissingError(self.key, "torch + transformers") from exc

        missing = missing_files(self.model_dir, HAYAI_FILES)
        if missing:
            raise ModelFilesMissingError(self.model_dir, missing)

        info = self._device_info if self._device_info is not None else get_device_info()
        device = resolve_torch_device(
            info,
            prefer_cpu=not self.use_gpu,
            allow_cuda=True,
            allow_hip=True,
            allow_mps=True,
            torch_module=torch,
        )
        dtype = torch.float32
        use_cuda_graph = False
        effective_batch = self.batch_size
        ordinal = torch_device_ordinal(device)
        if device != "cpu":
            clearer = self._invalidate_peer_caches()
            release_onnx_gpu_memory(exclude=(clearer,) if clearer is not None else ())
            low_vram = is_low_vram_gpu(info)
            is_hip = info.acceleration_profile == "amd-rocm" or bool(
                getattr(getattr(torch, "version", None), "hip", None)
            )
            if ordinal is not None and not is_hip:
                major = 7
                try:
                    major, _ = torch.cuda.get_device_capability(ordinal)
                except Exception:  # noqa: BLE001
                    major = 7
                if major >= 7 and not low_vram:
                    dtype = torch.float16
                    use_cuda_graph = True
                else:
                    dtype = torch.float32
                    use_cuda_graph = False
                    effective_batch = 2
            elif not low_vram:
                dtype = torch.float16
                use_cuda_graph = False
            else:
                dtype = torch.float32
                use_cuda_graph = False
                effective_batch = 2

        processor = AutoProcessor.from_pretrained(str(self.model_dir), trust_remote_code=True, local_files_only=True)
        model = AutoModel.from_pretrained(
            str(self.model_dir),
            trust_remote_code=True,
            torch_dtype=dtype,
            local_files_only=True,
        ).to(device)
        model.eval()
        return model, processor, torch, device, dtype, use_cuda_graph, effective_batch

    def _recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "ja",
    ) -> list[OCRTextResult]:
        _ = language
        model, processor, torch, device, dtype, use_cuda_graph, effective_batch = self._runtime.get()
        rgb = image.convert("RGB")
        results: list[OCRTextResult | None] = [None] * len(regions)
        valid_entries: list[tuple[int, Image.Image]] = []

        for idx, region in enumerate(regions):
            raise_if_cancelled()
            x1, y1, x2, y2 = region.bbox
            crop = rgb.crop((max(0, x1), max(0, y1), min(rgb.width, x2), min(rgb.height, y2)))
            if crop.width <= 0 or crop.height <= 0:
                results[idx] = OCRTextResult.empty(region, model_key=self.key)
            else:
                valid_entries.append((idx, crop))

        if valid_entries:
            ocr_fn = getattr(model, "ocr", None)
            if callable(ocr_fn):
                raise_if_cancelled()
                with torch.inference_mode():
                    texts = ocr_fn(
                        [crop for _, crop in valid_entries],
                        processor,
                        max_new_tokens=256,
                        max_patches="auto",
                        use_cuda_graph=use_cuda_graph,
                        dtype=dtype,
                        batch_size=effective_batch,
                    )
                for (orig_idx, _), raw_text in zip(valid_entries, texts, strict=False):
                    text = str(raw_text).strip()
                    results[orig_idx] = build_result(
                        regions[orig_idx],
                        model_key=self.key,
                        text=text,
                        score=0.96 if text else 0.0,
                    )
            else:
                gen_params = inspect.signature(model.generate).parameters
                accepts_valid_indices = "valid_indices" in gen_params
                accepts_tokenizer = "tokenizer" in gen_params
                for orig_idx, crop in valid_entries:
                    raise_if_cancelled()
                    inputs = dict(processor(images=crop, return_tensors="pt"))
                    if not accepts_valid_indices:
                        inputs.pop("valid_indices", None)
                    inputs = {k: (v.to(device) if hasattr(v, "to") else v) for k, v in inputs.items()}
                    if accepts_tokenizer and "tokenizer" not in inputs:
                        inputs["tokenizer"] = processor
                    with torch.inference_mode():
                        generated = model.generate(**inputs, max_new_tokens=256)
                    if isinstance(generated, list) and (not generated or isinstance(generated[0], str)):
                        text = str(generated[0]).strip() if generated else ""
                    else:
                        text = processor.batch_decode(generated, skip_special_tokens=True)[0].strip()
                    results[orig_idx] = build_result(
                        regions[orig_idx],
                        model_key=self.key,
                        text=text,
                        score=0.96 if text else 0.0,
                    )

        return [
            item if item is not None else OCRTextResult.empty(regions[idx], model_key=self.key)
            for idx, item in enumerate(results)
        ]

    def release(self) -> None:
        self._runtime = LazyRuntime(self._load_runtime)
        release_gpu_memory(force=True)
