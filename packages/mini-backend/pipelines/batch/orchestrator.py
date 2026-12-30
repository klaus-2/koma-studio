"""Per-image orchestration: fan-out over a bounded queue, two-phase when the
translator needs neighbouring pages' OCR as context, single-pass otherwise."""

from __future__ import annotations

import asyncio
from pathlib import Path
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
import logging
import time

from pipelines.batch import stages
from pipelines.batch.errors import InvalidImageError
from pipelines.batch.font_style import enrich_regions_with_font_style
from pipelines.batch.records import (
    DetectionRecord,
    ItemStatus,
    OCRRecord,
    SegmentRecord,
    SegmentSeed,
    StageName,
    TranslationRecord,
    normalize_bbox,
    safe_output_filename,
)
from pipelines.batch.progress import (
    NULL_BATCH_PROGRESS,
    BatchProgressSink,
)
from models.inpainting.factory import is_qwen_inpainter
from pipelines.batch.stages import CleanSettings, LLMRequestSettings, StageOutput
from pipelines.detection_seeds import is_hibi_global_model
from pipelines.queue_processor import QueueProcessor
from schemas.pipeline_batch import (
    BatchItemError,
    BatchItemResult,
    BatchReport,
    BatchStageConfig,
)
from core.device import get_device_info, is_low_vram_gpu
from models.onnx_utils import SessionProviderStatus
from models.translation.factory import (
    DEFAULT_TRANSLATION_MODEL,
    is_local_translation_engine_key,
)
from services.device_fallback import (
    GPU_OOM_FALLBACK_REASON,
    ExecutionOutcome,
    resolve_use_gpu,
    run_with_cpu_fallback,
)

logger = logging.getLogger(__name__)

type StagePayload = dict[str, object]

type GpuStageRun[T] = Callable[[bool], Awaitable[T]]

# Per-image, per-phase budget. Derived from the measured 57.6 s for 2 OCR
# regions (~28.8 s/region): a dense ~40-region page extrapolates to ~1150 s.
# 1200 s is an extrapolation, not a measured dense-page timing.
PER_IMAGE_TIMEOUT_SECONDS = 1200.0
QWEN_IMAGE_TIMEOUT_SECONDS = 125 * 60.0
_NEIGHBOR_MAX_ITEMS = 8
_NEIGHBOR_MAX_CHARS = 800


@dataclass(frozen=True, slots=True)
class BatchImageTask:
    index: int
    filename: str
    # Spooled upload: bytes are read off-disk only after this task holds a
    # concurrency slot, keeping peak RAM at concurrency × image size instead
    # of batch_size × image size.
    image_path: str

    def read_bytes(self) -> bytes:
        return Path(self.image_path).read_bytes()


@dataclass(frozen=True, slots=True)
class GpuFlags:
    detect: bool
    ocr: bool
    segment: bool
    clean: bool
    translation: bool | None = None


@dataclass(frozen=True, slots=True)
class BatchRunConfig:
    stages: BatchStageConfig
    source_language: str
    target_language: str
    llm_settings: LLMRequestSettings
    extra_context: str
    custom_llm: Mapping[str, object] | None
    default_detection_model: str
    concurrency: int
    detect_model_key: str | None
    ocr_model_key: str | None
    translation_model_key: str | None
    segment_model_key: str | None
    clean: CleanSettings
    gpu: GpuFlags
    batch_id: str = ""
    requested_concurrency: int | None = None
    priority_index: int | None = None
    bypass_cache_stages: frozenset[str] = frozenset()

    @property
    def selected_stage_count(self) -> int:
        s = self.stages
        return int(s.detect) + int(s.ocr) + int(s.translation) + int(s.segment) + int(s.clean)

    @property
    def two_phase(self) -> bool:
        return self.stages.translation and self.llm_settings.neighbor_image_context_enabled


@dataclass(slots=True)
class CleanedImage:
    index: int
    output_file: str
    png: bytes | None = None
    path: Path | None = None

    def read_bytes(self) -> bytes:
        if self.path is not None:
            return self.path.read_bytes()
        return self.png if self.png is not None else b""


@dataclass(frozen=True, slots=True)
class BatchOutcome:
    report: BatchReport
    cleaned: list[CleanedImage]


def _order_states_by_priority(
    states: Sequence[_ImageState], priority_index: int | None
) -> list[_ImageState]:
    if priority_index is None or not any(
        state.task.index == priority_index for state in states
    ):
        return list(states)
    return sorted(
        states,
        key=lambda state: (
            abs(state.task.index - priority_index),
            0 if state.task.index >= priority_index else 1,
            state.task.index,
        ),
    )


@dataclass(slots=True)
class _ImageState:
    task: BatchImageTask
    errors: list[BatchItemError] = field(default_factory=list)
    successful_stages: int = 0
    image_size: tuple[int, int] | None = None
    detected: list[DetectionRecord] = field(default_factory=list)
    ocr: list[OCRRecord] = field(default_factory=list)
    detected_languages: dict[str, str] = field(default_factory=dict)
    translated: list[TranslationRecord] = field(default_factory=list)
    segmented: list[SegmentRecord] = field(default_factory=list)
    detect_payload: StagePayload | None = None
    ocr_payload: StagePayload | None = None
    translation_payload: StagePayload | None = None
    segment_payload: StagePayload | None = None
    clean_payload: StagePayload | None = None
    fell_back_stages: dict[StageName, str] = field(default_factory=dict)
    stage_provider_status: dict[StageName, str] = field(default_factory=dict)
    stage_active_providers: dict[StageName, tuple[str, ...]] = field(default_factory=dict)
    stage_timings: dict[str, float] = field(default_factory=dict)
    cleaned: CleanedImage | None = None
    completed_without_work: list[str] = field(default_factory=list)
    # Per-pass bytes memo: the page's bytes are read off disk at most once
    # per pass and released when the page leaves the queue slot (_run_queue's
    # finally). Cleared between phases so a two-phase batch never holds every
    # page's bytes across phases; outstanding passes stay bounded by the
    # executor admission semaphore.
    bytes_memo: bytes | None = None
    final_item_result: BatchItemResult | None = None

    def read_bytes_once(self) -> bytes:
        if self.bytes_memo is None:
            self.bytes_memo = self.task.read_bytes()
        return self.bytes_memo

    def fail(self, stage: StageName, message: str) -> None:
        self.errors.append(BatchItemError(stage=stage, message=message))

    def fail_from(self, stage: StageName, exc: Exception) -> None:
        logger.warning(
            "pipeline stage failed",
            extra={"stage": stage, "image_index": self.task.index, "error": str(exc)},
            exc_info=exc,
        )
        self.fail(stage, str(exc))

    def stage_failed(self, stage: StageName) -> bool:
        return any(error.stage == stage for error in self.errors)

    def ocr_finished_empty(self) -> bool:
        finished = self.ocr_payload is not None or "ocr" in self.completed_without_work
        return finished and not self.ocr

    def complete_without_work(self, stage: str) -> None:
        self.successful_stages += 1
        self.completed_without_work.append(stage)


def resolve_item_status(successful: int, selected: int, has_errors: bool) -> ItemStatus:
    if successful == selected and not has_errors:
        return "success"
    return "failed" if successful == 0 else "partial"


def _concurrency_note(requested: int, effective: int) -> str | None:
    if requested == effective:
        return None
    return (
        f"Requested {requested} concurrent images; the local backend runs at most "
        f"{effective} at a time (batch cap and inference worker capacity)."
    )


def build_neighbor_image_translation_context(
    ocr_by_index: Mapping[int, Sequence[OCRRecord]],
    current_index: int,
    *,
    max_items_per_neighbor: int = _NEIGHBOR_MAX_ITEMS,
    max_chars_per_neighbor: int = _NEIGHBOR_MAX_CHARS,
) -> str:
    blocks: list[str] = []
    for neighbor_index, label in (
        (current_index - 1, "Previous page context"),
        (current_index + 1, "Next page context"),
    ):
        useful = [r for r in ocr_by_index.get(neighbor_index, ()) if r["text"].strip()]
        if not useful:
            continue
        lines: list[str] = []
        total_chars = 0
        for region in useful[:max_items_per_neighbor]:
            candidate = f"- id={region['id'].strip()} text={region['text'].strip()}"
            if total_chars and total_chars + 1 + len(candidate) > max_chars_per_neighbor:
                lines.append("... [context truncated]")
                break
            lines.append(candidate)
            total_chars += len(candidate) + 1
        blocks.append(f"{label}:\n" + "\n".join(lines))
    return "\n\n".join(blocks)


def _segment_seeds(state: _ImageState) -> list[SegmentSeed]:
    translator_by_id = {r["id"]: r["translator_model_key"] for r in state.translated}
    if state.ocr:
        return [
            SegmentSeed(
                id=r["id"],
                bbox=list(bbox),
                source=r["source"],
                detector_model_key=r["detector_model_key"],
                ocr_model_key=r["ocr_model_key"],
                translator_model_key=translator_by_id.get(r["id"], ""),
            )
            for r in state.ocr
            if (bbox := normalize_bbox(r["bbox"])) is not None
        ]
    return [
        SegmentSeed(
            id=r["id"],
            bbox=list(bbox),
            source=r["source"],
            detector_model_key=r["model_key"],
            ocr_model_key="",
            translator_model_key="",
        )
        for r in state.detected
        if (bbox := normalize_bbox(r["bbox"])) is not None
    ]


def _mask_source_records(state: _ImageState) -> Sequence[Mapping[str, object]]:
    if state.segmented:
        raw = state.segmented
    elif state.ocr:
        raw = state.ocr
    else:
        raw = state.detected
    return filter_preserved_translation_regions(raw, state.ocr, state.translated)


def filter_preserved_translation_regions(
    records: Sequence[Mapping[str, object]],
    ocr_records: Sequence[OCRRecord],
    translated_records: Sequence[TranslationRecord],
) -> list[Mapping[str, object]]:
    if not records or not translated_records:
        return list(records)
    source_by_id = {r["id"]: r["text"].strip() for r in ocr_records}
    keep_ids: set[str] = set()
    explicit_ids: set[str] = set()
    for tr in translated_records:
        rid = tr["id"]
        explicit_ids.add(rid)
        translated_text = tr["translated_text"].strip()
        source_text = (tr.get("source_text") or source_by_id.get(rid, "")).strip()
        if not translated_text:
            continue
        if source_text and translated_text == source_text:
            continue
        keep_ids.add(rid)
    return [
        record
        for record in records
        if str(record.get("id") or "") not in explicit_ids
        or str(record.get("id") or "") in keep_ids
    ]


class BatchOrchestrator:
    __slots__ = (
        "_cancellation",
        "_config",
        "_ocr_by_index",
        "_device",
        "_progress",
        "_gpu_lease",
    )

    def __init__(
        self,
        config: BatchRunConfig,
        cancellation_event: asyncio.Event,
        *,
        progress: BatchProgressSink | None = None,
    ) -> None:
        self._config = config
        self._cancellation = cancellation_event
        self._ocr_by_index: dict[int, list[OCRRecord]] = {}
        self._device = get_device_info()
        self._progress = progress if progress is not None else NULL_BATCH_PROGRESS
        self._gpu_lease = asyncio.Lock()

    async def run(self, tasks: Sequence[BatchImageTask]) -> BatchOutcome:
        states = [_ImageState(task=task) for task in tasks]
        logger.info(
            "pipeline batch started",
            extra={
                "total_images": len(states),
                "concurrency": self._config.concurrency,
                "stages": self._config.stages.model_dump(),
                "two_phase": self._config.two_phase,
            },
        )
        if self._config.two_phase:
            await self._run_queue(states, self._phase_one, emit_page_ready=False)
            self._ocr_by_index = {s.task.index: s.ocr for s in states}
            await self._run_queue(states, self._phase_two, emit_page_ready=True)
        else:
            await self._run_queue(states, self._single_pass, emit_page_ready=True)

        if self._cancellation.is_set():
            self._progress.cancel()
        else:
            self._progress.finish()

        results = [
            state.final_item_result
            if state.final_item_result is not None
            else self._to_item_result(state)
            for state in states
        ]
        requested_concurrency = (
            self._config.requested_concurrency
            if self._config.requested_concurrency is not None
            else self._config.concurrency
        )
        report = BatchReport(
            batch_id=self._config.batch_id,
            total_images=len(states),
            succeeded=sum(r.status == "success" for r in results),
            partial=sum(r.status == "partial" for r in results),
            failed=sum(r.status == "failed" for r in results),
            stages=self._config.stages,
            results=results,
            requested_concurrency=requested_concurrency,
            effective_concurrency=self._config.concurrency,
            concurrency_note=_concurrency_note(
                requested_concurrency, self._config.concurrency
            ),
        )
        logger.info(
            "pipeline batch finished",
            extra={
                "total_images": report.total_images,
                "succeeded": report.succeeded,
                "partial": report.partial,
                "failed": report.failed,
            },
        )
        cleaned = sorted(
            (s.cleaned for s in states if s.cleaned is not None), key=lambda c: c.index
        )
        return BatchOutcome(report=report, cleaned=cleaned)

    # ----------------------------------------------------------------- queue

    async def _run_queue(
        self,
        states: Sequence[_ImageState],
        handler: Callable[[_ImageState], Awaitable[None]],
        *,
        emit_page_ready: bool = False,
    ) -> None:
        ordered = _order_states_by_priority(states, self._config.priority_index)

        async def worker(state: _ImageState, _position: int) -> _ImageState:
            self._progress.item_started(state.task.index, state.task.filename)
            try:
                await handler(state)
            finally:
                state.bytes_memo = None
                self._progress.item_finished(
                    state.task.index, self._item_status(state)
                )
                if emit_page_ready:
                    has_cleaned = state.cleaned is not None
                    if state.cleaned is not None and state.cleaned.path is None:
                        self._progress.store_cleaned_page(
                            state.task.index, state.cleaned.read_bytes()
                        )
                    item_result = self._to_item_result(state)
                    state.final_item_result = item_result
                    self._progress.item_page_ready(
                        state.task.index,
                        item_result.model_dump(mode="json"),
                        has_cleaned=has_cleaned,
                    )
            return state

        processor: QueueProcessor[_ImageState, _ImageState] = QueueProcessor(
            concurrency=self._config.concurrency, continue_on_error=True
        )
        qwen_clean = self._config.stages.clean and is_qwen_inpainter(self._config.clean.model_key)
        outcomes = await processor.process(
            ordered,
            worker,
            cancellation_event=self._cancellation,
            per_task_timeout=QWEN_IMAGE_TIMEOUT_SECONDS if qwen_clean else PER_IMAGE_TIMEOUT_SECONDS,
        )
        for outcome in outcomes:
            if outcome.result is None:
                target = ordered[outcome.index]
                target.fail(
                    "queue", outcome.error or "Unexpected failure during batch processing."
                )
                target.final_item_result = None

    # ----------------------------------------------------------------- phases

    async def _timed_stage[T](
        self,
        state: _ImageState,
        stage: str,
        run: Callable[[], Awaitable[T]],
    ) -> T:
        started = time.perf_counter()
        try:
            return await run()
        finally:
            state.stage_timings[stage] = (
                state.stage_timings.get(stage, 0.0)
                + max(0.0, time.perf_counter() - started)
            )

    async def _run_gpu_stage[T](
        self,
        state: _ImageState,
        stage: StageName,
        use_gpu: bool,
        run: GpuStageRun[T],
    ) -> ExecutionOutcome[T]:
        """Run a GPU stage with the shared single GPU-OOM → CPU retry.

        Batch has no HTTP header channel: a fallback is reported by setting
        ``fell_back_to_cpu`` plus ``fallback_reason`` on the stage payload and
        emitting the batch-scoped ``batch.gpu_oom_fallback`` event."""
        self._progress.item_stage(state.task.index, state.task.filename, stage)
        effective_use_gpu = resolve_use_gpu(self._device, use_gpu)

        async def _execute() -> ExecutionOutcome[T]:
            return await self._timed_stage(
                state,
                stage,
                lambda: run_with_cpu_fallback(
                    lambda _device, stage_use_gpu: run(stage_use_gpu),
                    device=self._device,
                    use_gpu=effective_use_gpu,
                    stage=stage,
                ),
            )

        if effective_use_gpu and is_low_vram_gpu(self._device):
            async with self._gpu_lease:
                execution = await _execute()
        else:
            execution = await _execute()
        if execution.provider_status is not None:
            state.stage_provider_status[stage] = execution.provider_status.value
        if execution.active_providers:
            state.stage_active_providers[stage] = execution.active_providers
        if execution.fell_back_to_cpu:
            reason = execution.fallback_reason or GPU_OOM_FALLBACK_REASON
            state.fell_back_stages[stage] = reason
            logger.warning(
                "batch.gpu_oom_fallback"
                if reason == GPU_OOM_FALLBACK_REASON
                else "batch.cpu_fallback",
                extra={
                    "stage": stage,
                    "image_index": state.task.index,
                    "reason": reason,
                    "provider_status": (
                        execution.provider_status.value
                        if execution.provider_status is not None
                        else None
                    ),
                },
            )
        elif execution.provider_status is SessionProviderStatus.DEGRADED_GPU:
            logger.warning(
                "batch.gpu_provider_degraded",
                extra={
                    "stage": stage,
                    "image_index": state.task.index,
                    "active_providers": list(execution.active_providers),
                    "unavailable_providers": list(execution.unavailable_providers),
                },
            )
        return execution

    @staticmethod
    def _record_stage_output_state(
        state: _ImageState,
        stage: StageName,
        *,
        fallback_reason: str | None,
        provider_status: str | None,
        active_providers: tuple[str, ...],
    ) -> None:
        if fallback_reason is not None and stage not in state.fell_back_stages:
            state.fell_back_stages[stage] = fallback_reason
        if provider_status is not None and stage not in state.stage_provider_status:
            state.stage_provider_status[stage] = provider_status
        if active_providers and stage not in state.stage_active_providers:
            state.stage_active_providers[stage] = active_providers

    def _emit_stage_ready(
        self,
        state: _ImageState,
        stage: StageName,
        *,
        has_cleaned: bool = False,
    ) -> None:
        if has_cleaned and state.cleaned is not None and state.cleaned.path is None:
            self._progress.store_cleaned_page(
                state.task.index, state.cleaned.read_bytes()
            )
        item_result = self._to_item_result(state)
        self._progress.item_stage_ready(
            state.task.index,
            stage,
            item_result.model_dump(mode="json"),
            has_cleaned=has_cleaned,
        )

    def _item_status(self, state: _ImageState) -> ItemStatus:
        return resolve_item_status(
            state.successful_stages,
            self._config.selected_stage_count,
            bool(state.errors),
        )

    async def _single_pass(self, state: _ImageState) -> None:
        try:
            image = await stages.open_rgb_image(
                await asyncio.to_thread(state.read_bytes_once)
            )
        except InvalidImageError as exc:
            state.fail("input", str(exc))
            return
        try:
            await self._phase_one(state, image)
            await self._phase_two(state, image)
        finally:
            image.close()

    async def _phase_one(self, state: _ImageState, image: object | None = None) -> None:
        """Decode + detect + OCR. The decoded image is released at the end so a
        two-phase batch never holds every page in memory at once."""
        cfg = self._config
        owns_image = image is None
        if image is None:
            try:
                image = await stages.open_rgb_image(
                    await asyncio.to_thread(state.read_bytes_once)
                )
            except InvalidImageError as exc:
                state.fail("input", str(exc))
                return
        try:
            state.image_size = image.size
            if cfg.stages.detect:
                try:
                    execution = await self._run_gpu_stage(
                        state,
                        "detect",
                        cfg.gpu.detect,
                        lambda use_gpu: stages.run_detect_stage(
                            image=image,
                            has_gpu=use_gpu,
                            model_key=cfg.detect_model_key,
                            default_detection_model=cfg.default_detection_model,
                            bypass_cache="detect" in cfg.bypass_cache_stages,
                        ),
                    )
                    out = execution.result
                    self._record_stage_output_state(
                        state,
                        "detect",
                        fallback_reason=out.fallback_reason,
                        provider_status=out.provider_status,
                        active_providers=out.active_providers,
                    )
                    await asyncio.to_thread(enrich_regions_with_font_style, image, out.regions)
                    state.detected = out.regions
                    state.detect_payload = {
                        "regions_count": len(out.regions),
                        "model_used": out.model_used,
                        "image_width": image.width,
                        "image_height": image.height,
                        "detections": out.regions,
                    }
                    state.successful_stages += 1
                    self._emit_stage_ready(state, "detect")
                except Exception as exc:  # noqa: BLE001 — per-stage fault isolation
                    state.fail_from("detect", exc)

            if cfg.stages.ocr:
                if cfg.stages.detect and state.stage_failed("detect"):
                    state.fail("ocr", "Skipped OCR because detection failed for this image.")
                elif (
                    cfg.stages.detect
                    and not state.detected
                    and not is_hibi_global_model(cfg.ocr_model_key)
                ):
                    state.complete_without_work("ocr")
                else:
                    try:
                        async def run_ocr(use_gpu: bool) -> StageOutput[OCRRecord]:
                            return await stages.run_ocr_stage(
                                image=image,
                                image_bytes=await asyncio.to_thread(state.read_bytes_once),
                                source_language=cfg.source_language,
                                model_key=cfg.ocr_model_key,
                                has_gpu=use_gpu,
                                default_detection_model=cfg.default_detection_model,
                                seeds=stages.ocr_seeds_from_detections(
                                    state.detected, cfg.default_detection_model
                                ),
                                detector_already_ran=cfg.stages.detect,
                                cancellation_event=self._cancellation,
                                bypass_cache="ocr" in cfg.bypass_cache_stages,
                            )

                        execution = await self._run_gpu_stage(state, "ocr", cfg.gpu.ocr, run_ocr)
                        out = execution.result
                        self._record_stage_output_state(
                            state,
                            "ocr",
                            fallback_reason=out.fallback_reason,
                            provider_status=out.provider_status,
                            active_providers=out.active_providers,
                        )
                        state.ocr = out.regions
                        state.detected_languages = dict(out.detected_languages)
                        state.ocr_payload = {
                            "regions_count": len(out.regions),
                            "model_used": out.model_used,
                            "image_width": image.width,
                            "image_height": image.height,
                            "regions": out.regions,
                        }
                        state.successful_stages += 1
                        self._emit_stage_ready(state, "ocr")
                    except Exception as exc:  # noqa: BLE001 — per-stage fault isolation
                        state.fail_from("ocr", exc)
        finally:
            if owns_image and image is not None:
                image.close()

    def _uses_local_gpu_translation(self) -> bool:
        if self._config.gpu.translation is False:
            return False
        return is_low_vram_gpu(self._device) and is_local_translation_engine_key(
            self._config.translation_model_key or DEFAULT_TRANSLATION_MODEL
        )

    async def _phase_two(self, state: _ImageState, image: object | None = None) -> None:
        cfg = self._config
        if self._cancellation.is_set():
            return
        if cfg.stages.translation and cfg.stages.segment:
            if self._uses_local_gpu_translation() and state.ocr:
                await self._segment(state)
                if self._cancellation.is_set():
                    return
                await self._translate(state)
            else:
                await asyncio.gather(
                    self._translate(state),
                    self._segment(state),
                )
        else:
            if cfg.stages.translation:
                await self._translate(state)
            if self._cancellation.is_set():
                return
            if cfg.stages.segment:
                await self._segment(state)
        if self._cancellation.is_set():
            return
        if cfg.stages.clean:
            await self._clean(state, image)

    async def _translate(self, state: _ImageState) -> None:
        cfg = self._config
        if not state.ocr:
            if cfg.stages.ocr and state.ocr_finished_empty():
                state.complete_without_work("translation")
            else:
                state.fail("translation", "No OCR results to translate for this image.")
            return
        neighbor_context = (
            build_neighbor_image_translation_context(self._ocr_by_index, state.task.index)
            if cfg.llm_settings.neighbor_image_context_enabled
            else ""
        )
        self._progress.item_stage(state.task.index, state.task.filename, "translation")
        async def _execute_translation() -> StageOutput[TranslationRecord]:
            return await self._timed_stage(
                state,
                "translation",
                lambda: stages.run_translation_stage(
                    model_key=cfg.translation_model_key,
                    prefer_cpu=cfg.gpu.translation is False,
                    source_language=cfg.source_language,
                    target_language=cfg.target_language,
                    extra_context=cfg.extra_context,
                    settings=cfg.llm_settings,
                    ocr_regions=state.ocr,
                    custom_llm=cfg.custom_llm,
                    neighbor_context=neighbor_context,
                    region_source_languages=state.detected_languages,
                    bypass_cache="translation" in cfg.bypass_cache_stages,
                ),
            )

        try:
            if self._uses_local_gpu_translation():
                async with self._gpu_lease:
                    out = await _execute_translation()
            else:
                out = await _execute_translation()
        except Exception as exc:  # noqa: BLE001 — per-stage fault isolation
            state.fail_from("translation", exc)
            return
        state.translated = out.regions
        state.translation_payload = {
            "regions_count": len(out.regions),
            "model_used": out.model_used,
            "source_language": cfg.source_language,
            "target_language": cfg.target_language,
            "regions": out.regions,
        }
        state.successful_stages += 1
        self._emit_stage_ready(state, "translation")

    def _seed_source_finished_empty(self, state: _ImageState) -> bool:
        cfg = self._config
        if state.stage_failed("input"):
            return False
        if cfg.stages.ocr:
            return state.ocr_finished_empty()
        if cfg.stages.detect:
            return state.detect_payload is not None and not state.detected
        return False

    async def _segment(self, state: _ImageState) -> None:
        cfg = self._config
        seeds = _segment_seeds(state)
        if not seeds:
            if self._seed_source_finished_empty(state):
                state.complete_without_work("segment")
            else:
                state.fail("segment", "No regions to segment for this image.")
            return
        if cfg.gpu.segment and is_low_vram_gpu(self._device):
            await asyncio.to_thread(stages.release_inpainting_gpu_cache_if_loaded)
        try:
            async def run_segment(use_gpu: bool) -> StageOutput[SegmentRecord]:
                return await stages.run_segment_stage(
                    image_bytes=await asyncio.to_thread(state.read_bytes_once),
                    has_gpu=use_gpu,
                    model_key=cfg.segment_model_key,
                    seeds=seeds,
                    bypass_cache="segment" in cfg.bypass_cache_stages,
                )

            execution = await self._run_gpu_stage(
                state, "segment", cfg.gpu.segment, run_segment
            )
            out = execution.result
            self._record_stage_output_state(
                state,
                "segment",
                fallback_reason=out.fallback_reason,
                provider_status=out.provider_status,
                active_providers=out.active_providers,
            )
        except Exception as exc:  # noqa: BLE001 — per-stage fault isolation
            state.fail_from("segment", exc)
            return
        width, height = state.image_size or (None, None)
        state.segmented = out.regions
        state.segment_payload = {
            "regions_count": len(out.regions),
            "model_used": out.model_used,
            "image_width": width,
            "image_height": height,
            # The key is always present: null when the engine produced no mask.
            "regions": [
                {**record, "mask_base64": record.get("mask_base64")}
                for record in out.regions
            ],
        }
        state.successful_stages += 1
        self._emit_stage_ready(state, "segment")

    async def _clean(self, state: _ImageState, image: object | None = None) -> None:
        cfg = self._config
        if cfg.stages.detect and state.stage_failed("detect"):
            state.fail("clean", "Skipped clean because detection failed for this image.")
            return
        owns_image = image is None
        if image is None:
            try:
                image = await stages.open_rgb_image(
                    await asyncio.to_thread(state.read_bytes_once)
                )
            except InvalidImageError as exc:
                state.fail("clean", f"Invalid image for the clean stage: {exc}")
                return
        upstream_ran = (
            state.detect_payload is not None
            or state.ocr_payload is not None
            or "ocr" in state.completed_without_work
        )
        try:
            async def run_clean(use_gpu: bool) -> stages.CleanStageResult:
                if use_gpu and is_low_vram_gpu(self._device):
                    await asyncio.to_thread(stages.release_gpu_caches_for_clean)
                return await stages.run_clean_stage(
                    image=image,
                    has_gpu=use_gpu,
                    settings=cfg.clean,
                    regions_for_mask=_mask_source_records(state),
                    default_detection_model=cfg.default_detection_model,
                    bypass_cache="clean" in cfg.bypass_cache_stages,
                    allow_fallback_detect=not upstream_ran,
                )

            execution = await self._run_gpu_stage(
                state,
                "clean",
                cfg.gpu.clean,
                run_clean,
            )
            result = execution.result
            self._record_stage_output_state(
                state,
                "clean",
                fallback_reason=result.fallback_reason,
                provider_status=result.provider_status,
                active_providers=result.active_providers,
            )
        except Exception as exc:  # noqa: BLE001 — per-stage fault isolation
            state.fail_from("clean", exc)
            return
        finally:
            if owns_image and image is not None:
                image.close()
        output_file = (
            f"cleaned/{state.task.index:03d}-"
            f"{safe_output_filename(state.task.filename, state.task.index)}"
        )
        stored = await asyncio.to_thread(
            self._progress.store_cleaned_page, state.task.index, result.png
        )
        state.cleaned = CleanedImage(
            state.task.index,
            output_file,
            None if stored is not None else result.png,
            stored,
        )
        state.clean_payload = {
            "output_file": output_file,
            "model_used": result.model_used,
            "mask_dilation": cfg.clean.mask_dilation,
            "hd_strategy": result.hd_strategy,
            "hd_strategy_resize_limit": cfg.clean.hd_strategy_resize_limit,
            "hd_strategy_crop_margin": cfg.clean.hd_strategy_crop_margin,
            "hd_strategy_crop_trigger_size": cfg.clean.hd_strategy_crop_trigger_size,
        }
        state.successful_stages += 1
        self._emit_stage_ready(state, "clean", has_cleaned=state.cleaned is not None)

    # ----------------------------------------------------------------- report

    def _to_item_result(self, state: _ImageState) -> BatchItemResult:
        def with_fallback(
            stage: StageName, payload: StagePayload | None
        ) -> StagePayload | None:
            if payload is None:
                return None
            extra: StagePayload = {}
            provider_status = state.stage_provider_status.get(stage)
            if provider_status is not None:
                extra["provider_status"] = provider_status
            active_providers = state.stage_active_providers.get(stage)
            if active_providers:
                extra["active_providers"] = list(active_providers)
            reason = state.fell_back_stages.get(stage)
            if reason is not None:
                extra["fell_back_to_cpu"] = True
                extra["fallback_reason"] = reason
            if not extra:
                return payload
            return {**payload, **extra}

        stage_timings: dict[str, float] | None = None
        if state.stage_timings:
            stage_timings = {
                stage: round(seconds, 1)
                for stage, seconds in state.stage_timings.items()
            }

        return BatchItemResult(
            index=state.task.index,
            filename=state.task.filename,
            status=self._item_status(state),
            detect=with_fallback("detect", state.detect_payload),
            ocr=with_fallback("ocr", state.ocr_payload),
            translation=state.translation_payload,
            segment=with_fallback("segment", state.segment_payload),
            clean=with_fallback("clean", state.clean_payload),
            completed_without_work=list(state.completed_without_work),
            errors=state.errors,
            stage_timings=stage_timings,
        )
