from __future__ import annotations

import asyncio
from collections.abc import Sequence
import json
import re
import shutil
import tempfile
import threading
from pathlib import Path
import logging
from typing import Annotated, BinaryIO, cast
import uuid

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

from core.cancellation import (
    _current_cancel_event,
    _current_execution_id,
    get_execution_registry,
)
from core.config import clamp_llm_request_settings, get_config
from core.device import (
    build_device_payload,
    get_device_info,
    release_onnx_gpu_memory,
    should_evict_gpu_caches,
)
from core.languages import (
    get_source_language_options,
    get_target_language_options,
    normalize_language_code,
)
from models.detection.factory import list_detection_models
from models.execution import get_inference_worker_capacity
from models.image_edit.factory import list_local_image_edit_models
from models.inpainting.factory import is_qwen_inpainter, list_inpainting_models
from models.ocr.factory import list_ocr_models
from models.segmentation.factory import list_segmentation_models
from models.translation.factory import list_translation_models
from pipelines.batch.archive import build_batch_archive, iter_file_chunks
from pipelines.batch.font_style import clear_font_style_detector
from pipelines.batch.orchestrator import (
    PER_IMAGE_TIMEOUT_SECONDS,
    BatchImageTask,
    BatchOrchestrator,
    BatchRunConfig,
    GpuFlags,
)
from pipelines.batch.progress import get_batch_progress_registry
from pipelines.batch.stages import CleanSettings
from pipelines.detection_seeds import is_hibi_global_model
from schemas.pipeline_batch import BatchStageConfig
from services.device_fallback import resolve_use_gpu

__all__ = ["clear_font_style_detector", "router"]

router = APIRouter(tags=["pipeline"])
logger = logging.getLogger(__name__)

_DISCONNECT_CHECK_INTERVAL_SECONDS = 2.0
_SSE_KEEPALIVE_SECONDS = 15.0
_MAX_IMAGE_BYTES = 50 * 1024 * 1024
_UPLOAD_CHUNK_BYTES = 1024 * 1024
_BATCH_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,64}")


def _clamp_int(value: int | None, *, fallback: int, minimum: int, maximum: int) -> int:
    return max(minimum, min(maximum, fallback if value is None else value))


def _resolve_batch_id(raw: str | None) -> str:
    if raw is None:
        return str(uuid.uuid4())
    if _BATCH_ID_PATTERN.fullmatch(raw) is None:
        raise HTTPException(
            status_code=400,
            detail="batch_id must be 1-64 characters of letters, digits, '-' or '_'.",
        )
    return raw


def _resolve_concurrency(requested: int | None) -> tuple[int, int]:
    cfg = get_config()
    requested_value = max(
        1, cfg.batch_default_concurrency if requested is None else requested
    )
    effective = min(
        requested_value, cfg.batch_max_concurrency, get_inference_worker_capacity()
    )
    return requested_value, effective


def _parse_optional_custom_llm(raw: str | None) -> dict[str, object] | None:
    if not raw:
        return None
    try:
        payload: object = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid translation_custom_llm field (JSON)"
        ) from exc
    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=400,
            detail="The translation_custom_llm field must be a JSON object",
        )
    return cast(dict[str, object], payload)


def _spool_upload_sync(
    source: BinaryIO, target: Path, *, limit_bytes: int
) -> None:
    written = 0
    with target.open("wb") as sink:
        while chunk := source.read(_UPLOAD_CHUNK_BYTES):
            written += len(chunk)
            if written > limit_bytes:
                raise _SpoolLimitExceededError
            sink.write(chunk)


class _SpoolLimitExceededError(Exception):
    pass


async def _spool_uploads(
    files: Sequence[UploadFile], *, limit_bytes: int
) -> list[BatchImageTask]:
    spool_dir = Path(tempfile.mkdtemp(prefix="koma_batch_"))
    tasks: list[BatchImageTask] = []
    try:
        for index, upload in enumerate(files):
            target = spool_dir / f"{index:04d}.img"
            try:
                await asyncio.to_thread(
                    _spool_upload_sync, upload.file, target, limit_bytes=limit_bytes
                )
            except _SpoolLimitExceededError as exc:
                raise HTTPException(
                    status_code=413,
                    detail=f"File #{index + 1} exceeds {limit_bytes // (1024 * 1024)} MiB.",
                ) from exc
            tasks.append(
                BatchImageTask(
                    index=index,
                    filename=upload.filename or f"image-{index + 1}.png",
                    image_path=str(target),
                )
            )
        return tasks
    except BaseException:
        shutil.rmtree(spool_dir, ignore_errors=True)
        raise


async def _monitor_client_disconnect(
    request: Request,
    cancellation_event: asyncio.Event,
    worker_cancel: threading.Event | None = None,
) -> None:
    try:
        while not cancellation_event.is_set():
            if await request.is_disconnected():
                logger.info("client disconnected, signalling cancellation")
                cancellation_event.set()
                if worker_cancel is not None:
                    worker_cancel.set()
                return
            await asyncio.sleep(_DISCONNECT_CHECK_INTERVAL_SECONDS)
    except (RuntimeError, OSError):
        logger.warning("client disconnect monitor stopped", exc_info=True)


@router.get("/pipeline/options")
async def get_pipeline_options(source_language: str | None = None) -> dict[str, object]:
    device = get_device_info()
    has_gpu = device.has_gpu
    return {
        "device": build_device_payload(device),
        "stages": {
            "detectText": list_detection_models(has_gpu=has_gpu),
            "recognizeText": list_ocr_models(has_gpu=has_gpu, language=source_language),
            "getTranslations": list_translation_models(),
            "segmentText": list_segmentation_models(has_gpu=has_gpu),
            "cleanImage": list_inpainting_models(has_gpu=has_gpu),
            "imageEdit": list_local_image_edit_models(has_gpu=has_gpu),
        },
        "languages": {
            "source": get_source_language_options(),
            "target": get_target_language_options(),
        },
    }


@router.get("/pipeline/batch/capacity")
async def get_batch_capacity(concurrency: int | None = None) -> dict[str, object]:
    cfg = get_config()
    requested, effective = _resolve_concurrency(concurrency)
    return {
        "maxImages": cfg.batch_max_images,
        "maxImageBytes": _MAX_IMAGE_BYTES,
        "requestedConcurrency": requested,
        "effectiveConcurrency": effective,
        "perImageBudgetSeconds": PER_IMAGE_TIMEOUT_SECONDS,
    }


def _format_sse_event(event_name: str, payload: dict[str, object]) -> str:
    serialized = json.dumps(payload, separators=(",", ":"))
    return f"event: {event_name}\ndata: {serialized}\n\n"


@router.get("/pipeline/batch/progress")
async def get_batch_progress(batch_id: str) -> dict[str, object]:
    snapshot = get_batch_progress_registry().snapshot(batch_id)
    if snapshot is None:
        raise HTTPException(status_code=404, detail="Unknown or expired batch id.")
    return snapshot


@router.get("/pipeline/batch/{batch_id}/events")
async def stream_batch_events(request: Request, batch_id: str) -> StreamingResponse:
    resolved = _resolve_batch_id(batch_id)
    registry = get_batch_progress_registry()
    subscription = registry.subscribe(resolved)
    if subscription is None:
        raise HTTPException(status_code=404, detail="Unknown or expired batch id.")
    initial_progress, existing_pages, queue = subscription

    async def event_generator():
        try:
            yield _format_sse_event("progress", initial_progress)
            for page_payload in existing_pages:
                yield _format_sse_event("page", page_payload)
            if bool(initial_progress.get("finished")) or bool(
                initial_progress.get("cancelled")
            ):
                yield _format_sse_event("done", initial_progress)
                return

            while True:
                if await request.is_disconnected():
                    break
                try:
                    event_name, payload = await asyncio.wait_for(
                        queue.get(), timeout=_SSE_KEEPALIVE_SECONDS
                    )
                except TimeoutError:
                    if await request.is_disconnected():
                        break
                    yield ": keepalive\n\n"
                    continue
                yield _format_sse_event(event_name, payload)
                if event_name == "done":
                    break
        finally:
            registry.unsubscribe(resolved, queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/pipeline/batch/{batch_id}/cleaned/{index}")
async def get_batch_cleaned_page(batch_id: str, index: int) -> Response:
    resolved = _resolve_batch_id(batch_id)
    if index < 0:
        raise HTTPException(status_code=400, detail="index must be non-negative.")
    png = await asyncio.to_thread(
        get_batch_progress_registry().get_cleaned_page, resolved, index
    )
    if png is None:
        raise HTTPException(status_code=404, detail="Cleaned page not found or expired.")
    return Response(
        content=png,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


@router.post("/pipeline/batch")
async def pipeline_batch(  # noqa: PLR0913
    request: Request,
    files: Annotated[Sequence[UploadFile], File(...)],
    source_language: Annotated[str, Form()] = "ja",
    target_language: Annotated[str, Form()] = "en",
    detect_model_key: Annotated[str | None, Form()] = None,
    ocr_model_key: Annotated[str | None, Form()] = None,
    translation_model_key: Annotated[str | None, Form()] = None,
    segment_model_key: Annotated[str | None, Form()] = None,
    clean_model_key: Annotated[str | None, Form()] = None,
    extra_context: Annotated[str | None, Form()] = None,
    llm_settings: Annotated[str | None, Form()] = None,
    translation_custom_llm: Annotated[str | None, Form()] = None,
    run_detect: Annotated[bool, Form()] = False,
    run_ocr: Annotated[bool, Form()] = True,
    run_translation: Annotated[bool, Form()] = True,
    run_segment: Annotated[bool, Form()] = False,
    run_clean: Annotated[bool, Form()] = True,
    concurrency: Annotated[int | None, Form()] = None,
    batch_id: Annotated[str | None, Form()] = None,
    mask_dilation: Annotated[int | None, Form()] = None,
    hd_strategy: Annotated[str | None, Form()] = None,
    hd_strategy_resize_limit: Annotated[int | None, Form()] = None,
    hd_strategy_crop_margin: Annotated[int | None, Form()] = None,
    hd_strategy_crop_trigger_size: Annotated[int | None, Form()] = None,
    use_gpu_detect: Annotated[bool | None, Form()] = None,
    use_gpu_ocr: Annotated[bool | None, Form()] = None,
    use_gpu_translation: Annotated[bool | None, Form()] = None,
    use_gpu_segment: Annotated[bool | None, Form()] = None,
    use_gpu_clean: Annotated[bool | None, Form()] = None,
    priority_index: Annotated[int | None, Form()] = None,
    bypass_cache: Annotated[bool, Form()] = False,
    bypass_cache_stages: Annotated[str | None, Form()] = None,
) -> Response:
    if not files:
        raise HTTPException(status_code=400, detail="No image was uploaded.")
    cfg = get_config()
    if len(files) > cfg.batch_max_images:
        raise HTTPException(
            status_code=400,
            detail=f"Batch exceeds the limit of {cfg.batch_max_images} images.",
        )
    stage_config = BatchStageConfig(
        detect=run_detect,
        ocr=run_ocr,
        translation=run_translation,
        segment=run_segment,
        clean=run_clean,
    )
    if not any((run_detect, run_ocr, run_translation, run_segment, run_clean)):
        raise HTTPException(
            status_code=400,
            detail="Select at least one stage: detect, OCR, translation, segment or clean.",
        )

    settings = clamp_llm_request_settings(llm_settings)
    device = get_device_info()
    resolved_batch_id = _resolve_batch_id(batch_id)
    requested_concurrency, effective_concurrency = _resolve_concurrency(concurrency)
    if run_clean and is_qwen_inpainter(clean_model_key):
        effective_concurrency = 1
    parsed_bypass_stages: set[str] = set()
    if bypass_cache:
        parsed_bypass_stages.update({"detect", "ocr", "translation", "segment", "clean"})
    elif bypass_cache_stages:
        raw_bypass = bypass_cache_stages.strip()
        if raw_bypass.startswith("["):
            try:
                loaded = json.loads(raw_bypass)
                if isinstance(loaded, list):
                    parsed_bypass_stages.update(str(s).strip().lower() for s in loaded if str(s).strip())
            except ValueError:
                pass
        else:
            parsed_bypass_stages.update(s.strip().lower() for s in raw_bypass.split(",") if s.strip())

    is_hibi_global = is_hibi_global_model(ocr_model_key)
    run_config = BatchRunConfig(
        stages=stage_config,
        source_language=normalize_language_code(
            source_language, default="ja", allow_auto=is_hibi_global
        ),
        target_language=normalize_language_code(target_language, default="en", allow_auto=False),
        llm_settings=settings,
        extra_context=settings.extra_context or (extra_context or ""),
        custom_llm=_parse_optional_custom_llm(translation_custom_llm),
        default_detection_model=cfg.default_detection_model,
        concurrency=effective_concurrency,
        detect_model_key=detect_model_key,
        ocr_model_key=ocr_model_key,
        translation_model_key=translation_model_key,
        segment_model_key=segment_model_key,
        bypass_cache_stages=frozenset(parsed_bypass_stages),
        clean=CleanSettings(
            model_key=clean_model_key,
            mask_dilation=_clamp_int(mask_dilation, fallback=5, minimum=0, maximum=64),
            hd_strategy=hd_strategy if hd_strategy and hd_strategy.strip() else "resize",
            hd_strategy_resize_limit=_clamp_int(
                hd_strategy_resize_limit, fallback=960, minimum=256, maximum=4096
            ),
            hd_strategy_crop_margin=_clamp_int(
                hd_strategy_crop_margin, fallback=192, minimum=0, maximum=4096
            ),
            hd_strategy_crop_trigger_size=_clamp_int(
                hd_strategy_crop_trigger_size, fallback=512, minimum=64, maximum=4096
            ),
        ),
        gpu=GpuFlags(
            detect=resolve_use_gpu(device, use_gpu_detect),
            ocr=resolve_use_gpu(device, use_gpu_ocr),
            translation=(
                None if use_gpu_translation is None else resolve_use_gpu(device, use_gpu_translation)
            ),
            segment=resolve_use_gpu(device, use_gpu_segment),
            clean=resolve_use_gpu(device, use_gpu_clean),
        ),
        batch_id=resolved_batch_id,
        requested_concurrency=requested_concurrency,
        priority_index=priority_index,
    )

    tasks = await _spool_uploads(files, limit_bytes=_MAX_IMAGE_BYTES)

    cancellation_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    registry = get_execution_registry()
    reg_entry = registry.register(
        "pipeline_batch",
        execution_id=resolved_batch_id,
        on_cancel=lambda: loop.call_soon_threadsafe(cancellation_event.set),
    )
    event_token = _current_cancel_event.set(reg_entry.cancel_event)
    id_token = _current_execution_id.set(reg_entry.execution_id)
    progress = get_batch_progress_registry()
    progress.start(resolved_batch_id, len(tasks))
    monitor = asyncio.create_task(
        _monitor_client_disconnect(request, cancellation_event, reg_entry.cancel_event)
    )
    try:
        outcome = await BatchOrchestrator(
            run_config, cancellation_event, progress=progress
        ).run(tasks)
    except BaseException:
        progress.cancel(resolved_batch_id)
        raise
    finally:
        reg_entry.cancel_event.set()
        cancellation_event.set()
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        _current_execution_id.reset(id_token)
        _current_cancel_event.reset(event_token)
        registry.finish_request(reg_entry.execution_id)
        if should_evict_gpu_caches(get_device_info()):
            from models.inpainting.factory import clear_inpainter_cache  # noqa: PLC0415

            release_onnx_gpu_memory(exclude=(clear_inpainter_cache,))
        spool_dir = Path(tasks[0].image_path).parent if tasks else None
        if spool_dir is not None:
            await asyncio.to_thread(shutil.rmtree, spool_dir, ignore_errors=True)

    report_payload = outcome.report.model_dump(mode="json")
    headers = {"X-Koma-Batch-Id": resolved_batch_id}
    if not run_clean:
        return JSONResponse(report_payload, headers=headers)

    archive = await asyncio.to_thread(build_batch_archive, outcome.cleaned, report_payload)
    return StreamingResponse(
        iter_file_chunks(archive),
        media_type="application/zip",
        headers={
            **headers,
            "Content-Disposition": "attachment; filename=pipeline-batch.zip",
        },
        background=BackgroundTask(archive.close),
    )
