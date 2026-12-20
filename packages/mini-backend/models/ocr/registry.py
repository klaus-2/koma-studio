"""OCR model catalog: metadata and language routing.

Kept free of engine imports so engines can consult the catalog without
creating an import cycle through ``models.ocr.factory``.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from typing import Any

from core.languages import normalize_language_code
from models.ocr.transformers_vlm.storage import VLM_MIN_VRAM_BYTES


def _vram_gb(model_key: str) -> float:
    """Spec `min_vram_gb` from the storage map (GB); single source of truth."""
    return VLM_MIN_VRAM_BYTES[model_key] / 1024**3


AUTO_KEY = "auto"
HIBI_GLOBAL_KEY = "hibi_global"
_MULTI = "multi"
_LATIN_LANGUAGE_CODES: tuple[str, ...] = (
    "fr", "de", "nl", "es", "it", "pt", "pt-br", "tr", "pl", "vi", "id", "hu", "fi",
)
_EASYOCR_LANGUAGE_CODES: tuple[str, ...] = (
    "en", "ko", "ja", "zh", "zh-cn", "zh-tw", "ru", "fr", "de", "nl", "es", "it",
    "tr", "pl", "pt", "pt-br", "th", "vi", "id", "hu", "ar",
)


@dataclass(frozen=True, slots=True)
class _OcrModelSpec:
    key: str
    name: str
    languages: tuple[str, ...]
    device: str
    quality: str
    use_case: str
    implemented: bool = True
    min_vram_gb: float | None = None


_SPECS: tuple[_OcrModelSpec, ...] = (
    _OcrModelSpec(
        AUTO_KEY, "Auto (Default)", (_MULTI,), "cpu_gpu", "Adaptive per language",
        "Picks the OCR engine by language (ja->hayai_ocr_v2_7, ko->pororo, en->baberu_ocr_v1_2, "
        "zh->ppocr_v6_medium, ru->paddleocr, latin->paddleocr_latin_v5).",
    ),
    _OcrModelSpec("manga_ocr", "Manga OCR (ONNX)", ("ja",), "cpu_gpu", "Alta para japones",
                  "Japanese OCR (same base used by Baka)"),
    _OcrModelSpec("meiki_ocr", "Meiki OCR", ("ja",), "cpu_gpu", "Alta para japones renderizado",
                  "OCR japones especializado com modelos horizontal/vertical em ONNX."),
    _OcrModelSpec("paddleocr", "PaddleOCR v5 East Slavic (ONNX)", ("ru",), "cpu_gpu",
                  "Alta para russo/eslavo", "OCR russo com rec model East Slavic (eslav_PP-OCRv5)."),
    _OcrModelSpec("paddleocr_latin_v5", "PaddleOCR v5 Latin (ONNX)", _LATIN_LANGUAGE_CODES, "cpu_gpu",
                  "High for Latin-script languages",
                  "OCR for Latin-script languages (including Dutch) via latin_PP-OCRv5."),
    _OcrModelSpec("paddleocr_ch_v5", "PaddleOCR v5 Chinese (ONNX)", ("zh", "zh-cn", "zh-tw"), "cpu_gpu",
                  "High for Chinese", "Chinese OCR with ch_PP-OCRv5_rec_mobile_infer."),
    _OcrModelSpec("paddleocr_en_v5", "PaddleOCR v5 English (ONNX)", ("en",), "cpu_gpu",
                  "High for English", "English OCR with en_PP-OCRv5_mobile_rec (updated model)"),
    _OcrModelSpec("easyocr", "EasyOCR", _EASYOCR_LANGUAGE_CODES, "cpu_gpu",
                  "Fallback", "Local multi-language OCR"),
    _OcrModelSpec("pororo", "Pororo OCR", ("ko",), "cpu_gpu", "Alta para coreano",
                  "OCR coreano (estilo Example/comic-translate)"),
    _OcrModelSpec("paddleocr_vl_manga", "PaddleOCR-VL Manga", ("ja",), "gpu", "VLM manga",
                  "OCR local VLM focado em manga japonesa.", min_vram_gb=_vram_gb("paddleocr_vl_manga")),
    _OcrModelSpec("got_ocr2", "GOT-OCR2", (_MULTI,), "gpu", "VLM OCR geral",
                  "OCR local multimodal via GOT-OCR 2.0.", min_vram_gb=_vram_gb("got_ocr2")),
    _OcrModelSpec("qwen2_5_vl_3b", "Qwen2.5-VL 3B", (_MULTI,), "gpu_8gb+", "VLM OCR geral",
                  "OCR local via Qwen2.5-VL-3B-Instruct.", min_vram_gb=_vram_gb("qwen2_5_vl_3b")),
    _OcrModelSpec("mangalmm", "MangaLMM", ("ja",), "gpu_8gb+", "VLM manga",
                  "OCR/entendimento multimodal especializado em manga.", min_vram_gb=_vram_gb("mangalmm")),
    _OcrModelSpec("rolmocr", "RolmOCR", (_MULTI,), "gpu_8gb+", "VLM documento/OCR",
                  "OCR local robusto com base Qwen2.5-VL.", min_vram_gb=_vram_gb("rolmocr")),
    _OcrModelSpec("glm_ocr_onnx", "GLM-OCR", ("zh", "en", "fr", "es", "ru", "de", "ja", "ko"), "gpu_8gb+",
                  "VLM OCR geral", "OCR local GLM com foco em layout complexo.", min_vram_gb=_vram_gb("glm_ocr_onnx")),
    _OcrModelSpec("paddleocr_vl_1_5", "PaddleOCR-VL 1.5", (_MULTI,), "gpu", "VLM OCR multilingue",
                  "OCR VLM multilingue de alta qualidade (PaddleOCR-VL 1.5).", min_vram_gb=_vram_gb("paddleocr_vl_1_5")),
    _OcrModelSpec("paddleocr_vl_1_6", "PaddleOCR-VL 1.6", (_MULTI,), "gpu", "VLM OCR multilingue",
                  "Updated multilingual VLM OCR (PaddleOCR-VL 1.6).", min_vram_gb=_vram_gb("paddleocr_vl_1_6")),
    _OcrModelSpec("qwen3_vl_4b", "Qwen3-VL 4B", (_MULTI,), "gpu_8gb+", "VLM OCR geral",
                  "Multimodal Qwen3-VL 4B OCR.", min_vram_gb=_vram_gb("qwen3_vl_4b")),
    _OcrModelSpec("hayai_ocr_v2_7", "Hayai OCR v2.7 Supernova", ("ja",), "gpu", "SOTA Manga OCR",
                  "SOTA Japanese manga OCR (95.7% EM) via PyTorch.", min_vram_gb=6.0),
    _OcrModelSpec("baberu_ocr_v1_2", "Baberu OCR v1.2 (ONNX)", ("ja", "zh", "en"), "cpu_gpu", "SOTA ONNX OCR",
                  "Pure ONNX KV-cache manga OCR for JA/ZH/EN."),
    _OcrModelSpec("ppocr_v6_manga", "PP-OCRv6 Manga (ONNX)", ("ja",), "cpu_gpu", "Fast webtoon/manga OCR",
                  "Lightweight PP-OCRv6 ONNX model tuned for manga & webtoons."),
    _OcrModelSpec("ppocr_v6_medium", "PP-OCRv6 Medium (ONNX)", ("zh", "zh-cn", "zh-tw", "en"), "cpu_gpu", "High for Chinese/Banners",
                  "PP-OCRv6 medium recognizer for dense Chinese and large free-text."),
    _OcrModelSpec("hunyuan_ocr_1_5_gguf", "HunyuanOCR 1.5 (GGUF)", (_MULTI,), "cpu_gpu", "Compact GGUF VLM OCR",
                  "Lightweight multimodal OCR via in-process GGUF (libllama + mtmd)."),
    _OcrModelSpec("manga_ocr_mobile", "Manga OCR Mobile (ONNX)", ("ja",), "cpu_gpu", "Fast mobile JA OCR",
                  "Split KV-cache ONNX Japanese manga OCR (~62 MB)."),
    _OcrModelSpec("manga_ocr_charspot", "Manga OCR CharSpot (ONNX, NC)", ("ja",), "cpu_gpu", "Non-AR JA OCR (NC)",
                  "Opt-in CC-BY-NC-SA single-pass heatmap Japanese OCR."),
    _OcrModelSpec("osd_script_router", "OSD Script Router (ONNX)", (_MULTI,), "cpu_gpu", "Auto-route per region",
                  "Detects each region's script via OSD LSTM and routes to the best installed OCR engine."),
    _OcrModelSpec(HIBI_GLOBAL_KEY, "Hibi Global OCR (Auto-Router)", (_MULTI,), "cpu_gpu", "Auto-route per region",
                  "Local composite OCR that routes each region by script and language across ready local engines."),
)


class _OcrModelsMapping(Mapping[str, dict[str, Any]]):
    """Read-only dict-shaped view of the spec table.

    ``OCR_MODELS`` historically was ``dict[str, dict[str, Any]]``; tests and
    the routers read ``meta["name"]``-style keys. The spec dataclass keeps
    typos out of new code while the view preserves every existing reader.
    """

    def __iter__(self) -> Iterator[str]:
        return iter(spec.key for spec in _SPECS)

    def __len__(self) -> int:
        return len(_SPECS)

    def __getitem__(self, key: str) -> dict[str, Any]:
        for spec in _SPECS:
            if spec.key == key:
                return {
                    "name": spec.name,
                    "languages": list(spec.languages),
                    "device": spec.device,
                    "quality": spec.quality,
                    "use_case": spec.use_case,
                    "implemented": spec.implemented,
                }
        raise KeyError(key)


OCR_MODELS: Mapping[str, dict[str, Any]] = _OcrModelsMapping()

_SPEC_MIN_VRAM_GB: Mapping[str, float | None] = {
    spec.key: spec.min_vram_gb for spec in _SPECS
}


def _model_supports_language(
    model_languages: list[str] | tuple[str, ...], language: str | None
) -> bool:
    if not language:
        return True
    normalized = normalize_language_code(language, default="en", allow_auto=True).lower()
    if normalized in {"", "auto"}:
        return True

    supported = {item.lower() for item in model_languages}
    if "multi" in supported:
        return True
    if normalized in supported:
        return True
    if normalized == "zh" and ("zh-cn" in supported or "zh-tw" in supported):
        return True
    if normalized in {"zh-cn", "zh-tw"} and "zh" in supported:
        return True
    if normalized == "pt-br" and "pt" in supported:
        return True
    return False



def _default_model_candidates_for_language(language: str) -> list[str]:
    normalized = normalize_language_code(language, default="en", allow_auto=False)
    if normalized == "ja":
        candidates = [
            "hayai_ocr_v2_7", "baberu_ocr_v1_2", "manga_ocr", "ppocr_v6_manga",
            "manga_ocr_mobile", "meiki_ocr",
        ]
    elif normalized == "ko":
        candidates = ["pororo"]
    elif normalized == "en":
        candidates = ["baberu_ocr_v1_2", "paddleocr_en_v5"]
    elif normalized in {"zh", "zh-cn", "zh-tw"}:
        candidates = ["ppocr_v6_medium", "paddleocr_ch_v5"]
    elif normalized == "ru":
        candidates = ["paddleocr"]
    elif normalized in _LATIN_LANGUAGE_CODES:
        candidates = ["paddleocr_latin_v5"]
    else:
        candidates = []
    if normalized in _EASYOCR_LANGUAGE_CODES:
        candidates.append("easyocr")
    return candidates


type _OcrCacheClearer = Callable[[], None]
type _OcrEngineResolver = Callable[[str, bool, str | None], tuple[str, Any]]
type _OcrReadinessChecker = Callable[[str, str], bool]

_OCR_CACHE_CLEARER: _OcrCacheClearer | None = None
_OCR_ENGINE_RESOLVER: _OcrEngineResolver | None = None
_OCR_READINESS_CHECKER: _OcrReadinessChecker | None = None


def register_ocr_cache_clearer(clearer: _OcrCacheClearer) -> None:
    global _OCR_CACHE_CLEARER
    _OCR_CACHE_CLEARER = clearer


def get_ocr_cache_clearer() -> _OcrCacheClearer | None:
    return _OCR_CACHE_CLEARER


def register_ocr_engine_resolver(resolver: _OcrEngineResolver) -> None:
    global _OCR_ENGINE_RESOLVER
    _OCR_ENGINE_RESOLVER = resolver


def get_ocr_engine_resolver() -> _OcrEngineResolver | None:
    return _OCR_ENGINE_RESOLVER


def register_ocr_readiness_checker(checker: _OcrReadinessChecker) -> None:
    global _OCR_READINESS_CHECKER
    _OCR_READINESS_CHECKER = checker


def get_ocr_readiness_checker() -> _OcrReadinessChecker | None:
    return _OCR_READINESS_CHECKER
