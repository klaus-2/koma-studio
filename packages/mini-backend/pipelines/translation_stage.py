from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
import logging
import re
import sqlite3
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from typing import Callable

from core.config import GlossaryTerm, LLMRequestSettings, normalize_stage_model_key
from core.languages import normalize_language_code
from models.translation.base_translator import (
    BaseTranslator,
    TranslationInputRegion,
    TranslationTextResult,
)
from models.translation.errors import (
    BlankRunTranslationError,
    EmptyTranslationError,
)
from models.translation.factory import (
    DEFAULT_TRANSLATION_MODEL,
    TRANSLATION_MODELS,
    _model_language_support,
    get_translation_engine,
    is_local_translation_engine_key,
)
from models.translation.fallback import (
    QuotaBlocklist,
    translate_with_fallback,
    validate_translation_chain_keys,
)
from models.translation.local_base import LocalTranslatorBase
from models.translation.index_translate import INDEX_KEY, index_page_context
from models.translation.providers import (
    build_current_image_translation_context,
    build_request_scoped_custom_translation_engine,
    compose_translation_extra_context,
    request_scoped_custom_identity,
)
from pipelines.batch.records import (
    OCRRecord,
    TranslationRecord,
    TranslationSeed,
    normalize_stage_source,
)
from pipelines.cache_manager import CacheManager, get_pipeline_cache
from pipelines.translation_masking import (
    MaskedSegment,
    plan_masked_segment,
    reassemble_masked,
)
from pipelines.translation_qa import (
    glossary_missing,
    is_qa_diagnostic_note,
    run_translation_qa,
)
from pipelines.translation_store import (
    CacheRow,
    TMEntry,
    TMWrite,
    TranslationStore,
    TranslationStoreError,
    get_translation_store,
    glossary_hash,
    normalize_source_text,
    persistent_cache_key,
    tm_key,
)
from schemas.translation import (
    TranslationRegionRequest,
    TranslationRegionResult,
)

logger = logging.getLogger(__name__)

_TRANSLATION_QUOTA = QuotaBlocklist()

_store_degradation_warned = False


@dataclass(frozen=True, slots=True)
class CachedTranslationRequest:
    model_key: str | None
    source_language: str
    target_language: str
    seeds: tuple[TranslationSeed, ...]
    translation_mode: str
    settings: LLMRequestSettings
    custom_llm: dict[str, object] | None
    neighbor_context: str = ""
    bypass_cache: bool = False
    # Optional per-region detected source languages (used ONLY when source_language == "auto").
    region_source_languages: Mapping[str, str] = dataclasses.field(default_factory=dict)
    prefer_cpu: bool = False


def model_supports_translation_pair(
    model_key: str, source_language: str, target_language: str
) -> bool:
    """Return True when ``model_key`` supports translating ``source -> target``."""
    src = normalize_language_code(source_language, default="", allow_auto=False)
    tgt = normalize_language_code(target_language, default="", allow_auto=False)
    if not src or not tgt or src == tgt:
        return False
    canonical = normalize_stage_model_key("translation", model_key)
    if _is_request_scoped(canonical):
        return True
    meta = TRANSLATION_MODELS.get(canonical)
    if meta is None:
        return True
    src_langs, tgt_langs = _model_language_support(canonical, meta)
    src_supported = "*" in src_langs or src in src_langs
    tgt_supported = "*" in tgt_langs or tgt in tgt_langs
    return src_supported and tgt_supported


def resolve_region_source_language(
    requested_source: str,
    detected_language: str | None,
    *,
    target_language: str,
    model_key: str,
) -> str:
    """Use per-region detected language ONLY in automatic source mode for supported pairs."""
    if requested_source.strip().lower() != "auto":
        return requested_source
    if not detected_language:
        return requested_source
    normalized = normalize_language_code(detected_language, default="", allow_auto=False)
    if not normalized:
        return requested_source
    if model_supports_translation_pair(model_key, normalized, target_language):
        return normalized
    return requested_source


@dataclass(frozen=True, slots=True)
class CachedTranslationResult:
    source_language: str
    target_language: str
    model_used: str
    engine_key: str
    records: tuple[TranslationRecord, ...]


def seed_from_ocr(record: OCRRecord) -> TranslationSeed:
    return TranslationSeed(
        id=record["id"],
        text=record["text"],
        source=normalize_stage_source(record["source"]),
        detector_model_key=record["detector_model_key"],
        ocr_model_key=record["ocr_model_key"],
    )


def seed_from_request(region: TranslationRegionRequest) -> TranslationSeed:
    return TranslationSeed(
        id=region.id,
        text=region.text,
        source=normalize_stage_source(region.source),
        detector_model_key=region.detector_model_key,
        ocr_model_key=region.ocr_model_key,
        detected_render_mode=str(region.detected_render_mode or ""),
        structural_type=str(region.structural_type or ""),
        sfx_requires_redraw=bool(region.sfx_requires_redraw),
    )


def to_input_region(seed: TranslationSeed) -> TranslationInputRegion:
    return TranslationInputRegion(
        id=seed["id"],
        text=seed["text"],
        source=seed["source"],
        detector_model_key=seed["detector_model_key"],
        ocr_model_key=seed["ocr_model_key"],
        detected_render_mode=seed.get("detected_render_mode", ""),
        structural_type=seed.get("structural_type", ""),
        sfx_requires_redraw=seed.get("sfx_requires_redraw", False),
    )


def empty_record(seed: TranslationSeed, engine_key: str) -> TranslationRecord:
    return TranslationRecord(
        id=seed["id"],
        source_text=seed["text"].strip(),
        translated_text="",
        translation_notes=[],
        source=seed["source"],
        detector_model_key=seed["detector_model_key"],
        ocr_model_key=seed["ocr_model_key"],
        translator_model_key=engine_key,
    )


def to_region_result(record: TranslationRecord) -> TranslationRegionResult:
    return TranslationRegionResult(
        id=record["id"],
        source_text=record["source_text"],
        translated_text=record["translated_text"],
        translation_notes=[note for note in record["translation_notes"] if note.strip()],
        source=record["source"],
        detector_model_key=record["detector_model_key"],
        ocr_model_key=record["ocr_model_key"],
        translator_model_key=record["translator_model_key"],
        translation_source=record.get("translation_source"),
    )


def fallback_candidates(requested_key: str, chain: Sequence[str]) -> list[str]:
    candidates: list[str] = []
    for raw_key in (requested_key or DEFAULT_TRANSLATION_MODEL, *chain):
        key = normalize_stage_model_key("translation", raw_key)
        if key not in candidates:
            candidates.append(key)
    return candidates


def _is_request_scoped(requested_key: str) -> bool:
    return requested_key == "custom" or requested_key.startswith("custom:")


def _contains_protected_terms(text: str, terms: Sequence[str]) -> bool:
    haystack = text.casefold()
    for term in terms:
        needle = re.escape(term.casefold())
        if not re.search(rf"(?<!\w){needle}(?!\w)", haystack):
            return False
    return True


def _enforced_replacements(settings: LLMRequestSettings) -> dict[str, str]:
    protected = {
        normalize_source_text(term.source).casefold()
        for term in settings.glossary if term.never_translate
    }
    replacements: dict[str, str] = {}
    for term in settings.glossary:
        if term.enforce:
            source = normalize_source_text(term.source)
            if source.casefold() not in protected:
                replacements[source] = term.target
    return replacements


def _cache_entry_satisfies_protected_terms(
    source_text: str,
    translated_text: str,
    engine_key: str,
    settings: LLMRequestSettings,
) -> bool:
    protected = [term.source for term in settings.glossary if term.never_translate]
    if protected and is_local_translation_engine_key(engine_key):
        if not _contains_protected_terms(translated_text, protected):
            return False
    else:
        protected = []
    replacements = _enforced_replacements(settings)
    if not replacements:
        return True
    segment = plan_masked_segment(
        source_text, [*protected, *replacements], replacements=replacements
    )
    required = Counter(
        step.replacement for step in segment.steps if step.replacement
    )
    return all(translated_text.count(word) >= count for word, count in required.items())


def _glossary_hash_terms(
    settings: LLMRequestSettings,
) -> list[tuple[str, str, bool, bool]]:
    return [
        (term.source, term.target, term.never_translate, term.enforce)
        for term in settings.glossary
    ]


def _cache_settings_payload(settings: LLMRequestSettings) -> dict[str, object]:
    payload = dataclasses.asdict(settings)
    payload["glossary"] = tuple(
        {
            "source": term.source,
            "target": term.target,
            "never_translate": term.never_translate,
            **({"enforce": True} if term.enforce else {}),
        }
        for term in settings.glossary
    )
    return payload


def _translation_memory_key(text: str, prefix: str) -> str:
    return prefix + tm_key(normalize_source_text(text))


def _warn_store_degraded(exc: Exception) -> None:
    global _store_degradation_warned
    if not _store_degradation_warned:
        _store_degradation_warned = True
        logger.warning("translation.store.degraded_to_memory", exc_info=exc)
    else:
        logger.debug("translation.store.degraded_to_memory", exc_info=exc)


def _resolve_store_safely() -> TranslationStore | None:
    try:
        return get_translation_store()
    except (TranslationStoreError, sqlite3.Error) as exc:
        _warn_store_degraded(exc)
        return None


def _store_get_cached(
    store: TranslationStore | None, keys: Sequence[str]
) -> dict[str, CacheRow]:
    if store is None:
        return {}
    try:
        return store.get_cached(keys)
    except (TranslationStoreError, sqlite3.Error) as exc:
        _warn_store_degraded(exc)
        return {}


def _store_put_cached(
    store: TranslationStore | None, rows: Sequence[CacheRow]
) -> int:
    if store is None:
        return 0
    try:
        return store.put_cached(rows)
    except (TranslationStoreError, sqlite3.Error) as exc:
        _warn_store_degraded(exc)
        return 0


def _store_lookup_tm(
    store: TranslationStore | None,
    keys: Sequence[tuple[str, str, str]],
) -> dict[tuple[str, str, str], TMEntry]:
    if store is None:
        return {}
    try:
        return store.lookup_tm(keys)
    except (TranslationStoreError, sqlite3.Error) as exc:
        _warn_store_degraded(exc)
        return {}


def _store_put_tm(
    store: TranslationStore | None, rows: Sequence[TMWrite]
) -> None:
    if store is None:
        return
    try:
        store.put_tm(rows)
    except (TranslationStoreError, sqlite3.Error) as exc:
        _warn_store_degraded(exc)


def _store_bump_tm_hits(
    store: TranslationStore | None, keys: Sequence[tuple[str, str, str]]
) -> None:
    if store is None:
        return
    try:
        store.bump_tm_hits(keys)
    except (TranslationStoreError, sqlite3.Error) as exc:
        _warn_store_degraded(exc)


async def _consult_persistent_cache(
    *,
    request: CachedTranslationRequest,
    settings: LLMRequestSettings,
    missing: list[TranslationSeed],
    model_key: str,
    store: TranslationStore | None,
    fallback_engine_key: str,
) -> tuple[dict[str, TranslationRecord], list[TranslationSeed], dict[str, str]]:
    gloss_hash = glossary_hash(_glossary_hash_terms(settings))
    mode = (request.translation_mode or "").strip().lower() or "default"
    keys_by_id = {
        seed["id"]: persistent_cache_key(
            model_key,
            request.source_language,
            request.target_language,
            mode,
            normalize_source_text(seed["text"]),
            gloss_hash,
        )
        for seed in missing
    }
    rows = await asyncio.to_thread(_store_get_cached, store, list(keys_by_id.values()))
    hits: dict[str, TranslationRecord] = {}
    remaining: list[TranslationSeed] = []
    for seed in missing:
        row = rows.get(keys_by_id[seed["id"]])
        if row is None or not row.translated_text.strip():
            remaining.append(seed)
            continue
        if not _cache_entry_satisfies_protected_terms(
            seed["text"], row.translated_text, row.engine_key, settings
        ):
            logger.debug(
                "translation.parity.discarded",
                extra={
                    "engine_key": row.engine_key,
                    "cache_key": keys_by_id[seed["id"]],
                },
            )
            remaining.append(seed)
            continue
        hits[seed["id"]] = TranslationRecord(
            id=seed["id"],
            source_text=seed["text"].strip(),
            translated_text=row.translated_text,
            translation_notes=(
                [note for note in row.notes if not is_qa_diagnostic_note(note)]
                if settings.translation_notes_enabled
                else []
            ),
            source=seed["source"],
            detector_model_key=seed["detector_model_key"],
            ocr_model_key=seed["ocr_model_key"],
            translator_model_key=row.engine_key or fallback_engine_key,
            translation_source="cache",
        )
    return hits, remaining, keys_by_id


async def _consult_translation_memory(
    *,
    memory_prefix: str,
    request: CachedTranslationRequest,
    settings: LLMRequestSettings,
    missing: list[TranslationSeed],
    store: TranslationStore | None,
    fallback_engine_key: str,
) -> tuple[dict[str, TranslationRecord], list[TranslationSeed]]:
    hits: dict[str, TranslationRecord] = {}
    remaining: list[TranslationSeed] = []
    bumped: dict[tuple[str, str, str], None] = {}
    wanted_keys = [
        (
            _translation_memory_key(seed["text"], memory_prefix),
            request.source_language,
            request.target_language,
        )
        for seed in missing
    ]
    entries = await asyncio.to_thread(_store_lookup_tm, store, wanted_keys)
    for seed, tm_key_value in zip(missing, wanted_keys, strict=True):
        entry = entries.get(tm_key_value)
        if entry is None or not entry.translation.strip():
            remaining.append(seed)
            continue
        if not _cache_entry_satisfies_protected_terms(
            seed["text"], entry.translation, entry.model_key, settings
        ):
            logger.debug(
                "translation.parity.discarded",
                extra={
                    "engine_key": entry.model_key,
                    "cache_key": tm_key_value,
                },
            )
            remaining.append(seed)
            continue
        hits[seed["id"]] = TranslationRecord(
            id=seed["id"],
            source_text=seed["text"].strip(),
            translated_text=entry.translation,
            translation_notes=[],
            source=seed["source"],
            detector_model_key=seed["detector_model_key"],
            ocr_model_key=seed["ocr_model_key"],
            translator_model_key=entry.model_key or fallback_engine_key,
            translation_source="tm",
        )
        bumped[tm_key_value] = None
    if bumped:
        await asyncio.to_thread(_store_bump_tm_hits, store, list(bumped))
    return hits, remaining


async def _persist_fresh_results(
    store: TranslationStore | None,
    records: Sequence[TranslationRecord],
    keys_by_id: Mapping[str, str],
    fallback_engine_key: str,
) -> int:
    rows = [
        CacheRow(
            key=keys_by_id[record["id"]],
            translated_text=record["translated_text"],
            notes=tuple(record["translation_notes"]),
            engine_key=record["translator_model_key"] or fallback_engine_key,
        )
        for record in records
        if record["id"] in keys_by_id and record["translated_text"].strip()
    ]
    written = await asyncio.to_thread(_store_put_cached, store, rows)
    if written:
        logger.info(
            "translation.cached_persistently",
            extra={"blocks": written, "model": fallback_engine_key},
        )
    return written


async def _translate_masked(
    translator: BaseTranslator,
    masking_plans: Mapping[str, MaskedSegment],
    reps: Sequence[TranslationSeed],
    *,
    source_language: str,
    target_language: str,
    extra_context: str,
    translation_notes_enabled: bool,
    translation_mode: str,
    glossary: tuple[GlossaryTerm, ...] = (),
) -> list[TranslationTextResult]:
    global_regions: list[TranslationInputRegion] = []
    global_pos: dict[str, int] = {}
    for rep in reps:
        base_region = to_input_region(rep)
        for run in masking_plans[rep["id"]].run_texts:
            if run not in global_pos:
                index = len(global_regions)
                global_pos[run] = index
                global_regions.append(
                    dataclasses.replace(
                        base_region,
                        id=f"mask-run-{index}",
                        text=run,
                    )
                )

    if not global_regions:
        return [
            TranslationTextResult(
                id=rep["id"],
                source_text=rep["text"].strip(),
                translated_text=reassemble_masked(masking_plans[rep["id"]].steps, []),
                translation_notes=[],
                source=rep["source"],
                detector_model_key=rep["detector_model_key"],
                ocr_model_key=rep["ocr_model_key"],
                translator_model_key=translator.key,
            )
            for rep in reps
        ]

    async def translate_runs(regions: list[TranslationInputRegion]) -> dict[str, TranslationTextResult]:
        results = await translator.translate(
            regions=regions,
            source_language=source_language,
            target_language=target_language,
            extra_context=extra_context,
            translation_notes_enabled=translation_notes_enabled,
            translation_mode=translation_mode,
            **({"glossary": glossary} if glossary else {}),
        )
        return {result.id: result for result in results if result.translated_text.strip()}

    result_by_id = await translate_runs(global_regions)
    missing = [region for region in global_regions if region.id not in result_by_id]
    if missing and result_by_id and isinstance(translator, LocalTranslatorBase) and any(
        step.replacement for plan in masking_plans.values() for step in plan.steps
    ):
        retry_size = (len(missing) + 3) // 4
        for start in range(0, len(missing), retry_size):
            result_by_id.update(await translate_runs(missing[start:start + retry_size]))
    missing_count = sum(region.id not in result_by_id for region in missing)
    if missing_count:
        raise BlankRunTranslationError(translator.key, missing_count)

    translated: list[TranslationTextResult] = []
    for rep in reps:
        segment = masking_plans[rep["id"]]
        run_translations: list[str] = []
        run_notes: list[str] = []
        for run in segment.run_texts:
            region_id = f"mask-run-{global_pos[run]}"
            result = result_by_id[region_id]
            run_translations.append(result.translated_text)
            for note in result.translation_notes:
                if note.strip() and note not in run_notes:
                    run_notes.append(note)
        translated.append(
            TranslationTextResult(
                id=rep["id"],
                source_text=rep["text"].strip(),
                translated_text=reassemble_masked(segment.steps, run_translations),
                translation_notes=run_notes,
                source=rep["source"],
                detector_model_key=rep["detector_model_key"],
                ocr_model_key=rep["ocr_model_key"],
                translator_model_key=translator.key,
            )
        )
    return translated


async def run_cached_translation(
    request: CachedTranslationRequest,
    *,
    cache: CacheManager | None = None,
    quota_blocklist: QuotaBlocklist | None = None,
    resolve_engine: Callable[..., BaseTranslator] | None = None,
    store: TranslationStore | None = None,
) -> CachedTranslationResult:
    resolve = resolve_engine if resolve_engine is not None else get_translation_engine
    if request.prefer_cpu:
        resolve = partial(resolve, prefer_cpu=True)
    pipeline_cache = cache if cache is not None else get_pipeline_cache()
    quota = quota_blocklist if quota_blocklist is not None else _TRANSLATION_QUOTA
    settings = request.settings
    settings_dict = _cache_settings_payload(settings)
    memory_prefix = ""
    if any(term.enforce for term in settings.glossary):
        memory_prefix = f"enforce:{glossary_hash(_glossary_hash_terms(settings))}:"
    seeds = list(request.seeds)
    requested_key = (request.model_key or "").strip()
    request_scoped = _is_request_scoped(requested_key)

    effective_context = compose_translation_extra_context(
        settings.extra_context,
        build_current_image_translation_context([to_input_region(s) for s in seeds]),
        request.neighbor_context,
        glossary=settings.glossary,
    )

    chain = settings.translation_fallback_chain
    chain_keys: tuple[str, ...] = ()
    engine: BaseTranslator | None = None

    if request_scoped:
        engine = build_request_scoped_custom_translation_engine(
            selected_model_key=requested_key,
            custom_llm=request.custom_llm,
            llm_settings=settings_dict,
        )
    elif chain:
        chain_keys = validate_translation_chain_keys(
            fallback_candidates(requested_key, chain)
        )

    provisional_engine_key = (
        chain_keys[0]
        if chain_keys
        else (engine.key if engine is not None else (requested_key or DEFAULT_TRANSLATION_MODEL))
    )
    cache_key_model = requested_key or provisional_engine_key
    index_context = ""
    if INDEX_KEY in (provisional_engine_key, *chain_keys):
        index_context = index_page_context(
            (seed["text"] for seed in seeds), settings.glossary, settings.extra_context, request.neighbor_context
        )
        if index_context:
            context_id = hashlib.sha256(index_context.encode("utf-8")).hexdigest()
            cache_key_model = f"{cache_key_model}:dialogue-v2:{context_id}"
            memory_prefix = f"{memory_prefix}dialogue-v2:{context_id}:"
        else:
            cache_key_model = f"{cache_key_model}:json-v2"
            memory_prefix = f"{memory_prefix}json-v2:"
    if request.prefer_cpu and not request_scoped:
        cache_key_model = f"cpu:{cache_key_model}"
    engine_key = provisional_engine_key
    custom_identity_hash = ""
    if request_scoped:
        kind, api_base, model_name = request_scoped_custom_identity(request.custom_llm)
        canonical = json.dumps(
            [kind, api_base, model_name], separators=(",", ":"), ensure_ascii=False
        )
        custom_identity_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    cache_key = pipeline_cache.build_translation_cache_key(
        model_key=cache_key_model,
        source_language=request.source_language,
        target_language=request.target_language,
        extra_context=effective_context,
        llm_settings=settings_dict,
        custom_llm=request.custom_llm,
        translation_mode=request.translation_mode,
    )
    if request.bypass_cache:
        cached_by_id, missing = {}, list(seeds)
    else:
        cached_by_id, missing = pipeline_cache.get_cached_translations_for_regions(cache_key, seeds)

    passthrough_by_id: dict[str, TranslationRecord] = {
        seed["id"]: TranslationRecord(
            id=seed["id"],
            source_text=seed["text"].strip(),
            translated_text=seed["text"],
            translation_notes=[],
            source=seed["source"],
            detector_model_key=seed["detector_model_key"],
            ocr_model_key=seed["ocr_model_key"],
            translator_model_key=engine_key,
        )
        for seed in missing
        if all(not ch.isalnum() for ch in seed["text"].strip())
    }
    missing = [seed for seed in missing if seed["id"] not in passthrough_by_id]

    translation_store: TranslationStore | None = (
        store if store is not None else await asyncio.to_thread(_resolve_store_safely)
    )
    persistent_by_id: dict[str, TranslationRecord] = {}
    persistent_keys_by_id: dict[str, str] = {}
    if missing and not request.bypass_cache:
        persistent_by_id, missing, persistent_keys_by_id = await _consult_persistent_cache(
            request=request,
            settings=settings,
            missing=missing,
            model_key=custom_identity_hash or cache_key_model,
            store=translation_store,
            fallback_engine_key=engine_key,
        )
        if persistent_by_id:
            logger.info(
                "translation.served_persistently",
                extra={"blocks": len(persistent_by_id), "model": engine_key},
            )

    tm_by_id: dict[str, TranslationRecord] = {}
    index_has_glossary = engine_key == INDEX_KEY and any(
        not term.never_translate for term in settings.glossary
    )
    if (
        missing
        and settings.translation_memory_enabled
        and not request.bypass_cache
        and not index_has_glossary
    ):
        tm_by_id, missing = await _consult_translation_memory(
            memory_prefix=memory_prefix,
            request=request,
            settings=settings,
            missing=missing,
            store=translation_store,
            fallback_engine_key=engine_key,
        )
        if tm_by_id:
            logger.info(
                "translation.served_tm",
                extra={"blocks": len(tm_by_id), "model": engine_key},
            )

    auto_source_mode = request.source_language.strip().lower() == "auto"
    per_region_langs = request.region_source_languages if auto_source_mode else {}
    dedup_reps: list[TranslationSeed] = []
    dedup_members: dict[str, list[TranslationSeed]] = {}
    rep_id_by_key: dict[tuple[str, str], str] = {}
    for seed in missing:
        normalized = normalize_source_text(seed["text"])
        seed_lang_hint = per_region_langs.get(seed["id"], "") if per_region_langs else ""
        dedup_key = (seed_lang_hint, normalized)
        rep_id = rep_id_by_key.get(dedup_key)
        if rep_id is None:
            rep_id_by_key[dedup_key] = seed["id"]
            dedup_members[seed["id"]] = [seed]
            dedup_reps.append(seed)
        else:
            dedup_members[rep_id].append(seed)

    never_sources = tuple(
        term.source for term in settings.glossary if term.never_translate
    )
    enforced_replacements = _enforced_replacements(settings)
    enforced_sources = tuple(enforced_replacements)
    local_protected_sources = never_sources + enforced_sources
    local_masking_plans: dict[str, MaskedSegment] = (
        {
            rep["id"]: plan_masked_segment(
                rep["text"],
                local_protected_sources,
                replacements=enforced_replacements,
            )
            for rep in dedup_reps
        }
        if local_protected_sources
        else {}
    )
    enforced_masking_plans: dict[str, MaskedSegment]
    if not enforced_sources:
        enforced_masking_plans = {}
    elif not never_sources:
        enforced_masking_plans = local_masking_plans
    else:
        enforced_masking_plans = {
            rep["id"]: plan_masked_segment(
                rep["text"],
                enforced_sources,
                replacements=enforced_replacements,
            )
            for rep in dedup_reps
        }

    async def translate_missing(
        translator: BaseTranslator,
    ) -> list[TranslationTextResult]:
        masking_plans = (
            local_masking_plans
            if isinstance(translator, LocalTranslatorBase)
            else enforced_masking_plans
        )
        if per_region_langs:
            grouped_reps: dict[str, list[TranslationSeed]] = {}
            for seed in dedup_reps:
                eff_src = resolve_region_source_language(
                    request.source_language,
                    per_region_langs.get(seed["id"]),
                    target_language=request.target_language,
                    model_key=translator.key,
                )
                grouped_reps.setdefault(eff_src, []).append(seed)
        else:
            grouped_reps = {request.source_language: dedup_reps}

        results_by_id: dict[str, TranslationTextResult] = {}
        glossary = settings.glossary if translator.key == INDEX_KEY else ()
        context = settings.extra_context if translator.key == INDEX_KEY else effective_context
        for eff_src, grp_reps in grouped_reps.items():
            if masking_plans:
                grp_results = await _translate_masked(
                    translator,
                    masking_plans,
                    grp_reps,
                    source_language=eff_src,
                    target_language=request.target_language,
                    extra_context=context,
                    translation_notes_enabled=settings.translation_notes_enabled,
                    translation_mode=request.translation_mode,
                    glossary=glossary,
                )
            else:
                grp_results = await translator.translate(
                    regions=[to_input_region(seed) for seed in grp_reps],
                    source_language=eff_src,
                    target_language=request.target_language,
                    extra_context=context,
                    translation_notes_enabled=settings.translation_notes_enabled,
                    translation_mode=request.translation_mode,
                    **({"glossary": glossary} if glossary else {}),
                )
            for item in grp_results:
                results_by_id[item.id] = item
        results = [results_by_id[seed["id"]] for seed in dedup_reps if seed["id"] in results_by_id]
        if any(seed["text"].strip() for seed in dedup_reps) and not any(
            item.translated_text.strip() for item in results
        ):
            raise EmptyTranslationError(translator.key, len(dedup_reps))
        return results

    fresh_by_id: dict[str, TranslationRecord] = {}
    if missing:
        if engine is None and not chain_keys:
            engine = resolve(model_key=request.model_key)
            engine_key = engine.key
        if engine is None:
            result = await translate_with_fallback(
                chain_keys,
                resolve=resolve,
                translate=translate_missing,
                quota_blocklist=quota,
            )
            translated = result.value
            engine_key = result.engine_key
            failed = [attempt for attempt in result.attempts if not attempt.ok]
            if failed:
                logger.warning(
                    "translation fallback answered on %s after %d failed attempt(s): %s",
                    engine_key,
                    len(failed),
                    ", ".join(
                        f"{attempt.model_key}:{attempt.error_class}"
                        for attempt in failed
                    ),
                )
        else:
            translated = await translate_missing(engine)
        answered_local = (
            isinstance(engine, LocalTranslatorBase)
            if engine is not None
            else is_local_translation_engine_key(engine_key)
        )
        sfx_mode = request.translation_mode.strip().lower() == "sfx"
        fresh: list[TranslationRecord] = []
        tm_writes: list[TMWrite] = []
        qa_outcomes = await asyncio.to_thread(
            lambda: [
                run_translation_qa(
                    item.source_text,
                    item.translated_text,
                    target_language=request.target_language,
                    allow_echo_repair=not (
                        item.id in enforced_masking_plans
                        and any(step.replacement for step in enforced_masking_plans[item.id].steps)
                    ),
                    translation_mode=request.translation_mode,
                )
                for item in translated
            ]
        )
        for item, outcome in zip(translated, qa_outcomes, strict=True):
            glossary_notes: tuple[str, ...] = ()
            if answered_local and not sfx_mode and settings.glossary:
                glossary_notes = tuple(
                    glossary_missing(
                        item.source_text,
                        outcome.text,
                        settings.glossary,
                        target_language=request.target_language,
                    )
                )
            if (
                not sfx_mode
                and not outcome.repaired
                and outcome.text.strip()
                and normalize_source_text(item.source_text)
                != normalize_source_text(outcome.text)
            ):
                tm_writes.append(
                    TMWrite(
                        nfkc_key=_translation_memory_key(
                            item.source_text, memory_prefix
                        ),
                        src_lang=resolve_region_source_language(
                            request.source_language,
                            per_region_langs.get(item.id),
                            target_language=request.target_language,
                            model_key=item.translator_model_key or engine_key,
                        ),
                        tgt_lang=request.target_language,
                        translation=outcome.text,
                        model_key=item.translator_model_key or engine_key,
                    )
                )
            qa_warnings = [*outcome.notes, *glossary_notes]
            reader_notes = (
                list(item.translation_notes)
                if settings.translation_notes_enabled and not sfx_mode
                else []
            )
            for member in dedup_members.get(item.id, ()):
                record = TranslationRecord(
                    id=member["id"],
                    source_text=member["text"].strip(),
                    translated_text=outcome.text,
                    translation_notes=reader_notes,
                    source=normalize_stage_source(member["source"]),
                    detector_model_key=member["detector_model_key"],
                    ocr_model_key=member["ocr_model_key"],
                    translator_model_key=item.translator_model_key or engine_key,
                    translation_source="engine",
                )
                if qa_warnings:
                    record["qa_warnings"] = list(qa_warnings)
                fresh.append(record)
        await asyncio.to_thread(_store_put_tm, translation_store, tm_writes)
        if tm_writes:
            logger.info(
                "translation.tm_written", extra={"blocks": len(tm_writes), "model": engine_key}
            )
        fresh_by_id = {record["id"]: record for record in fresh}
        qa_flags_by_rep_id = {
            item.id: outcome.flags
            for item, outcome in zip(translated, qa_outcomes, strict=True)
        }
        qa_repaired_rep_ids = {
            item.id
            for item, outcome in zip(translated, qa_outcomes, strict=True)
            if outcome.repaired
        }
        unique_fresh = [
            record for record in fresh if record["id"] in dedup_members
        ]
        stored = pipeline_cache.cache_translation_results(cache_key, unique_fresh)
        logger.info("translation cached", extra={"blocks": stored, "model": engine_key})
        if persistent_keys_by_id:
            _unpersistable_flags = frozenset({"empty", "identical", "foreign_residue"})
            persistable_fresh = [
                record
                for record in unique_fresh
                if record["id"] not in qa_repaired_rep_ids
                and not (qa_flags_by_rep_id.get(record["id"], frozenset()) & _unpersistable_flags)
            ]
            if persistable_fresh:
                await _persist_fresh_results(
                    translation_store, persistable_fresh, persistent_keys_by_id, engine_key
                )
    else:
        logger.info("translation served from cache", extra={"blocks": len(seeds)})

    records = [
        fresh_by_id.get(seed["id"])
        or cached_by_id.get(seed["id"])
        or persistent_by_id.get(seed["id"])
        or tm_by_id.get(seed["id"])
        or passthrough_by_id.get(seed["id"])
        or empty_record(seed, engine_key)
        for seed in seeds
    ]
    model_used = engine_key if chain_keys else (requested_key or engine_key)
    return CachedTranslationResult(
        source_language=request.source_language,
        target_language=request.target_language,
        model_used=model_used,
        engine_key=engine_key,
        records=tuple(records),
    )
