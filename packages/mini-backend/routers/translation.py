"""Translation endpoints — HTTP seam over the cached translation stage."""

from __future__ import annotations

import json
import logging
from typing import Annotated, Final

from fastapi import APIRouter, Form, HTTPException, Request
from pydantic import BaseModel, TypeAdapter, ValidationError

from core.cancellation import run_cancellable_request
from core.config import clamp_llm_request_settings
from core.languages import normalize_language_code
from core.logging_setup import get_log_file_path
from core.translation_provider_config import (
    TranslationProviderConfig,
    load_provider_config,
    save_provider_config,
)
from models.errors import (
    MODEL_NOT_CONFIGURED_WIRE_CODE,
    UNKNOWN_MODEL_WIRE_CODE,
    InvalidModelSelectionError,
    MissingDependencyError,
    ModelConfigurationError,
    ModelError,
    ModelNotInstalledError,
)
from models.translation import errors as translation_errors
from models.translation.factory import (
    TRANSLATION_MODELS,
    clear_translator_cache,
    list_translation_models,
)
from pipelines.translation_stage import (
    CachedTranslationRequest,
    run_cached_translation,
    seed_from_request,
    to_region_result,
)
from pipelines.cache_manager import get_pipeline_cache
from schemas.translation import (
    TranslationRegionRequest,
    TranslationResponse,
)

router = APIRouter(tags=["translation"])
logger = logging.getLogger(__name__)

CACHE_MANAGER = get_pipeline_cache()

_REGIONS_ADAPTER: TypeAdapter[list[TranslationRegionRequest]] = TypeAdapter(
    list[TranslationRegionRequest]
)
_CLIENT_FIXABLE_MODEL_ERRORS = (
    ModelNotInstalledError,
    InvalidModelSelectionError,
    ModelConfigurationError,
    MissingDependencyError,
)
REFUSAL_STAGE: Final = "translate"


def _refusal_detail(
    exc: translation_errors.InvalidModelSelectionError,
) -> dict[str, object]:
    """Additive structured body for an explicit selection that cannot serve.

    Same shape as the segmentation/detection refusal ({error, code, stage,
    model_key, available_keys}); ``str(exc)`` keeps naming what is missing.
    """
    available = [
        option["key"] for option in list_translation_models() if option["available"]
    ]
    return {
        "error": str(exc),
        "code": (
            UNKNOWN_MODEL_WIRE_CODE
            if exc.model_key not in TRANSLATION_MODELS
            else MODEL_NOT_CONFIGURED_WIRE_CODE
        ),
        "stage": REFUSAL_STAGE,
        "model_key": exc.model_key,
        "available_keys": available,
        "log_path": get_log_file_path(),
    }


def _parse_regions(raw: str | None) -> list[TranslationRegionRequest]:
    if not raw:
        return []
    try:
        return _REGIONS_ADAPTER.validate_json(raw)
    except ValidationError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid regions field: {exc}") from exc


def _parse_json_object(raw: str | None, *, field: str) -> dict[str, object] | None:
    if not raw:
        return None
    try:
        payload: object = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid {field} field (JSON)") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail=f"The {field} field must be a JSON object")
    return {str(key): value for key, value in payload.items()}  # pyright: ignore[reportUnknownVariableType]


@router.get("/translate/models")
async def translation_models() -> dict[str, object]:
    return {"models": list_translation_models()}


class TranslationProviderConfigPayload(BaseModel):
    libretranslate_url: str | None = None
    libretranslate_api_key: str | None = None
    deepl_api_key: str | None = None


def _provider_config_payload(config: TranslationProviderConfig) -> dict[str, object]:
    return {
        "libretranslate_url": config.libretranslate_url,
        "has_libretranslate_api_key": bool(config.libretranslate_api_key),
        "has_deepl_api_key": bool(config.deepl_api_key),
    }


@router.get("/translate/provider-config")
async def get_translation_provider_config() -> dict[str, object]:
    return {"providerConfig": _provider_config_payload(load_provider_config())}


@router.put("/translate/provider-config")
async def put_translation_provider_config(
    payload: TranslationProviderConfigPayload,
) -> dict[str, object]:
    existing = load_provider_config()
    next_lt_key = (
        existing.libretranslate_api_key
        if payload.libretranslate_api_key is None
        else (payload.libretranslate_api_key.strip() or None)
    )
    next_deepl_key = (
        existing.deepl_api_key
        if payload.deepl_api_key is None
        else (payload.deepl_api_key.strip() or None)
    )
    save_provider_config(
        TranslationProviderConfig(
            libretranslate_url=payload.libretranslate_url or None,
            libretranslate_api_key=next_lt_key,
            deepl_api_key=next_deepl_key,
        )
    )
    clear_translator_cache()
    return {"providerConfig": _provider_config_payload(load_provider_config())}


@router.post("/translate", response_model=TranslationResponse)
async def translate_text(
    request: Request,
    model_key: Annotated[str | None, Form()] = None,
    source_language: Annotated[str, Form()] = "auto",
    target_language: Annotated[str, Form()] = "en",
    regions: Annotated[str | None, Form()] = None,
    translation_mode: Annotated[str, Form()] = "default",
    extra_context: Annotated[str | None, Form()] = None,
    llm_settings: Annotated[str | None, Form()] = None,
    custom_llm: Annotated[str | None, Form()] = None,
    bypass_cache: Annotated[bool, Form()] = False,
) -> TranslationResponse:
    src_lang = normalize_language_code(source_language, default="auto", allow_auto=True)
    tgt_lang = normalize_language_code(target_language, default="en", allow_auto=False)

    seeds = tuple(seed_from_request(region) for region in _parse_regions(regions))
    if not seeds:
        raise HTTPException(status_code=400, detail="No region was provided for translation")

    settings_payload = _parse_json_object(llm_settings, field="llm_settings") or {}
    if extra_context and "extra_context" not in settings_payload:
        settings_payload["extra_context"] = extra_context
    settings = clamp_llm_request_settings(settings_payload)
    parsed_custom_llm = _parse_json_object(custom_llm, field="custom_llm")

    def _on_cancel() -> None:
        from models.translation.llama_server import shutdown_llama_server

        shutdown_llama_server()

    try:
        result = await run_cancellable_request(
            request,
            stage=REFUSAL_STAGE,
            model_key=model_key,
            on_cancel=_on_cancel,
            operation=lambda: run_cached_translation(
                CachedTranslationRequest(
                    model_key=model_key,
                    source_language=src_lang,
                    target_language=tgt_lang,
                    seeds=seeds,
                    translation_mode=translation_mode,
                    settings=settings,
                    custom_llm=parsed_custom_llm,
                    bypass_cache=bypass_cache,
                ),
                cache=CACHE_MANAGER,
            ),
        )
    except HTTPException:
        raise
    except _CLIENT_FIXABLE_MODEL_ERRORS as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ModelError as exc:
        logger.exception("translation failed", extra={"model_key": model_key})
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    except translation_errors.InvalidModelSelectionError as exc:
        raise HTTPException(status_code=400, detail=_refusal_detail(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 — HTTP boundary
        logger.exception("translation failed unexpectedly", extra={"model_key": model_key})
        raise HTTPException(status_code=500, detail="Translation failed") from exc

    return TranslationResponse(
        source_language=result.source_language,
        target_language=result.target_language,
        model_used=result.model_used,
        regions=[to_region_result(record) for record in result.records],
    )
