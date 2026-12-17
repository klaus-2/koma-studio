from __future__ import annotations

from collections.abc import Callable, Mapping
from functools import partial
from importlib.util import find_spec

from core.device import (
    CPU_PROVIDER,
    DeviceInfo,
    FrozenOnnxProviderSpec,
    OnnxProviderSpec,
    build_cpu_device_info,
    freeze_provider_specs,
    get_device_info,
    get_provider_specs,
    register_gpu_cache_releaser,
    resolve_torch_device,
    torch_device_cache_key,
)
from core.engine_idle import register_idle_cache
from core.languages import normalize_language_code
from core.models_store import model_is_installed, resolve_model_dir
from models.engine_cache import LruEngineCache
from models.ocr.base_ocr import BaseOCR
from models.ocr.baberu import (
    BaberuOcrEngine,
    baberu_runtime_ready,
    resolve_baberu_model_dir,
)
from models.ocr.charspot import (
    CharspotOcrEngine,
    charspot_runtime_ready,
    resolve_charspot_model_dir,
)
from models.ocr.easyocr import EasyOCREngine
from models.ocr.easyocr.storage import (
    easyocr_runtime_ready,
    resolve_easyocr_languages_for_source,
)
from models.ocr.glm_ocr_onnx import GlmOcrOnnxEngine
from models.ocr.glm_ocr_onnx.storage import (
    glm_ocr_onnx_runtime_ready,
    resolve_glm_ocr_onnx_model_dir,
)
from models.ocr.hayai import (
    HayaiOcrEngine,
    hayai_runtime_ready,
    resolve_hayai_model_dir,
)
from models.ocr.hunyuan_gguf import (
    HunyuanGgufOcrEngine,
    hunyuan_ocr_gguf_runtime_ready,
    resolve_hunyuan_ocr_gguf_model_dir,
)
from models.ocr.manga_ocr import MangaOCROnnxEngine
from models.ocr.manga_ocr.storage import (
    manga_ocr_runtime_ready,
    resolve_manga_ocr_model_dir,
)
from models.ocr.manga_ocr_mobile import (
    MangaOcrMobileEngine,
    manga_ocr_mobile_runtime_ready,
    resolve_manga_ocr_mobile_model_dir,
)
from models.ocr.meiki import MeikiOcrEngine
from models.ocr.meiki.storage import meiki_runtime_ready, resolve_meiki_model_dir
from models.ocr.paddleocr import (
    PPOCRV5ChineseRecEngine,
    PPOCRV5EnglishRecEngine,
    PPOCRV5LatinRecEngine,
    PPOCRV5RecEngine,
)
from models.ocr.paddleocr.storage import (
    paddleocr_runtime_ready,
    resolve_paddleocr_model_dir,
)
from models.ocr.paddleocr_vl_manga import PaddleOcrVlMangaEngine
from models.ocr.paddleocr_vl_manga.storage import (
    paddleocr_vl_manga_runtime_ready,
    resolve_paddleocr_vl_manga_model_dir,
)
from models.ocr.pororo.storage import pororo_runtime_ready
from models.ocr.pororo_engine import PororoOCREngine
from models.ocr.ppocr_v6 import (
    PPOCR_V6_MANGA_MODEL_ID,
    PPOCR_V6_MEDIUM_MODEL_ID,
    PPOCRV6MangaEngine,
    PPOCRV6MediumEngine,
    ppocr_v6_runtime_ready,
    resolve_ppocr_v6_model_dir,
)
from models.ocr.registry import (
    AUTO_KEY as AUTO_KEY,
    OCR_MODELS as OCR_MODELS,
    _SPEC_MIN_VRAM_GB as _SPEC_MIN_VRAM_GB,
    _default_model_candidates_for_language as _default_model_candidates_for_language,
    _model_supports_language as _model_supports_language,
    register_ocr_cache_clearer,
    register_ocr_engine_resolver,
)
from models.ocr.script_router import (
    OSD_ROUTER_MODEL_ID,
    ROUTER_MODEL_KEYS,
    OsdScriptRouterOcrEngine,
    osd_router_runtime_ready,
)
from models.ocr.transformers_vlm import TransformersVlmOcrEngine
from models.ocr.transformers_vlm.storage import (
    resolve_transformers_vlm_model_dir,
    transformers_vlm_runtime_ready,
)




def _module_importable(name: str) -> bool:
    return find_spec(name) is not None


def _torch_stack_available() -> bool:
    return _module_importable("torch") and _module_importable("transformers")


type _ReadyCheck = Callable[[str], bool]


def _language_agnostic(ready: Callable[[], bool]) -> _ReadyCheck:
    def check(_language: str) -> bool:
        return ready()

    return check


def _with_torch(ready: Callable[[], bool]) -> _ReadyCheck:
    def check(_language: str) -> bool:
        return _torch_stack_available() and ready()

    return check


def _easyocr_ready(language: str) -> bool:
    return _module_importable("easyocr") and easyocr_runtime_ready(
        resolve_easyocr_languages_for_source(language)
    )


def _pororo_ready(_language: str) -> bool:
    return _module_importable("torch") and _module_importable("torchvision") and pororo_runtime_ready()


_RUNTIME_READY: Mapping[str, _ReadyCheck] = {
    "manga_ocr": _language_agnostic(manga_ocr_runtime_ready),
    "meiki_ocr": _language_agnostic(meiki_runtime_ready),
    "paddleocr": _language_agnostic(lambda: paddleocr_runtime_ready("paddleocr")),
    "paddleocr_latin_v5": _language_agnostic(lambda: paddleocr_runtime_ready("paddleocr_latin_v5")),
    "paddleocr_ch_v5": _language_agnostic(lambda: paddleocr_runtime_ready("paddleocr_ch_v5")),
    "paddleocr_en_v5": _language_agnostic(lambda: paddleocr_runtime_ready("paddleocr_en_v5")),
    "easyocr": _easyocr_ready,
    "pororo": _pororo_ready,
    "paddleocr_vl_manga": _with_torch(paddleocr_vl_manga_runtime_ready),
    "glm_ocr_onnx": _with_torch(glm_ocr_onnx_runtime_ready),
    "got_ocr2": _with_torch(lambda: transformers_vlm_runtime_ready("got_ocr2")),
    "qwen2_5_vl_3b": _with_torch(lambda: transformers_vlm_runtime_ready("qwen2_5_vl_3b")),
    "mangalmm": _with_torch(lambda: transformers_vlm_runtime_ready("mangalmm")),
    "rolmocr": _with_torch(lambda: transformers_vlm_runtime_ready("rolmocr")),
    "paddleocr_vl_1_5": _with_torch(lambda: transformers_vlm_runtime_ready("paddleocr_vl_1_5")),
    "paddleocr_vl_1_6": _with_torch(lambda: transformers_vlm_runtime_ready("paddleocr_vl_1_6")),
    "qwen3_vl_4b": _with_torch(lambda: transformers_vlm_runtime_ready("qwen3_vl_4b")),
    "hayai_ocr_v2_7": _with_torch(hayai_runtime_ready),
    "baberu_ocr_v1_2": _language_agnostic(baberu_runtime_ready),
    "ppocr_v6_manga": _language_agnostic(lambda: ppocr_v6_runtime_ready(PPOCR_V6_MANGA_MODEL_ID)),
    "ppocr_v6_medium": _language_agnostic(lambda: ppocr_v6_runtime_ready(PPOCR_V6_MEDIUM_MODEL_ID)),
    "hunyuan_ocr_1_5_gguf": _language_agnostic(hunyuan_ocr_gguf_runtime_ready),
    "manga_ocr_mobile": _language_agnostic(manga_ocr_mobile_runtime_ready),
    "manga_ocr_charspot": _language_agnostic(charspot_runtime_ready),
    "osd_script_router": _language_agnostic(osd_router_runtime_ready),
}



def _model_is_implemented(model_key: str, meta: Mapping[str, Any]) -> bool:
    if model_key == AUTO_KEY:
        return True
    if not bool(meta.get("implemented", False)):
        return False
    if not model_is_installed(model_key):
        return False
    check = _RUNTIME_READY.get(model_key)
    if check is None:
        return True
    return check(str(meta.get("_runtime_language") or "en"))



def is_ocr_model_ready(model_key: str, language: str = "en") -> bool:
    """Return True when a non-router local OCR model is installed and runnable."""
    if not model_key or model_key == AUTO_KEY or model_key in ROUTER_MODEL_KEYS:
        return False
    meta = OCR_MODELS.get(model_key)
    if meta is None:
        return False
    return _model_is_implemented(model_key, {**meta, "_runtime_language": language})


def _resolve_engine_for_router(
    language: str, has_gpu: bool, model_key: str | None, *, device_info: DeviceInfo | None = None
) -> tuple[str, BaseOCR]:
    if model_key is None or model_key in ROUTER_MODEL_KEYS:
        selected = _resolve_auto_model(language, has_gpu)
    else:
        meta = OCR_MODELS.get(model_key)
        implemented = meta is not None and _model_is_implemented(
            model_key, {**meta, "_runtime_language": language}
        )
        selected = model_key if implemented else None
    return selected or "", get_ocr_engine(
        language, has_gpu=has_gpu, model_key=selected or model_key, device_info=device_info
    )


type _OcrCacheKey = tuple[str, tuple[FrozenOnnxProviderSpec, ...], str, str]

_OCR_CACHE: LruEngineCache[_OcrCacheKey, BaseOCR] = LruEngineCache(6, exempt_mru=False)

_TORCH_OCR_MODELS: frozenset[str] = frozenset(
    {
        "paddleocr_vl_manga",
        "glm_ocr_onnx",
        "paddleocr_vl_1_5",
        "paddleocr_vl_1_6",
        "got_ocr2",
        "qwen2_5_vl_3b",
        "qwen3_vl_4b",
        "mangalmm",
        "rolmocr",
        "hayai_ocr_v2_7",
        "easyocr",
        "pororo",
    }
)





def _resolve_auto_model(language: str, has_gpu: bool) -> str | None:
    for candidate in _default_model_candidates_for_language(language):
        meta = OCR_MODELS.get(candidate)
        if meta is None:
            continue
        if _model_is_implemented(candidate, {**meta, "_runtime_language": language}):
            return candidate
    return None


def _effective_device_for_model(model_key: str, device_info: DeviceInfo) -> DeviceInfo:
    meta = OCR_MODELS.get(model_key)
    if meta is not None and meta.get("device") == "cpu" and device_info.has_gpu:
        return build_cpu_device_info(device_info, fallback_reason="model_cpu_only")
    return device_info


def _effective_torch_target(model_key: str, device_info: DeviceInfo) -> str:
    if model_key in _TORCH_OCR_MODELS:
        return resolve_torch_device(device_info)
    if model_key == "hunyuan_ocr_1_5_gguf":
        return "gguf_gpu" if device_info.has_gpu else "cpu"
    if model_key == OSD_ROUTER_MODEL_ID:
        return resolve_torch_device(device_info)
    return "cpu"


def _cache_key(model_key: str, device_info: DeviceInfo, language: str) -> _OcrCacheKey:
    effective_device = _effective_device_for_model(model_key, device_info)
    frozen_providers = freeze_provider_specs(_plain_providers(effective_device))
    target = _effective_torch_target(model_key, effective_device)
    torch_target = torch_device_cache_key(effective_device, target)
    if model_key in {"easyocr", "pororo"}:
        language_key = normalize_language_code(language, default="en", allow_auto=False)
    else:
        language_key = "multi"
    return (model_key, frozen_providers, torch_target, language_key)


def _plain_providers(device: DeviceInfo) -> list[OnnxProviderSpec]:
    return list(get_provider_specs(device))


def _build_ocr_engine(model_key: str, device_info: DeviceInfo, language: str) -> BaseOCR:
    device_info = _effective_device_for_model(model_key, device_info)
    providers = _plain_providers(device_info)
    torch_use_gpu = _effective_torch_target(model_key, device_info) != "cpu"

    if model_key == "manga_ocr":
        model_dir = resolve_manga_ocr_model_dir()
        return MangaOCROnnxEngine(providers=providers, model_dir=model_dir)
    if model_key == "meiki_ocr":
        model_dir = resolve_meiki_model_dir()
        return MeikiOcrEngine(providers=providers, model_dir=model_dir)
    if model_key == "paddleocr_vl_manga":
        model_dir = resolve_paddleocr_vl_manga_model_dir()
        return PaddleOcrVlMangaEngine(
            model_dir=model_dir,
            use_gpu=torch_use_gpu,
            device_info=device_info,
        )
    if model_key == "glm_ocr_onnx":
        model_dir = resolve_glm_ocr_onnx_model_dir()
        return GlmOcrOnnxEngine(
            model_dir=model_dir,
            use_gpu=torch_use_gpu,
            device_info=device_info,
        )
    if model_key in {"paddleocr_vl_1_5", "paddleocr_vl_1_6"}:
        model_dir = resolve_transformers_vlm_model_dir(model_key)
        return TransformersVlmOcrEngine(
            key=model_key,
            name=str(OCR_MODELS[model_key]["name"]),
            model_dir=model_dir or "",
            max_new_tokens=128,
            use_gpu=torch_use_gpu,
            device_info=device_info,
        )
    if model_key in {"got_ocr2", "qwen2_5_vl_3b", "qwen3_vl_4b", "mangalmm", "rolmocr"}:
        model_dir = resolve_transformers_vlm_model_dir(model_key)
        return TransformersVlmOcrEngine(
            key=model_key,
            name=str(OCR_MODELS[model_key]["name"]),
            model_dir=model_dir or "",
            max_new_tokens=384 if model_key == "got_ocr2" else 256,
            use_gpu=torch_use_gpu,
            device_info=device_info,
        )
    if model_key == "hayai_ocr_v2_7":
        return HayaiOcrEngine(
            model_dir=resolve_hayai_model_dir(),
            use_gpu=torch_use_gpu,
            device_info=device_info,
            on_invalidate=clear_ocr_cache,
        )
    if model_key == "baberu_ocr_v1_2":
        return BaberuOcrEngine(providers=providers, model_dir=resolve_baberu_model_dir())
    if model_key == "ppocr_v6_manga":
        return PPOCRV6MangaEngine(providers=providers, model_dir=resolve_ppocr_v6_model_dir(PPOCR_V6_MANGA_MODEL_ID))
    if model_key == "ppocr_v6_medium":
        return PPOCRV6MediumEngine(providers=providers, model_dir=resolve_ppocr_v6_model_dir(PPOCR_V6_MEDIUM_MODEL_ID))
    if model_key == "hunyuan_ocr_1_5_gguf":
        return HunyuanGgufOcrEngine(
            model_dir=resolve_hunyuan_ocr_gguf_model_dir(),
            use_gpu=device_info.has_gpu,
            on_invalidate=clear_ocr_cache,
        )
    if model_key == "manga_ocr_mobile":
        return MangaOcrMobileEngine(providers=providers, model_dir=resolve_manga_ocr_mobile_model_dir())
    if model_key == "manga_ocr_charspot":
        return CharspotOcrEngine(providers=providers, model_dir=resolve_charspot_model_dir())
    if model_key == OSD_ROUTER_MODEL_ID:
        return OsdScriptRouterOcrEngine(
            model_dir=resolve_model_dir(OSD_ROUTER_MODEL_ID),
            use_gpu=device_info.has_gpu,
            resolve_engine=partial(_resolve_engine_for_router, device_info=device_info),
        )
    if model_key == "pororo":
        return PororoOCREngine(
            language="ko",
            use_gpu=torch_use_gpu,
            device_info=device_info,
        )
    if model_key == "paddleocr_en_v5":
        model_dir = resolve_paddleocr_model_dir("paddleocr_en_v5")
        return PPOCRV5EnglishRecEngine(providers=providers, model_dir=model_dir)
    if model_key == "paddleocr_latin_v5":
        model_dir = resolve_paddleocr_model_dir("paddleocr_latin_v5")
        return PPOCRV5LatinRecEngine(providers=providers, model_dir=model_dir)
    if model_key == "paddleocr_ch_v5":
        model_dir = resolve_paddleocr_model_dir("paddleocr_ch_v5")
        return PPOCRV5ChineseRecEngine(providers=providers, model_dir=model_dir)
    if model_key == "easyocr":
        languages = resolve_easyocr_languages_for_source(language)
        return EasyOCREngine(
            languages=languages,
            use_gpu=torch_use_gpu,
            device_info=device_info,
        )
    model_dir = resolve_paddleocr_model_dir("paddleocr")
    return PPOCRV5RecEngine(providers=providers, model_dir=model_dir)


def get_ocr_engine(
    language: str,
    has_gpu: bool,
    model_key: str | None = None,
    device_info: DeviceInfo | None = None,
) -> BaseOCR:
    if device_info is None:
        device_info = get_device_info() if has_gpu else DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider=CPU_PROVIDER,
            available_onnx_providers=(CPU_PROVIDER,),
            vram_gb=None,
            torch_gpu_available=False,
            onnx_gpu_available=False,
            fallback_reason="gpu_disabled_for_ocr_stage",
        )
    if not has_gpu and device_info.has_gpu:
        device_info = build_cpu_device_info(
            device_info, fallback_reason="gpu_disabled_for_ocr_stage"
        )
    effective_gpu = device_info.has_gpu

    requested_key = (model_key or "").strip().lower()
    if requested_key in {"", "auto", "default"}:
        resolved_key = _resolve_auto_model(language=language, has_gpu=effective_gpu)
        if not resolved_key:
            raise RuntimeError(
                "No installed OCR model is available for this language. "
                "Install at least one OCR model in the Model Manager.",
            )
        selected_key = resolved_key
    else:
        selected_key = requested_key
        meta = OCR_MODELS.get(selected_key)
        if meta is None or selected_key == AUTO_KEY:
            raise RuntimeError(f"Invalid OCR model: {selected_key}")
        if not _model_is_implemented(selected_key, {**meta, "_runtime_language": language}):
            raise RuntimeError(
                f"OCR model '{selected_key}' is not installed. "
                "Install it in the Model Manager before using it.",
            )

    key = _cache_key(selected_key, device_info, language)
    return _OCR_CACHE.get_or_build(
        key,
        lambda: _build_ocr_engine(selected_key, device_info=device_info, language=language),
    )


def list_ocr_models(has_gpu: bool, language: str | None = None) -> list[dict[str, Any]]:
    options: list[dict[str, Any]] = []
    for key, meta in OCR_MODELS.items():
        model_languages = [str(item) for item in meta["languages"]]
        if not _model_supports_language(model_languages, language):
            continue
        if key == AUTO_KEY:
            probe_language = language or "en"
            auto_resolved_model = _resolve_auto_model(
                language=probe_language,
                has_gpu=has_gpu,
            )
            implemented = True
            available = auto_resolved_model is not None
        else:
            implemented = _model_is_implemented(key, {**meta, "_runtime_language": language or "en"})
            available = implemented
        options.append(
            {
                "key": key,
                "name": meta["name"],
                "device": meta["device"],
                "use_case": meta["use_case"],
                "languages": model_languages,
                "available": available,
                "implemented": implemented,
                "min_vram_gb": _SPEC_MIN_VRAM_GB.get(key),
            }
        )
    return options


@register_gpu_cache_releaser
def clear_ocr_cache() -> None:
    _OCR_CACHE.clear()


register_ocr_cache_clearer(clear_ocr_cache)
register_ocr_engine_resolver(_resolve_engine_for_router)
register_idle_cache("ocr", _OCR_CACHE)


def get_ocr_cache_size() -> int:
    return len(_OCR_CACHE)
