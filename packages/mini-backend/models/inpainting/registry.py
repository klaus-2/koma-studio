"""Single source of truth for inpainting models: metadata, download source and runtime hints.

Previously the metadata lived in ``factory.INPAINT_MODELS`` and the download
sources in ``storage._INPAINTING_MODEL_SOURCES`` — the same registry twice,
which drifted independently.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from models.onnx_utils import OutputRange

_SHA_AOT = "ffd39ed8e2a275869d3b49180d030f0d8b8b9c2c20ed0e099ecd207201f0eada"
_SHA_LAMA_MANGA = "de31ffa5ba26916b8ea35319f6c12151ff9654d4261bccf0583a69bb095315f9"
_SHA_OPENCV_LAMA = "7df918ac3921d3daf0aae1d219776cf0dc4e4935f035af81841b40adcf74fdf2"
_SHA_LAMA_FP32 = "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6"
_SHA_LAMA_LARGE = "77f755491ce57992a873bc5d007ef9f58b0ff84b38206784f72d3db219bed4ea"
_SHA_LAMA_INT8 = "502ce98fbd8d030501040d4505daea0616003266f4eb82b1d27fd4fca5b55f4a"
_SHA_MIGAN = "6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b"


@dataclass(frozen=True, slots=True)
class InpaintModelSpec:
    key: str
    name: str
    quality: str
    use_case: str
    repo: str
    target_file: str
    source_candidates: tuple[str, ...]
    sha256: str
    cpu_only: bool = False
    device: str = "cpu_gpu"
    output_range: OutputRange = OutputRange.ZERO_ONE


INPAINT_MODEL_SPECS: Mapping[str, InpaintModelSpec] = {
    spec.key: spec
    for spec in (
        InpaintModelSpec(
            key="aot",
            name="AOT (ONNX)",
            quality="★★★★ manga-specific",
            use_case="Lightweight fast cleaner for clean flat bubbles & B&W manga",
            repo="ogkalu/aot-inpainting",
            target_file="aot.onnx",
            source_candidates=("aot.onnx", "model.onnx"),
            sha256=_SHA_AOT,
            output_range=OutputRange.MINUS_ONE_ONE,
        ),
        InpaintModelSpec(
            key="lama_manga",
            name="LaMa Manga Dynamic (ONNX)",
            quality="★★★★ context-aware",
            use_case="Best overall quality for colored artwork, screentones & complex backgrounds (GPU recommended)",
            repo="ogkalu/lama-manga-onnx-dynamic",
            target_file="lama-manga-dynamic.onnx",
            source_candidates=("lama-manga-dynamic.onnx", "model.onnx", "lama_manga.onnx", "lama.onnx"),
            sha256=_SHA_LAMA_MANGA,
            output_range=OutputRange.ZERO_ONE,
        ),
        InpaintModelSpec(
            key="opencv_lama",
            name="OpenCV LaMa (ONNX)",
            quality="★★★ lightweight",
            use_case="Legacy OpenCV Zoo quantized LaMa export (prefer LaMa FP32 512 on CPU)",
            repo="opencv/inpainting_lama",
            target_file="inpainting_lama_2025jan.onnx",
            source_candidates=("inpainting_lama_2025jan.onnx", "lama.onnx", "model.onnx"),
            sha256=_SHA_OPENCV_LAMA,
            cpu_only=True,
            output_range=OutputRange.ZERO_ONE,
        ),
        InpaintModelSpec(
            key="lama_fp32",
            name="LaMa FP32 512 (ONNX)",
            quality="★★★★ classic-lama",
            use_case="Fastest high-quality LaMa on CPU (fixed 512px crops, accurate colors)",
            repo="Carve/LaMa-ONNX",
            target_file="lama_fp32.onnx",
            source_candidates=("lama_fp32.onnx",),
            sha256=_SHA_LAMA_FP32,
            cpu_only=True,
            output_range=OutputRange.ZERO_255,
        ),
        InpaintModelSpec(
            key="lama_large_onnx",
            name="LaMa Large Dynamic (ONNX)",
            quality="★★★★★ high-res",
            use_case="Dynamic 64-1024px LaMa-Large AnimeManga with joint reflect-pad & panel-bounded crops",
            repo="neavo/LaMa-Large-ONNX-FP32",
            target_file="lama_large.onnx",
            source_candidates=("model.onnx",),
            sha256=_SHA_LAMA_LARGE,
            output_range=OutputRange.ZERO_ONE,
        ),
        InpaintModelSpec(
            key="lama_manga_int8",
            name="LaMa Manga INT8 (ONNX)",
            quality="★★★★ quantized",
            use_case="4x smaller quantized LaMa Manga ONNX (~57 MB) for CPU/DirectML",
            repo="Liiesl/lama-manga-onnx-quant",
            target_file="lama-manga_int8.onnx",
            source_candidates=("lama-manga_int8.onnx",),
            sha256=_SHA_LAMA_INT8,
            output_range=OutputRange.ZERO_ONE,
        ),
        InpaintModelSpec(
            key="migan_onnx",
            name="MI-GAN (ONNX)",
            quality="★★★ ultra-fast",
            use_case="Lightweight Mobile Inpainting GAN (~28 MB, <50ms/crop on CPU)",
            repo="andraniksargsyan/migan",
            target_file="migan_pipeline_v2.onnx",
            source_candidates=("migan_pipeline_v2.onnx",),
            sha256=_SHA_MIGAN,
            output_range=OutputRange.ZERO_255,
        ),
    )
}

AUTO_PREFERENCE: tuple[str, ...] = (
    "lama_manga",
    "lama_large_onnx",
    "lama_fp32",
    "lama_manga_int8",
    "migan_onnx",
    "aot",
    "opencv_lama",
)


class UnknownInpaintModelError(KeyError):
    """Requested model key is not part of the registry."""


def get_spec(model_key: str) -> InpaintModelSpec:
    normalized = model_key.strip().lower()
    try:
        return INPAINT_MODEL_SPECS[normalized]
    except KeyError as exc:
        raise UnknownInpaintModelError(f"Invalid inpainting model: {model_key!r}") from exc
