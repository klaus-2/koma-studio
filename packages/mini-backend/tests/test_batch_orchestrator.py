from __future__ import annotations

import asyncio
import dataclasses
from unittest.mock import patch
from io import BytesIO
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
from typing import cast
import sys
import unittest
import zipfile

from PIL import Image

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error

IMPORT_ERROR: Exception | None = None
try:
    from core.device import DeviceInfo
    from pipelines import detection_seeds
    from pipelines.batch import archive as archive_module, orchestrator, stages
    from pipelines.batch.archive import REPORT_FILENAME, build_batch_archive
    from pipelines.batch.orchestrator import (
        BatchImageTask,
        BatchOrchestrator,
        BatchRunConfig,
        GpuFlags,
        build_neighbor_image_translation_context,
        resolve_item_status,
    )
    from pipelines.batch.records import DetectionRecord, OCRRecord, TranslationRecord
    from pipelines.batch.stages import (
        CleanSettings,
        CleanStageResult,
        LLMRequestSettings,
        StageOutput,
    )
    from models import execution as execution_module
    from schemas.pipeline_batch import BatchStageConfig
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)


def _run(coro):  # noqa: ANN001, ANN202
    return asyncio.run(coro)


def _spool(payload: bytes) -> Path:
    """Write to a temp file: BatchImageTask now carries a spooled path."""
    import tempfile

    handle = tempfile.NamedTemporaryFile(suffix=".img", delete=False)
    handle.write(payload)
    handle.close()
    return Path(handle.name)


def _png_bytes(color: tuple[int, int, int] = (255, 255, 255)) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", (8, 8), color).save(buffer, format="PNG")
    return buffer.getvalue()


def _ocr(region_id: str, text: str) -> "OCRRecord":
    return OCRRecord(
        id=region_id,
        bbox=[0, 0, 4, 4],
        text=text,
        score=0.9,
        source="model",
        detector_model_key="det",
        ocr_model_key="ocr",
    )


def _settings(*, neighbor: bool) -> "LLMRequestSettings":
    return cast(
        LLMRequestSettings,
        SimpleNamespace(
            extra_context="",
            translation_notes_enabled=False,
            neighbor_image_context_enabled=neighbor,
        ),
    )


def _config(*, neighbor: bool, clean: bool = True) -> "BatchRunConfig":
    return BatchRunConfig(
        stages=BatchStageConfig(
            detect=False, ocr=True, translation=True, segment=False, clean=clean
        ),
        source_language="ja",
        target_language="en",
        llm_settings=_settings(neighbor=neighbor),
        extra_context="",
        custom_llm=None,
        default_detection_model="det",
        concurrency=2,
        detect_model_key=None,
        ocr_model_key=None,
        translation_model_key=None,
        segment_model_key=None,
        clean=CleanSettings(None, 5, None, 960, 512, 512),
        gpu=GpuFlags(detect=False, ocr=False, segment=False, clean=False),
    )


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class BatchRecordsTests(unittest.TestCase):
    def test_resolve_item_status_matrix(self) -> None:
        self.assertEqual(resolve_item_status(3, 3, False), "success")
        self.assertEqual(resolve_item_status(3, 3, True), "partial")
        self.assertEqual(resolve_item_status(1, 3, False), "partial")
        self.assertEqual(resolve_item_status(0, 3, True), "failed")

    def test_clean_mask_excludes_identical_and_empty_translations(self) -> None:
        ocr = [_ocr("1", "Berlin"), _ocr("2", "08:30"), _ocr("3", "   "), _ocr("4", "Buch")]
        records = [{"id": region["id"], "bbox": region["bbox"]} for region in ocr]
        translated = [
            TranslationRecord(
                id=region["id"],
                source_text=region["text"].strip(),
                translated_text=region["text"].strip(),
                translation_notes=[],
                source="model",
                detector_model_key="det",
                ocr_model_key="ocr",
                translator_model_key="hy_mt3_1_8b",
            )
            for region in ocr
        ]
        self.assertEqual(
            orchestrator.filter_preserved_translation_regions(records, ocr, translated), []
        )
        translated[-1]["translated_text"] = "Book"
        self.assertEqual(
            orchestrator.filter_preserved_translation_regions(records, ocr, translated),
            [records[-1]],
        )

    def test_neighbor_context_truncates_and_skips_blank(self) -> None:
        ocr_by_index = {
            0: [_ocr("a", "x" * 500), _ocr("b", "y" * 500), _ocr("c", "   ")],
            2: [],
        }
        context = build_neighbor_image_translation_context(ocr_by_index, 1)
        self.assertTrue(context.startswith("Previous page context:\n- id=a text="))
        self.assertIn("[context truncated]", context)
        self.assertNotIn("Next page context", context)

    def test_build_batch_archive_round_trip(self) -> None:
        cleaned = [
            orchestrator.CleanedImage(0, "cleaned/000-a.png", b"png-a"),
            orchestrator.CleanedImage(1, "cleaned/001-b.jpg", b"jpg-b"),
        ]
        handle = build_batch_archive(cleaned, {"total_images": 2})
        try:
            with zipfile.ZipFile(handle) as archive:
                self.assertEqual(
                    sorted(archive.namelist()),
                    [REPORT_FILENAME, "cleaned/000-a.png", "cleaned/001-b.jpg"],
                )
                self.assertEqual(archive.read("cleaned/000-a.png"), b"png-a")
                self.assertEqual(archive.read("cleaned/001-b.jpg"), b"jpg-b")
                self.assertEqual(
                    archive.getinfo("cleaned/000-a.png").compress_type,
                    zipfile.ZIP_STORED,
                )
                self.assertEqual(
                    archive.getinfo("cleaned/001-b.jpg").compress_type,
                    zipfile.ZIP_STORED,
                )
                self.assertEqual(
                    archive.getinfo(REPORT_FILENAME).compress_type,
                    zipfile.ZIP_DEFLATED,
                )
        finally:
            handle.close()

    def test_batch_archive_compress_type_edge_cases_and_error_cleanup(self) -> None:
        for name in ("001.PNG", "dir/002.jxl", "003.HEIC", "004.heif"):
            self.assertEqual(archive_module._entry_compress_type(name), zipfile.ZIP_STORED)
        for name in (".png", "README", "notes.xml", "scan.bmp", "scan.tiff"):
            self.assertEqual(archive_module._entry_compress_type(name), zipfile.ZIP_DEFLATED)

        created: list[tempfile.SpooledTemporaryFile[bytes]] = []
        real_spool = tempfile.SpooledTemporaryFile

        def tracking_spool(*args: object, **kwargs: object) -> tempfile.SpooledTemporaryFile[bytes]:
            spool = real_spool(*args, **kwargs)
            created.append(spool)
            return spool

        with (
            patch("pipelines.batch.archive.tempfile.SpooledTemporaryFile", tracking_spool),
            self.assertRaises(TypeError),
        ):
            build_batch_archive([], {"bad": object()})

        self.assertEqual(len(created), 1)
        self.assertTrue(created[0].closed)

    def test_inference_worker_capacity_matches_the_pool(self) -> None:
        capacity = execution_module.get_inference_worker_capacity()
        self.assertGreaterEqual(capacity, 1)
        self.assertEqual(capacity, execution_module._MAX_WORKERS)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class BatchOrchestratorTests(unittest.TestCase):
    def test_orchestrator_runs_all_images_and_records_context(self) -> None:
        seen_contexts: dict[str, str] = {}

        async def fake_ocr(**kwargs: object):
            image_bytes = cast(bytes, kwargs["image_bytes"])
            return StageOutput(
                "ocr", [_ocr(f"r{len(image_bytes)}", f"text-{len(image_bytes)}")]
            )

        async def fake_translate(**kwargs: object):
            regions = cast(list, kwargs["ocr_regions"])
            seen_contexts[regions[0]["id"]] = cast(str, kwargs["neighbor_context"])
            return StageOutput(
                "mt",
                [
                    TranslationRecord(
                        id=r["id"],
                        source_text=r["text"],
                        translated_text="ok",
                        translation_notes=[],
                        source="model",
                        detector_model_key="",
                        ocr_model_key="ocr",
                        translator_model_key="mt",
                    )
                    for r in regions
                ],
            )

        async def fake_clean(**kwargs: object):
            _ = kwargs
            return CleanStageResult("no-op", b"\x89PNG", "resize")

        original_ocr = stages.run_ocr_stage
        original_translate = stages.run_translation_stage
        original_clean = stages.run_clean_stage
        stages.run_ocr_stage = fake_ocr
        stages.run_translation_stage = fake_translate
        stages.run_clean_stage = fake_clean
        try:
            png = _png_bytes()
            tasks = [
                BatchImageTask(0, "a.png", str(_spool(png))),
                BatchImageTask(1, "b.png", str(_spool(png + b"\x00"))),
                BatchImageTask(2, "broken.png", str(_spool(b"not-an-image"))),
            ]
            for neighbor in (False, True):
                seen_contexts.clear()
                outcome = _run(
                    BatchOrchestrator(_config(neighbor=neighbor), asyncio.Event()).run(tasks)
                )

                self.assertEqual(outcome.report.total_images, 3)
                self.assertEqual(outcome.report.succeeded, 2)
                self.assertEqual(outcome.report.failed, 1)
                self.assertEqual(
                    [getattr(r, "completed_without_work", None) for r in outcome.report.results[:2]],
                    [[], []],
                )
                self.assertEqual([c.index for c in outcome.cleaned], [0, 1])
                self.assertEqual(outcome.cleaned[0].output_file, "cleaned/000-a.png")
                broken = outcome.report.results[2]
                self.assertEqual(broken.status, "failed")
                self.assertEqual(broken.errors[0].stage, "input")

                if neighbor:
                    self.assertIn("Next page context", seen_contexts[f"r{len(png)}"])
                else:
                    self.assertTrue(all(c == "" for c in seen_contexts.values()))
        finally:
            stages.run_ocr_stage = original_ocr
            stages.run_translation_stage = original_translate
            stages.run_clean_stage = original_clean

    def _run_without_regions(self, *, neighbor: bool) -> tuple[object, list[str]]:
        calls: list[str] = []

        async def fake_ocr(**kwargs: object):
            _ = kwargs
            return StageOutput("ocr", [])

        async def fake_translate(**kwargs: object):
            _ = kwargs
            calls.append("translate")
            return StageOutput("mt", [])

        async def fake_segment(**kwargs: object):
            _ = kwargs
            calls.append("segment")
            return StageOutput("seg", [])

        async def fake_clean(**kwargs: object):
            _ = kwargs
            calls.append("clean")
            return CleanStageResult("no-op", b"\x89PNG", "resize")

        config = dataclasses.replace(
            _config(neighbor=neighbor),
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=True
            ),
        )
        original_ocr = stages.run_ocr_stage
        original_translate = stages.run_translation_stage
        original_segment = stages.run_segment_stage
        original_clean = stages.run_clean_stage
        stages.run_ocr_stage = fake_ocr
        stages.run_translation_stage = fake_translate
        stages.run_segment_stage = fake_segment
        stages.run_clean_stage = fake_clean
        try:
            tasks = [BatchImageTask(0, "art.png", str(_spool(_png_bytes())))]
            outcome = _run(BatchOrchestrator(config, asyncio.Event()).run(tasks))
        finally:
            stages.run_ocr_stage = original_ocr
            stages.run_translation_stage = original_translate
            stages.run_segment_stage = original_segment
            stages.run_clean_stage = original_clean
        return outcome, calls

    def test_zero_detection_page_completes_every_stage_without_errors(self) -> None:
        calls: list[str] = []
        clean_kwargs: list[dict[str, object]] = []

        async def fake_detect(**kwargs: object):
            _ = kwargs
            return StageOutput("det", [])

        async def fake_ocr(**kwargs: object):
            _ = kwargs
            calls.append("ocr")
            return StageOutput("ocr", [])

        async def fake_translate(**kwargs: object):
            _ = kwargs
            calls.append("translate")
            return StageOutput("mt", [])

        async def fake_segment(**kwargs: object):
            _ = kwargs
            calls.append("segment")
            return StageOutput("seg", [])

        async def fake_clean(**kwargs: object):
            calls.append("clean")
            clean_kwargs.append(dict(kwargs))
            return CleanStageResult("no-op", b"\x89PNG", "resize")

        config = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=True, ocr=True, translation=True, segment=True, clean=True
            ),
        )
        originals = (
            stages.run_detect_stage,
            stages.run_ocr_stage,
            stages.run_translation_stage,
            stages.run_segment_stage,
            stages.run_clean_stage,
        )
        (
            stages.run_detect_stage,
            stages.run_ocr_stage,
            stages.run_translation_stage,
            stages.run_segment_stage,
            stages.run_clean_stage,
        ) = (fake_detect, fake_ocr, fake_translate, fake_segment, fake_clean)
        try:
            tasks = [BatchImageTask(0, "splash.png", str(_spool(_png_bytes())))]
            outcome = _run(BatchOrchestrator(config, asyncio.Event()).run(tasks))
        finally:
            (
                stages.run_detect_stage,
                stages.run_ocr_stage,
                stages.run_translation_stage,
                stages.run_segment_stage,
                stages.run_clean_stage,
            ) = originals

        result = outcome.report.results[0]
        self.assertEqual(result.status, "success")
        self.assertEqual(result.errors, [])
        self.assertEqual(
            result.completed_without_work,
            ["ocr", "translation", "segment"],
        )
        self.assertEqual(calls, ["clean"])
        self.assertEqual(len(clean_kwargs), 1)
        self.assertIs(clean_kwargs[0].get("allow_fallback_detect"), False)
        self.assertEqual(list(clean_kwargs[0].get("regions_for_mask", ())), [])
        self.assertEqual(len(outcome.cleaned), 1)
        self.assertIsNotNone(result.clean)
        assert result.clean is not None
        self.assertIn("output_file", result.clean)
        self.assertEqual(outcome.report.succeeded, 1)
        self.assertEqual(outcome.report.partial, 0)

    def test_run_clean_stage_skips_fallback_detect_when_disallowed(self) -> None:
        detect_called = False

        async def _unexpected_detect(*args: object, **kwargs: object):
            nonlocal detect_called
            detect_called = True
            return []

        image = Image.new("RGB", (16, 16), (255, 255, 255))
        orig_detect_plain = stages._detect_plain
        stages._detect_plain = _unexpected_detect
        try:
            result = _run(
                stages.run_clean_stage(
                    image=image,
                    has_gpu=False,
                    settings=_config(neighbor=False).clean,
                    regions_for_mask=[],
                    default_detection_model="det",
                    allow_fallback_detect=False,
                )
            )
        finally:
            stages._detect_plain = orig_detect_plain

        self.assertFalse(detect_called)
        self.assertEqual(result.model_used, "no-op")
        self.assertTrue(result.png.startswith(b"\x89PNG"))

    def test_page_without_regions_completes_stages_without_work(self) -> None:
        outcome, calls = self._run_without_regions(neighbor=False)

        result = outcome.report.results[0]
        self.assertEqual(result.status, "success")
        self.assertEqual(result.errors, [])
        self.assertEqual(
            getattr(result, "completed_without_work", None), ["translation", "segment"]
        )
        self.assertEqual(outcome.report.succeeded, 1)
        self.assertEqual(outcome.report.failed, 0)
        self.assertEqual(outcome.report.partial, 0)
        self.assertNotIn("translate", calls)
        self.assertNotIn("segment", calls)
        self.assertIn("clean", calls)

    def test_page_without_regions_completes_stages_without_work_in_two_phase(self) -> None:
        outcome, _calls = self._run_without_regions(neighbor=True)

        result = outcome.report.results[0]
        self.assertEqual(result.status, "success")
        self.assertEqual(result.errors, [])
        self.assertEqual(
            getattr(result, "completed_without_work", None), ["translation", "segment"]
        )

    def test_ocr_exception_still_fails_downstream_stages(self) -> None:
        async def failing_ocr(**kwargs: object):
            _ = kwargs
            raise RuntimeError("ocr engine unavailable")

        config = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=False
            ),
        )
        original_ocr = stages.run_ocr_stage
        stages.run_ocr_stage = failing_ocr
        try:
            tasks = [BatchImageTask(0, "a.png", str(_spool(_png_bytes())))]
            outcome = _run(BatchOrchestrator(config, asyncio.Event()).run(tasks))
        finally:
            stages.run_ocr_stage = original_ocr

        result = outcome.report.results[0]
        self.assertNotEqual(result.status, "success")
        self.assertEqual(
            [(e.stage, e.message) for e in result.errors][:1],
            [("ocr", "ocr failed: ocr engine unavailable")],
        )
        self.assertEqual(getattr(result, "completed_without_work", []), [])
        self.assertIn("translation", [e.stage for e in result.errors])
        self.assertIn("segment", [e.stage for e in result.errors])

    def test_invalid_image_stays_failed(self) -> None:
        config = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=True
            ),
        )
        tasks = [BatchImageTask(0, "broken.png", str(_spool(b"not-an-image")))]

        outcome = _run(BatchOrchestrator(config, asyncio.Event()).run(tasks))

        result = outcome.report.results[0]
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.errors[0].stage, "input")
        self.assertEqual(outcome.report.failed, 1)

    def test_detector_output_with_no_usable_bbox_fails_instead_of_passing_through(self) -> None:
        config = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=False
            ),
        )
        unusable = SimpleNamespace(bbox=None, source="model", model_key="det")

        class DetectorWithUnusableOutput:
            async def detect(self, image: object) -> list[object]:
                return [unusable]

        fake_translate_calls: list[str] = []

        async def fake_translate(**kwargs: object):
            _ = kwargs
            fake_translate_calls.append("translate")
            return StageOutput("mt", [])

        with (
            patch.object(detection_seeds, "get_detector", return_value=DetectorWithUnusableOutput()),
            patch.object(stages, "run_translation_stage", fake_translate),
        ):
            tasks = [BatchImageTask(0, "a.png", str(_spool(_png_bytes())))]
            outcome = _run(BatchOrchestrator(config, asyncio.Event()).run(tasks))

        result = outcome.report.results[0]
        self.assertNotEqual(result.status, "success")
        self.assertIn("ocr", [error.stage for error in result.errors])
        self.assertEqual(getattr(result, "completed_without_work", []), [])
        self.assertNotIn("translate", fake_translate_calls)

    def test_gpu_oom_falls_back_to_cpu_and_flags_payload(self) -> None:
        calls: list[bool] = []

        async def fake_detect(**kwargs: object):
            has_gpu = cast(bool, kwargs["has_gpu"])
            calls.append(has_gpu)
            if has_gpu:
                raise MemoryError("CUDA error: out of memory")
            return StageOutput("det-cpu", [])

        cuda_device = DeviceInfo(
            name="Test CUDA GPU",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            acceleration_profile="nvidia-cuda",
            fallback_reason=None,
            torch_gpu_available=True,
            onnx_gpu_available=True,
            active_profile="nvidia-cuda",
        )
        png = _png_bytes()
        tasks = [BatchImageTask(0, "a.png", str(_spool(png)))]
        config = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=True, ocr=False, translation=False, segment=False, clean=False
            ),
            gpu=GpuFlags(detect=True, ocr=False, segment=False, clean=False),
        )
        with (
            patch.object(orchestrator, "get_device_info", return_value=cuda_device),
            patch.object(stages, "run_detect_stage", fake_detect),
            self.assertLogs("pipelines.batch.orchestrator", level="WARNING") as logs,
        ):
            outcome = _run(BatchOrchestrator(config, asyncio.Event()).run(tasks))

        result = outcome.report.results[0]
        self.assertEqual(result.status, "success")
        detect_payload = result.detect
        self.assertIsNotNone(detect_payload)
        self.assertIs(detect_payload.get("fell_back_to_cpu"), True)
        self.assertEqual(detect_payload.get("fallback_reason"), "gpu_oom_to_cpu")
        self.assertTrue(
            any("batch.gpu_oom_fallback" in message for message in logs.output)
        )
        self.assertEqual(calls, [True, False])

    def test_stage_timings_populated_on_success_and_absent_without_stages(self) -> None:
        async def fake_ocr(**kwargs: object):
            _ = kwargs
            return StageOutput("ocr", [_ocr("r0", "text")])

        async def fake_translate(**kwargs: object):
            regions = cast(list, kwargs["ocr_regions"])
            return StageOutput(
                "mt",
                [
                    TranslationRecord(
                        id=r["id"],
                        source_text=r["text"],
                        translated_text="ok",
                        translation_notes=[],
                        source="model",
                        detector_model_key="",
                        ocr_model_key="ocr",
                        translator_model_key="mt",
                    )
                    for r in regions
                ],
            )

        async def fake_clean(**kwargs: object):
            _ = kwargs
            return CleanStageResult("no-op", b"\x89PNG", "resize")

        original_ocr = stages.run_ocr_stage
        original_translate = stages.run_translation_stage
        original_clean = stages.run_clean_stage
        stages.run_ocr_stage = fake_ocr
        stages.run_translation_stage = fake_translate
        stages.run_clean_stage = fake_clean
        try:
            png = _png_bytes()
            tasks = [
                BatchImageTask(0, "a.png", str(_spool(png))),
                BatchImageTask(1, "broken.png", str(_spool(b"not-an-image"))),
            ]
            outcome = _run(
                BatchOrchestrator(_config(neighbor=False), asyncio.Event()).run(tasks)
            )
        finally:
            stages.run_ocr_stage = original_ocr
            stages.run_translation_stage = original_translate
            stages.run_clean_stage = original_clean

        success = outcome.report.results[0]
        self.assertEqual(success.status, "success")
        self.assertIsNotNone(success.stage_timings)
        timings = success.stage_timings or {}
        self.assertEqual(set(timings), {"ocr", "translation", "clean"})
        for seconds in timings.values():
            self.assertGreaterEqual(seconds, 0.0)
        wire = outcome.report.model_dump(mode="json")
        self.assertIn("stage_timings", wire["results"][0])
        broken = outcome.report.results[1]
        self.assertEqual(broken.status, "failed")
        self.assertIsNone(broken.stage_timings)


class GpuLeaseBehaviorTests(unittest.TestCase):
    def test_stage_execution_holds_gpu_memory_lease(self) -> None:
        from core.device import (
            acquire_gpu_memory_lease,
            active_gpu_memory_leases,
            release_gpu_memory,
            release_gpu_memory_lease,
        )
        from models.execution import run_inference

        observed_during: list[int] = []
        observed_idle: list[int] = []

        def fake_gpu_operation() -> str:
            observed_during.append(active_gpu_memory_leases())
            release_gpu_memory()
            observed_during.append(active_gpu_memory_leases())
            return "ok"

        result = _run(run_inference(fake_gpu_operation))
        self.assertEqual(result, "ok")
        observed_idle.append(active_gpu_memory_leases())
        self.assertTrue(
            all(count >= 1 for count in observed_during),
            f"lease must be held during the operation; observed {observed_during}",
        )
        self.assertEqual(observed_idle, [0], "lease must drop after completion")


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class LowVramStageEvictionTests(unittest.TestCase):
    def _run_clean_only(self, vram_gb: float) -> list[str]:
        calls: list[str] = []
        original_release = stages.release_gpu_caches_for_clean
        original_clean = stages.run_clean_stage

        def fake_release() -> None:
            calls.append("release")

        async def fake_clean(**_kwargs: object) -> CleanStageResult:
            calls.append("clean")
            return CleanStageResult("lama_manga", _png_bytes(), "crop")

        fake_device = SimpleNamespace(
            name="Test GPU",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=vram_gb,
            acceleration_profile="nvidia-cuda",
            fallback_reason=None,
            supported_model_families=("inpainting",),
        )
        cfg = BatchRunConfig(
            stages=BatchStageConfig(
                detect=False, ocr=False, translation=False, segment=False, clean=True
            ),
            source_language="ja",
            target_language="en",
            llm_settings=_settings(neighbor=False),
            extra_context="",
            custom_llm=None,
            default_detection_model="det",
            concurrency=1,
            detect_model_key=None,
            ocr_model_key=None,
            translation_model_key=None,
            segment_model_key=None,
            clean=CleanSettings("lama_manga", 5, None, 960, 192, 512),
            gpu=GpuFlags(detect=True, ocr=True, segment=True, clean=True),
        )
        stages.release_gpu_caches_for_clean = fake_release
        stages.run_clean_stage = fake_clean
        try:
            with patch.object(orchestrator, "get_device_info", return_value=fake_device):
                _run(
                    BatchOrchestrator(cfg, asyncio.Event()).run(
                        [BatchImageTask(0, "p.png", str(_spool(_png_bytes())))]
                    )
                )
        finally:
            stages.release_gpu_caches_for_clean = original_release
            stages.run_clean_stage = original_clean
        return calls

    def test_low_vram_gpu_evicts_other_caches_before_clean(self) -> None:
        self.assertEqual(self._run_clean_only(4.0), ["release", "clean"])

    def test_high_vram_gpu_skips_cache_eviction_before_clean(self) -> None:
        self.assertEqual(self._run_clean_only(24.0), ["clean"])

    def test_fork_join_overlaps_translation_and_segment_and_skips_empty_in_clean(self) -> None:
        both_entered = asyncio.Event()
        entered: set[str] = set()
        seen_clean_ids: list[str] = []

        async def fake_ocr(**kwargs: object):
            _ = kwargs
            return StageOutput("ocr", [_ocr("r1", "こんにちは"), _ocr("r2", "!?")])

        async def fake_translate(**kwargs: object):
            _ = kwargs
            entered.add("translate")
            if entered == {"translate", "segment"}:
                both_entered.set()
            await asyncio.wait_for(both_entered.wait(), timeout=2.0)
            return StageOutput(
                "mt",
                [
                    TranslationRecord(
                        id="r1",
                        source_text="こんにちは",
                        translated_text="Hello",
                        translation_notes=[],
                        source="model",
                        detector_model_key="",
                        ocr_model_key="ocr",
                        translator_model_key="mt",
                    ),
                    TranslationRecord(
                        id="r2",
                        source_text="!?",
                        translated_text="!?",
                        translation_notes=[],
                        source="model",
                        detector_model_key="",
                        ocr_model_key="ocr",
                        translator_model_key="mt",
                    ),
                ],
            )

        async def fake_segment(**kwargs: object):
            seeds = cast(list, kwargs["seeds"])
            entered.add("segment")
            if entered == {"translate", "segment"}:
                both_entered.set()
            await asyncio.wait_for(both_entered.wait(), timeout=2.0)
            return StageOutput(
                "seg",
                [
                    {
                        "id": s["id"],
                        "bbox": s["bbox"],
                        "segment_boxes": [s["bbox"]],
                        "merged_boxes": [s["bbox"]],
                        "source": "model",
                        "detector_model_key": "det",
                        "ocr_model_key": "ocr",
                        "translator_model_key": "mt",
                        "segment_model_key": "seg",
                        "mask_base64": None,
                    }
                    for s in seeds
                ],
            )

        async def fake_clean(**kwargs: object):
            regions = cast(list, kwargs["regions_for_mask"])
            seen_clean_ids.extend(str(r["id"]) for r in regions)
            return CleanStageResult("no-op", b"\x89PNG", "resize")

        cfg = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=True
            ),
        )
        orig_ocr = stages.run_ocr_stage
        orig_tr = stages.run_translation_stage
        orig_seg = stages.run_segment_stage
        orig_clean = stages.run_clean_stage
        stages.run_ocr_stage = fake_ocr
        stages.run_translation_stage = fake_translate
        stages.run_segment_stage = fake_segment
        stages.run_clean_stage = fake_clean
        try:
            outcome = _run(
                BatchOrchestrator(cfg, asyncio.Event()).run(
                    [BatchImageTask(0, "p.png", str(_spool(_png_bytes())))]
                )
            )
        finally:
            stages.run_ocr_stage = orig_ocr
            stages.run_translation_stage = orig_tr
            stages.run_segment_stage = orig_seg
            stages.run_clean_stage = orig_clean

        self.assertEqual(outcome.report.succeeded, 1)
        self.assertEqual(seen_clean_ids, ["r1"])

    def test_fork_join_cancellation_skips_clean(self) -> None:
        cancel = asyncio.Event()
        clean_called = False

        async def fake_ocr(**kwargs: object):
            _ = kwargs
            return StageOutput("ocr", [_ocr("r1", "hi")])

        async def fake_translate(**kwargs: object):
            _ = kwargs
            cancel.set()
            return StageOutput("mt", [])

        async def fake_segment(**kwargs: object):
            _ = kwargs
            return StageOutput("seg", [])

        async def fake_clean(**kwargs: object):
            nonlocal clean_called
            _ = kwargs
            clean_called = True
            return CleanStageResult("no-op", b"\x89PNG", "resize")

        cfg = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=True
            ),
        )
        orig_ocr = stages.run_ocr_stage
        orig_tr = stages.run_translation_stage
        orig_seg = stages.run_segment_stage
        orig_clean = stages.run_clean_stage
        stages.run_ocr_stage = fake_ocr
        stages.run_translation_stage = fake_translate
        stages.run_segment_stage = fake_segment
        stages.run_clean_stage = fake_clean
        try:
            _run(
                BatchOrchestrator(cfg, cancel).run(
                    [BatchImageTask(0, "p.png", str(_spool(_png_bytes())))]
                )
            )
        finally:
            stages.run_ocr_stage = orig_ocr
            stages.run_translation_stage = orig_tr
            stages.run_segment_stage = orig_seg
            stages.run_clean_stage = orig_clean

        self.assertFalse(clean_called)

    def test_low_vram_local_translation_runs_sequentially_after_segment(self) -> None:
        from pipelines.batch import orchestrator as orch_mod

        events: list[str] = []

        async def fake_ocr(**kwargs: object):
            _ = kwargs
            return StageOutput("ocr", [_ocr("r1", "hi")])

        async def fake_segment(**kwargs: object):
            _ = kwargs
            events.append("segment:start")
            await asyncio.sleep(0.02)
            events.append("segment:end")
            return StageOutput("seg", [])

        async def fake_translate(**kwargs: object):
            _ = kwargs
            events.append("translate:start")
            await asyncio.sleep(0.01)
            events.append("translate:end")
            return StageOutput("hy_mt3_1_8b", [])

        cfg = dataclasses.replace(
            _config(neighbor=False),
            translation_model_key="hy_mt3_1_8b",
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=True, segment=True, clean=False
            ),
        )
        orig_ocr = stages.run_ocr_stage
        orig_tr = stages.run_translation_stage
        orig_seg = stages.run_segment_stage
        orig_low_vram = orch_mod.is_low_vram_gpu
        stages.run_ocr_stage = fake_ocr
        stages.run_translation_stage = fake_translate
        stages.run_segment_stage = fake_segment
        orch_mod.is_low_vram_gpu = lambda _device: True
        try:
            _run(
                BatchOrchestrator(cfg, asyncio.Event()).run(
                    [BatchImageTask(0, "p.png", str(_spool(_png_bytes())))]
                )
            )
        finally:
            stages.run_ocr_stage = orig_ocr
            stages.run_translation_stage = orig_tr
            stages.run_segment_stage = orig_seg
            orch_mod.is_low_vram_gpu = orig_low_vram

        self.assertEqual(
            events,
            ["segment:start", "segment:end", "translate:start", "translate:end"],
        )

    def test_detect_image_hash_and_pipeline_eviction_imports(self) -> None:
        from PIL import Image
        import routers.pipeline as pipeline_router

        digest = stages._detect_image_hash(Image.new("RGB", (4, 4), (1, 2, 3)))
        self.assertIsInstance(digest, str)
        self.assertGreater(len(digest), 0)
        self.assertTrue(callable(getattr(pipeline_router, "should_evict_gpu_caches", None)))

    def test_parallel_pages_do_not_mix_fallback_reasons_or_provider_status(self) -> None:
        from models import onnx_utils

        class CpuOnlySession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        entered = asyncio.Event()
        both_in = 0
        calls_by_page: dict[str, list[bool]] = {"oom": [], "silent": []}

        async def fake_detect(**kwargs: object) -> StageOutput[DetectionRecord]:
            nonlocal both_in
            image = kwargs["image"]
            has_gpu = cast(bool, kwargs["has_gpu"])
            # Distinguish the two pages by pixel color: (10, 0, 0) vs (20, 0, 0).
            tag = "oom" if image.getpixel((0, 0))[0] == 10 else "silent"
            calls_by_page[tag].append(has_gpu)
            if has_gpu:
                both_in += 1
                if both_in == 2:
                    entered.set()
                await asyncio.wait_for(entered.wait(), timeout=2.0)
            if tag == "oom":
                if has_gpu:
                    raise MemoryError("CUDA out of memory")
                return StageOutput("det-cpu", [])
            session = onnx_utils.create_session_with_trt_fallback(
                "det.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: CpuOnlySession(),
            )
            session.run(None, {})
            return StageOutput("det-silent", [])

        fake_device = SimpleNamespace(
            name="Test GPU",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            acceleration_profile="nvidia-cuda",
            fallback_reason=None,
            supported_model_families=("detection",),
        )
        cfg = dataclasses.replace(
            _config(neighbor=False),
            concurrency=2,
            stages=BatchStageConfig(
                detect=True, ocr=False, translation=False, segment=False, clean=False
            ),
            gpu=GpuFlags(detect=True, ocr=False, segment=False, clean=False),
        )
        p0 = _png_bytes(color=(10, 0, 0))
        p1 = _png_bytes(color=(20, 0, 0))
        tasks = [
            BatchImageTask(0, "p0.png", str(_spool(p0))),
            BatchImageTask(1, "p1.png", str(_spool(p1))),
        ]
        with (
            patch.object(orchestrator, "get_device_info", return_value=fake_device),
            patch.object(stages, "run_detect_stage", fake_detect),
        ):
            outcome = _run(BatchOrchestrator(cfg, asyncio.Event()).run(tasks))

        r0, r1 = outcome.report.results[0], outcome.report.results[1]
        self.assertEqual(r0.status, "success")
        self.assertEqual(r1.status, "success")
        assert r0.detect is not None and r1.detect is not None
        self.assertIs(r0.detect.get("fell_back_to_cpu"), True)
        self.assertEqual(r0.detect.get("fallback_reason"), "gpu_oom_to_cpu")
        self.assertIs(r1.detect.get("fell_back_to_cpu"), True)
        self.assertEqual(r1.detect.get("fallback_reason"), "onnx_ep_fallback_to_cpu")
        self.assertEqual(r1.detect.get("provider_status"), "fallback_to_cpu")
        self.assertEqual(r1.detect.get("active_providers"), ["CPUExecutionProvider"])
        self.assertEqual(calls_by_page["oom"], [True, False])
        self.assertEqual(calls_by_page["silent"], [True])

    def test_trt_degradation_and_next_stage_stays_accelerated_after_stage_fallback(self) -> None:
        from models import onnx_utils

        class CudaSession:
            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        detect_calls: list[bool] = []
        ocr_calls: list[bool] = []

        async def fake_detect(**kwargs: object) -> StageOutput[DetectionRecord]:
            has_gpu = cast(bool, kwargs["has_gpu"])
            detect_calls.append(has_gpu)
            if has_gpu:
                raise MemoryError("CUDA out of memory")
            return StageOutput(
                "det-cpu",
                [
                    DetectionRecord(
                        id="d1",
                        bbox=[0, 0, 4, 4],
                        score=0.95,
                        label="text",
                        source="model",
                        model_key="det-cpu",
                    )
                ],
            )

        async def fake_ocr(**kwargs: object) -> StageOutput[OCRRecord]:
            has_gpu = cast(bool, kwargs["has_gpu"])
            ocr_calls.append(has_gpu)
            session = onnx_utils.create_session_with_trt_fallback(
                "ocr.onnx",
                ["TensorrtExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: CudaSession(),
            )
            session.run(None, {})
            return StageOutput("ocr-gpu", [_ocr("d1", "hello")])

        fake_device = SimpleNamespace(
            name="Test GPU",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            acceleration_profile="nvidia-cuda",
            fallback_reason=None,
            supported_model_families=("detection", "ocr"),
        )
        cfg = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=True, ocr=True, translation=False, segment=False, clean=False
            ),
            gpu=GpuFlags(detect=True, ocr=True, segment=False, clean=False),
        )
        tasks = [BatchImageTask(0, "p0.png", str(_spool(_png_bytes())))]
        with (
            patch.object(orchestrator, "get_device_info", return_value=fake_device),
            patch.object(stages, "run_detect_stage", fake_detect),
            patch.object(stages, "run_ocr_stage", fake_ocr),
        ):
            outcome = _run(BatchOrchestrator(cfg, asyncio.Event()).run(tasks))

        res = outcome.report.results[0]
        self.assertEqual(res.status, "success")
        assert res.detect is not None and res.ocr is not None
        # Detect fell back to CPU on OOM
        self.assertEqual(detect_calls, [True, False])
        self.assertIs(res.detect.get("fell_back_to_cpu"), True)
        self.assertEqual(res.detect.get("fallback_reason"), "gpu_oom_to_cpu")
        # Next stage (OCR) still ran accelerated on GPU (degraded TRT -> CUDA, NOT CPU fallback)
        self.assertEqual(ocr_calls, [True])
        self.assertNotIn("fell_back_to_cpu", res.ocr)
        self.assertEqual(res.ocr.get("provider_status"), "degraded_gpu")
        self.assertEqual(
            res.ocr.get("active_providers"),
            ["CUDAExecutionProvider", "CPUExecutionProvider"],
        )

    def test_global_cpu_profile_ignores_batch_gpu_request_on_ram_oom(self) -> None:
        """P0-3: With global CPU profile (has_gpu=False) and batch requesting GPU,
        _run_gpu_stage must run once with has_gpu=False, preserve MemoryError, and
        never release caches or report gpu_oom_to_cpu."""
        detect_calls: list[bool] = []
        releasers: list[str] = []

        async def fake_detect(**kwargs: object) -> StageOutput[DetectionRecord]:
            detect_calls.append(cast(bool, kwargs["has_gpu"]))
            raise MemoryError("host RAM exhausted")

        cpu_device = SimpleNamespace(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="cpu",
            fallback_reason=None,
            supported_model_families=("detection",),
        )
        cfg = dataclasses.replace(
            _config(neighbor=False),
            stages=BatchStageConfig(
                detect=True, ocr=False, translation=False, segment=False, clean=False
            ),
            gpu=GpuFlags(detect=True, ocr=False, segment=False, clean=False),
        )
        tasks = [BatchImageTask(0, "p0.png", str(_spool(_png_bytes())))]
        from services import device_fallback

        with (
            patch.object(orchestrator, "get_device_info", return_value=cpu_device),
            patch.object(stages, "run_detect_stage", fake_detect),
            patch.object(
                device_fallback,
                "run_oom_transition_releasers",
                side_effect=lambda: releasers.append("oom"),
            ),
        ):
            outcome = _run(BatchOrchestrator(cfg, asyncio.Event()).run(tasks))

        res = outcome.report.results[0]
        self.assertEqual(res.status, "failed")
        self.assertEqual(detect_calls, [False])
        self.assertEqual(releasers, [])
        self.assertEqual(len(res.errors), 1)
        self.assertIn("host RAM exhausted", res.errors[0].message)

    def test_hibi_global_recovers_empty_detect_through_translation_segment_and_clean_on_two_pages(
        self,
    ) -> None:
        from models.ocr.hibi_geometry import HibiLine
        from pipelines.ocr_stage import CachedOcrResult

        # Page 0: free-text page (non-blank); Page 1: blank white page.
        page0_img = Image.new("RGB", (320, 240), (255, 255, 255))
        page0_img.paste((25, 25, 25), (30, 40, 180, 90))
        buf0 = BytesIO()
        page0_img.save(buf0, format="PNG")
        page0_bytes = buf0.getvalue()

        page1_img = Image.new("RGB", (200, 180), (255, 255, 255))
        buf1 = BytesIO()
        page1_img.save(buf1, format="PNG")
        page1_bytes = buf1.getvalue()

        detect_calls = 0
        seen_translate_langs: list[dict[str, str]] = []
        seen_segment_seeds: list[list[dict[str, object]]] = []
        seen_clean_regions: list[list[dict[str, object]]] = []

        async def fake_detect(**kwargs: object) -> StageOutput[DetectionRecord]:
            nonlocal detect_calls
            _ = kwargs
            detect_calls += 1
            return StageOutput("det", [])

        async def fake_structured_lines(
            image: Image.Image, *, language: str = "auto", cancellation_event: object = None
        ) -> list[HibiLine]:
            _ = language, cancellation_event
            if image.size == (320, 240):
                return [
                    HibiLine("Não acredito", (30, 40, 160, 62)),
                    HibiLine("que funcionou!", (32, 64, 178, 86)),
                ]
            return []

        async def fake_run_cached_ocr(request: object, **_kwargs: object) -> CachedOcrResult:
            seeds = getattr(request, "seeds")
            records = tuple(
                OCRRecord(
                    id=seed["id"],
                    bbox=list(seed["bbox"]),
                    text="Não acredito que funcionou!",
                    score=0.95,
                    source=seed["source"],
                    detector_model_key=seed["detector_model_key"],
                    ocr_model_key="paddleocr_latin_v5",
                )
                for seed in seeds
            )
            return CachedOcrResult(
                engine_key="hibi_global",
                records=records,
                detected_languages={seed["id"]: "pt-br" for seed in seeds},
            )

        async def fake_translate(**kwargs: object) -> StageOutput[TranslationRecord]:
            regions = cast(list[OCRRecord], kwargs["ocr_regions"])
            seen_translate_langs.append(dict(cast(dict[str, str], kwargs.get("region_source_languages") or {})))
            return StageOutput(
                "m2m100_1_2b_ct2",
                [
                    TranslationRecord(
                        id=r["id"],
                        source_text=r["text"],
                        translated_text="I cannot believe it worked!",
                        translation_notes=[],
                        source="model",
                        detector_model_key=r["detector_model_key"],
                        ocr_model_key=r["ocr_model_key"],
                        translator_model_key="m2m100_1_2b_ct2",
                    )
                    for r in regions
                ],
            )

        async def fake_segment(**kwargs: object) -> StageOutput[object]:
            seeds = list(cast(list[dict[str, object]], kwargs["seeds"]))
            seen_segment_seeds.append(seeds)
            return StageOutput(
                "ctd_text_seg",
                [
                    {
                        "id": s["id"],
                        "bbox": list(cast(list[int], s["bbox"])),
                        "segment_boxes": [list(cast(list[int], s["bbox"]))],
                        "merged_boxes": [list(cast(list[int], s["bbox"]))],
                        "source": s["source"],
                        "detector_model_key": s["detector_model_key"],
                        "ocr_model_key": s["ocr_model_key"],
                        "translator_model_key": s["translator_model_key"],
                        "segment_model_key": "ctd_text_seg",
                        "mask_base64": None,
                    }
                    for s in seeds
                ],
            )

        async def fake_clean(**kwargs: object) -> CleanStageResult:
            regions = [dict(r) for r in cast(list[dict[str, object]], kwargs["regions_for_mask"])]
            seen_clean_regions.append(regions)
            return CleanStageResult(
                "lama_manga" if regions else "no-op",
                b"\x89PNG\r\n\x1a\n",
                "resize",
            )

        cfg = dataclasses.replace(
            _config(neighbor=False, clean=True),
            source_language="auto",
            ocr_model_key="hibi_global",
            concurrency=1,
            stages=BatchStageConfig(
                detect=True, ocr=True, translation=True, segment=True, clean=True
            ),
        )
        p0 = _spool(page0_bytes)
        p1 = _spool(page1_bytes)
        self.addCleanup(p0.unlink, missing_ok=True)
        self.addCleanup(p1.unlink, missing_ok=True)
        tasks = [
            BatchImageTask(0, "free_text.png", str(p0)),
            BatchImageTask(1, "blank.png", str(p1)),
        ]

        with (
            patch.object(stages, "run_detect_stage", fake_detect),
            patch.object(stages, "run_cached_ocr", fake_run_cached_ocr),
            patch.object(stages, "run_translation_stage", fake_translate),
            patch.object(stages, "run_segment_stage", fake_segment),
            patch.object(stages, "run_clean_stage", fake_clean),
            patch.object(
                detection_seeds,
                "detect_text_seeds",
                side_effect=AssertionError("detector must not be called twice when run_detect=True"),
            ),
            patch.object(detection_seeds, "hibi_bubble_seeds", return_value=[]),
            patch.object(
                detection_seeds,
                "discover_structured_page_lines",
                side_effect=fake_structured_lines,
            ),
        ):
            outcome = _run(BatchOrchestrator(cfg, asyncio.Event()).run(tasks))

        self.assertEqual(detect_calls, 2)  # once per page, never duplicated
        self.assertEqual(outcome.report.succeeded, 2)
        self.assertEqual(outcome.report.failed, 0)

        r0, r1 = outcome.report.results
        expected_id = "hibi-text-30-40-178-86"
        # Page 0: detect was empty, yet OCR, translation, segment, and clean all succeeded!
        assert r0.detect is not None and r0.ocr is not None and r0.translation is not None
        assert r0.segment is not None and r0.clean is not None
        self.assertEqual(r0.detect["regions_count"], 0)
        self.assertEqual(r0.ocr["model_used"], "hibi_global")
        self.assertEqual(r0.ocr["image_width"], 320)
        self.assertEqual(r0.ocr["image_height"], 240)
        self.assertEqual(r0.ocr["regions"][0]["id"], expected_id)
        self.assertEqual(seen_translate_langs, [{expected_id: "pt-br"}])
        self.assertEqual(r0.translation["regions"][0]["id"], expected_id)
        self.assertEqual(r0.segment["image_width"], 320)
        self.assertEqual(r0.segment["image_height"], 240)
        self.assertEqual(seen_segment_seeds[0][0]["id"], expected_id)
        self.assertEqual(seen_clean_regions[0][0]["id"], expected_id)

        # Page 1: blank page stays empty and completes downstream without work.
        assert r1.ocr is not None
        self.assertEqual(r1.ocr["regions"], [])
        self.assertEqual(r1.completed_without_work, ["translation", "segment"])
        self.assertEqual(seen_clean_regions[1], [])

    def test_hibi_global_detect_error_and_cancellation_isolate_only_affected_page(self) -> None:
        from core.cancellation import ExecutionCancelledError
        from models.ocr.hibi_geometry import HibiLine
        from pipelines.ocr_stage import CachedOcrResult

        page_img = Image.new("RGB", (240, 160), (255, 255, 255))
        page_img.paste((20, 20, 20), (20, 20, 120, 60))
        buf = BytesIO()
        page_img.save(buf, format="PNG")
        page_bytes = buf.getvalue()

        # 1. Detector failure on page 0 must fail page 0 OCR (never run Hibi discovery),
        # while page 1 (empty detect) recovers cleanly via Hibi discovery.
        page_idx = 0

        async def detect_fail_first(**kwargs: object) -> StageOutput[DetectionRecord]:
            nonlocal page_idx
            _ = kwargs
            current = page_idx
            page_idx += 1
            if current == 0:
                raise RuntimeError("detector exploded on page 0")
            return StageOutput("det", [])

        async def fake_run_cached_ocr(request: object, **_kwargs: object) -> CachedOcrResult:
            seeds = getattr(request, "seeds")
            return CachedOcrResult(
                engine_key="hibi_global",
                records=tuple(
                    OCRRecord(
                        id=s["id"],
                        bbox=list(s["bbox"]),
                        text="Hola mundo",
                        score=0.92,
                        source="model",
                        detector_model_key="hibi_global",
                        ocr_model_key="paddleocr_latin_v5",
                    )
                    for s in seeds
                ),
                detected_languages={s["id"]: "es" for s in seeds},
            )

        cfg = dataclasses.replace(
            _config(neighbor=False, clean=False),
            source_language="auto",
            ocr_model_key="hibi_global",
            concurrency=1,
            stages=BatchStageConfig(
                detect=True, ocr=True, translation=False, segment=False, clean=False
            ),
        )
        p0 = _spool(page_bytes)
        p1 = _spool(page_bytes)
        self.addCleanup(p0.unlink, missing_ok=True)
        self.addCleanup(p1.unlink, missing_ok=True)

        with (
            patch.object(stages, "run_detect_stage", detect_fail_first),
            patch.object(stages, "run_cached_ocr", fake_run_cached_ocr),
            patch.object(detection_seeds, "hibi_bubble_seeds", return_value=[]),
            patch.object(
                detection_seeds,
                "discover_structured_page_lines",
                return_value=[HibiLine("Hola mundo", (20, 20, 120, 60))],
            ),
        ):
            outcome = _run(
                BatchOrchestrator(cfg, asyncio.Event()).run(
                    [
                        BatchImageTask(0, "bad.png", str(p0)),
                        BatchImageTask(1, "good.png", str(p1)),
                    ]
                )
            )

        bad_res, good_res = outcome.report.results
        self.assertEqual(bad_res.status, "failed")
        self.assertEqual([e.stage for e in bad_res.errors], ["detect", "ocr"])
        self.assertIn("detection failed", bad_res.errors[1].message)
        self.assertIsNone(bad_res.ocr)
        self.assertEqual(good_res.status, "success")
        assert good_res.ocr is not None
        self.assertEqual(good_res.ocr["regions"][0]["id"], "hibi-text-20-20-120-60")

        # 2. Cancellation during page 1 discovery isolates page 1 without touching page 0.
        cancel_ev = asyncio.Event()
        structured_calls = 0

        async def cancel_on_second_page(
            image: Image.Image, *, language: str = "auto", cancellation_event: object = None
        ) -> list[HibiLine]:
            nonlocal structured_calls
            _ = image, language, cancellation_event
            structured_calls += 1
            if structured_calls == 2:
                cancel_ev.set()
                raise ExecutionCancelledError("Execution cancelled by client.")
            return [HibiLine("Hola mundo", (20, 20, 120, 60))]

        cfg_no_detect = dataclasses.replace(
            cfg,
            stages=BatchStageConfig(
                detect=False, ocr=True, translation=False, segment=False, clean=False
            ),
        )
        with (
            patch.object(stages, "detect_text_seeds", return_value=[]),
            patch.object(stages, "run_cached_ocr", fake_run_cached_ocr),
            patch.object(detection_seeds, "hibi_bubble_seeds", return_value=[]),
            patch.object(
                detection_seeds,
                "discover_structured_page_lines",
                side_effect=cancel_on_second_page,
            ),
        ):
            cancel_outcome = _run(
                BatchOrchestrator(cfg_no_detect, cancel_ev).run(
                    [
                        BatchImageTask(0, "ok.png", str(p0)),
                        BatchImageTask(1, "cancelled.png", str(p1)),
                    ]
                )
            )

        ok_res, cancelled_res = cancel_outcome.report.results
        self.assertEqual(ok_res.status, "success")
        assert ok_res.ocr is not None
        self.assertEqual(ok_res.ocr["image_width"], 240)
        self.assertEqual(ok_res.ocr["image_height"], 160)
        self.assertEqual(ok_res.ocr["regions"][0]["id"], "hibi-text-20-20-120-60")
        self.assertEqual(cancelled_res.status, "failed")
        self.assertEqual([e.stage for e in cancelled_res.errors], ["ocr"])


if __name__ == "__main__":
    unittest.main()
