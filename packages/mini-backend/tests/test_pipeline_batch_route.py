from __future__ import annotations

import asyncio
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image


os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error

IMPORT_ERROR: Exception | None = None
try:
    import app as mini_app
    from contextlib import ExitStack

    from core.config import get_config
    from models.execution import get_inference_worker_capacity
    from models.ocr.base_ocr import OCRInputRegion, OCRTextResult
    from pipelines import ocr_stage
    from models.translation.base_translator import TranslationInputRegion, TranslationTextResult
    from pipelines import translation_stage
    from pipelines.batch import stages as stages_module
    from pipelines.batch.orchestrator import PER_IMAGE_TIMEOUT_SECONDS, BatchOutcome
    from pipelines import detection_seeds as detection_seeds_module
    from pipelines.cache_manager import CacheManager
    from routers import ocr as ocr_router
    from routers import pipeline as pipeline_router
    from routers import translation as translation_router
    from schemas.pipeline_batch import BatchItemResult, BatchReport
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)


def _png_bytes(width: int, height: int = 20) -> bytes:
    image = Image.new("RGB", (width, height), (255, 255, 255))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _write_sparse_file(path: Path, size: int) -> None:
    with path.open("wb") as handle:
        handle.seek(size - 1)
        handle.write(b"\x00")


class _FakeDetection:
    def __init__(
        self,
        bbox: tuple[int, int, int, int],
        *,
        foreground_rgb: tuple[int, int, int] | None = None,
    ) -> None:
        self.bbox = bbox
        self.source = "model"
        self.model_key = "fake-detector"
        self.foreground_rgb = foreground_rgb


class _FakeDetector:
    async def detect(self, image: Image.Image) -> list[_FakeDetection]:
        return [
            _FakeDetection(
                (1, 1, max(2, image.width - 1), max(2, image.height - 1)),
                foreground_rgb=(12, 34, 56),
            )
        ]


class _FakeOCREngine:
    key = "fake_ocr_model"
    device_decision_reason: str | None = None

    def __init__(self) -> None:
        self.calls = 0

    async def recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "ja",
        cancellation_event: object = None,
    ) -> list[OCRTextResult]:
        _ = language
        self.calls += 1
        if image.width == 17:
            raise RuntimeError("ocr failed")
        return [
            OCRTextResult(
                id=region.id,
                bbox=region.bbox,
                text=f"text-{region.id}",
                score=0.99,
                source=region.source,
                detector_model_key=region.detector_model_key,
                model_key=self.key,
            )
            for region in regions
        ]


class _ConcurrencyTrackingOCREngine(_FakeOCREngine):
    """Counts overlapping OCR calls: the queue must never exceed the effective cap."""

    def __init__(self) -> None:
        super().__init__()
        self.active = 0
        self.peak = 0

    async def recognize(
        self,
        image: Image.Image,
        regions: list[OCRInputRegion],
        language: str = "ja",
        cancellation_event: object = None,
    ) -> list[OCRTextResult]:
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(0.02)
            return await super().recognize(image, regions, language, cancellation_event)
        finally:
            self.active -= 1


class _FakeTranslationEngine:
    key = "fake_translation_model"

    def __init__(self) -> None:
        self.calls = 0

    async def translate(
        self,
        regions: list[TranslationInputRegion],
        source_language: str,
        target_language: str,
        extra_context: str = "",
        translation_notes_enabled: bool = True,
        translation_mode: str = "default",
    ) -> list[TranslationTextResult]:
        _ = source_language, target_language, extra_context
        _ = translation_notes_enabled, translation_mode
        self.calls += 1
        return [
            TranslationTextResult(
                id=region.id,
                source_text=region.text,
                translated_text=f"translated-{region.text}",
                source=region.source,
                detector_model_key=region.detector_model_key,
                ocr_model_key=region.ocr_model_key,
                translator_model_key=self.key,
            )
            for region in regions
        ]


class _FakeInpainter:
    key = "fake_inpainter"

    async def inpaint(self, image, mask, config):  # noqa: ANN001
        _ = mask, config
        return image


class _FakeSegmentResult:
    def __init__(
        self,
        *,
        region_id: str,
        bbox: tuple[int, int, int, int],
        source: str,
        detector_model_key: str,
        ocr_model_key: str,
        translator_model_key: str,
        segment_model_key: str,
        mask_base64: str = "",
    ) -> None:
        self.id = region_id
        self.bbox = bbox
        self.segment_boxes = [bbox]
        self.merged_boxes = [bbox]
        self.source = source
        self.detector_model_key = detector_model_key
        self.ocr_model_key = ocr_model_key
        self.translator_model_key = translator_model_key
        self.segment_model_key = segment_model_key
        self.mask_base64 = mask_base64


class _FakeSegmenter:
    key = "fake_segmenter"

    def __init__(self, *, mask_base64: str = "") -> None:
        self.mask_base64 = mask_base64

    async def segment(self, image_bytes, regions):  # noqa: ANN001
        _ = image_bytes
        return [
            _FakeSegmentResult(
                region_id=region.id,
                bbox=region.bbox,
                source=region.source,
                detector_model_key=region.detector_model_key,
                ocr_model_key=region.ocr_model_key,
                translator_model_key=region.translator_model_key,
                segment_model_key=self.key,
                mask_base64=self.mask_base64,
            )
            for region in regions
        ]


class _StubBatchOrchestrator:
    """Marks every item successful without touching a model."""

    def __init__(self, config, cancellation_event, *, progress=None) -> None:  # noqa: ANN001
        _ = cancellation_event
        _ = progress
        self._config = config

    async def run(self, tasks):  # noqa: ANN001, ANN201
        requested = (
            self._config.requested_concurrency
            if self._config.requested_concurrency is not None
            else self._config.concurrency
        )
        report = BatchReport(
            batch_id=self._config.batch_id,
            total_images=len(tasks),
            succeeded=len(tasks),
            failed=0,
            partial=0,
            stages=self._config.stages,
            results=[
                BatchItemResult(index=task.index, filename=task.filename, status="success")
                for task in tasks
            ],
            requested_concurrency=requested,
            effective_concurrency=self._config.concurrency,
        )
        return BatchOutcome(report=report, cleaned=[])


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class PipelineBatchRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(mini_app.app)
        self.fake_ocr = _FakeOCREngine()
        self.fake_translation = _FakeTranslationEngine()
        self.fake_detector = _FakeDetector()
        self.fake_segmenter = _FakeSegmenter()
        self.fake_inpainter = _FakeInpainter()
        ocr_router.CACHE_MANAGER = CacheManager(ttl_seconds=1800, max_entries=128, bbox_tolerance_px=5)
        translation_router.CACHE_MANAGER = CacheManager(ttl_seconds=1800, max_entries=128, bbox_tolerance_px=5)

    def _patch_pipeline_dependencies(self):
        # The batch stages own the model factories now; patching pipeline_router
        # alone would leave the real ONNX factories in play.
        stack = ExitStack()
        stack.enter_context(
            patch.multiple(
                stages_module,
                get_detector=lambda **_: self.fake_detector,
                get_segmenter=lambda **_: self.fake_segmenter,
                get_inpainter=lambda **_: self.fake_inpainter,
            )
        )
        # Seed detection (batch OCR without supplied seeds) resolves the
        # detector through the shared detection_seeds module.
        stack.enter_context(
            patch.object(
                detection_seeds_module,
                "get_detector",
                lambda **_: self.fake_detector,
            )
        )
        # Engine resolution lives in the Recognize Text stage module now.
        stack.enter_context(
            patch.object(ocr_stage, "get_ocr_engine", lambda **_: self.fake_ocr)
        )
        stack.enter_context(
            patch.object(
                translation_stage,
                "get_translation_engine",
                lambda **_: self.fake_translation,
            )
        )
        stack.enter_context(
            patch.multiple(
                pipeline_router,
                get_device_info=lambda: SimpleNamespace(
                    has_gpu=False,
                    name="cpu",
                    onnx_provider="CPUExecutionProvider",
                    available_onnx_providers=("CPUExecutionProvider",),
                    vram_gb=None,
                    acceleration_profile="cpu",
                    fallback_reason=None,
                    supported_model_families=("ocr", "detection", "enhance", "inpainting", "translation"),
                ),
            )
        )
        return stack

    def test_pipeline_options_lists_all_languages_in_both_directions(self) -> None:
        manifest = set(
            "af am ar ast az ba be bg bn bo br bs ca ceb cs cy da de el en es et fa ff fi fr fy "
            "ga gd gl gu ha he hi hr ht hu hy id ig ilo is it ja jv ka kk km kn ko lb lg ln lo "
            "lt lv mg mk ml mn mr ms my ne nl no ns oc or pa pl ps pt pt-br ro ru sd si sk sl "
            "so sq sr ss su sv sw ta te th tl tn tr ug uk ur uz vi wo xh yi yo yue zh zh-cn zh-tw zu".split()
        )
        initial = {
            "source": "ko ja fr zh en ru de nl es it".split(),
            "target": "en ko ja fr zh-cn zh-tw ru de nl es it tr pl pt pt-br th vi hu id fi ar fa".split(),
        }
        response = self.client.get("/pipeline/options")
        self.assertEqual(response.status_code, 200)
        languages = response.json()["languages"]
        for direction, prefix in initial.items():
            with self.subTest(direction=direction):
                options = languages[direction]
                codes = [item["value"] for item in options]
                self.assertEqual(codes, prefix + sorted(manifest.difference(prefix)))
                labels = {item["value"]: item["label"] for item in options}
                self.assertEqual(len(set(labels.values())), 107)
                self.assertTrue(all(label.strip() and label != code for code, label in labels.items()))
                self.assertEqual(labels["no"], "Norwegian")
                self.assertEqual(labels["ns"], "Northern Sotho")
                self.assertEqual(labels["yue"], "Cantonese")
                self.assertEqual(labels["zh"], "Chinese")
                self.assertEqual(labels["pt-br"], "Brazilian Portuguese")

    def test_batch_with_clean_returns_zip_with_report_and_images(self) -> None:
        files = [
            ("files", ("page1.png", _png_bytes(20), "image/png")),
            ("files", ("page2.png", _png_bytes(22), "image/png")),
        ]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "true",
                    "run_clean": "true",
                    "concurrency": "2",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("content-type"), "application/zip")
        self.assertRegex(
            response.headers.get("x-koma-batch-id", ""), r"^[A-Za-z0-9_-]{1,64}$"
        )

        with zipfile.ZipFile(BytesIO(response.content), "r") as archive:
            names = set(archive.namelist())
            self.assertIn("batch_report.json", names)
            cleaned_files = [name for name in names if name.startswith("cleaned/")]
            self.assertEqual(len(cleaned_files), 2)
            report = json.loads(archive.read("batch_report.json"))

        self.assertEqual(report["total_images"], 2)
        self.assertEqual(report["succeeded"], 2)
        self.assertEqual(report["failed"], 0)
        self.assertEqual(report["partial"], 0)

    def test_batch_continues_when_one_image_fails_ocr(self) -> None:
        files = [
            ("files", ("broken.png", _png_bytes(17), "image/png")),
            ("files", ("ok.png", _png_bytes(18), "image/png")),
        ]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "true",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        report = response.json()
        self.assertEqual(report["total_images"], 2)
        statuses = {item["filename"]: item["status"] for item in report["results"]}
        self.assertEqual(statuses["broken.png"], "failed")
        self.assertEqual(statuses["ok.png"], "success")

    def test_translation_device_is_request_scoped(self) -> None:
        for available, requested, cpu in (
            (True, None, False), (True, "false", True), (True, "true", False),
            (False, "true", True), (False, None, False),
        ):
            with self.subTest(available=available, requested=requested), self._patch_pipeline_dependencies():
                device = pipeline_router.get_device_info()
                device.has_gpu = available
                data = {"run_clean": "false", "run_segment": "false", "bypass_cache": "true",
                        "use_gpu_detect": "false", "use_gpu_ocr": "false"}
                if requested is not None:
                    data["use_gpu_translation"] = requested
                with (
                    patch.object(pipeline_router, "get_device_info", return_value=device),
                    patch.object(translation_stage, "get_translation_engine", return_value=self.fake_translation) as resolve,
                ):
                    response = self.client.post(
                        "/pipeline/batch", data=data,
                        files=[("files", ("page.png", _png_bytes(20), "image/png"))],
                    )
                self.assertEqual(response.json()["succeeded"], 1)
                resolve.assert_called_once()
                self.assertIs(resolve.call_args.kwargs.get("prefer_cpu", False), cpu)

    def test_batch_without_clean_returns_json_report(self) -> None:
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.headers.get("content-type", "").startswith("application/json"))
        report = response.json()
        self.assertEqual(report["total_images"], 1)
        self.assertEqual(report["succeeded"], 1)
        self.assertEqual(report["failed"], 0)

    def test_batch_rejects_when_image_limit_is_exceeded(self) -> None:
        files = [
            ("files", ("page1.png", _png_bytes(20), "image/png")),
            ("files", ("page2.png", _png_bytes(20), "image/png")),
        ]
        fake_config = SimpleNamespace(
            default_detection_model="fake-detector",
            batch_max_images=1,
            batch_default_concurrency=1,
            batch_max_concurrency=4,
        )
        with self._patch_pipeline_dependencies(), patch.object(
            pipeline_router,
            "get_config",
            return_value=fake_config,
        ):
            response = self.client.post("/pipeline/batch", files=files, data={"run_clean": "false"})

        self.assertEqual(response.status_code, 400)
        # tauri app responds in English (legacy test expected PT — v2 debt)
        self.assertIn("limit", response.json()["detail"])

    def test_batch_detect_and_segment_returns_detailed_payload(self) -> None:
        files = [("files", ("page.png", _png_bytes(24), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_detect": "true",
                    "run_ocr": "true",
                    "run_translation": "true",
                    "run_segment": "true",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        report = response.json()
        self.assertEqual(report["total_images"], 1)
        self.assertEqual(report["succeeded"], 1)
        self.assertEqual(report["failed"], 0)
        self.assertEqual(report["partial"], 0)
        self.assertEqual(report["stages"]["detect"], True)
        self.assertEqual(report["stages"]["segment"], True)

        item = report["results"][0]
        self.assertEqual(item["status"], "success")
        self.assertIn("detect", item)
        self.assertIn("ocr", item)
        self.assertIn("translation", item)
        self.assertIn("segment", item)
        self.assertGreaterEqual(len(item["detect"]["detections"]), 1)
        self.assertGreaterEqual(len(item["ocr"]["regions"]), 1)
        self.assertGreaterEqual(len(item["translation"]["regions"]), 1)
        self.assertGreaterEqual(len(item["segment"]["regions"]), 1)
        self.assertEqual(item["detect"]["detections"][0]["foreground_rgb"], [12, 34, 56])

    # ------------------------------------------------------------- 3.1 caps

    def test_config_caps_match_phase_three_budget(self) -> None:
        cfg = get_config()
        self.assertEqual(cfg.batch_max_images, 64)
        self.assertEqual(cfg.batch_max_concurrency, 32)
        self.assertEqual(pipeline_router._MAX_IMAGE_BYTES, 50 * 1024 * 1024)

    def test_batch_accepts_64_images(self) -> None:
        files = [
            ("files", (f"page{i}.png", _png_bytes(12), "image/png"))
            for i in range(64)
        ]
        with self._patch_pipeline_dependencies(), patch.object(
            pipeline_router, "BatchOrchestrator", _StubBatchOrchestrator
        ):
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        report = response.json()
        self.assertEqual(report["total_images"], 64)
        self.assertEqual(report["succeeded"], 64)

    def test_batch_rejects_65_images(self) -> None:
        files = [
            ("files", (f"page{i}.png", _png_bytes(12), "image/png"))
            for i in range(65)
        ]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 400)
        self.assertIn("64", response.json()["detail"])

    def test_spool_accepts_33_mib_and_rejects_51_mib(self) -> None:
        self.assertEqual(pipeline_router._MAX_IMAGE_BYTES, 50 * 1024 * 1024)
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            accepted_path = root / "accepted.img"
            _write_sparse_file(accepted_path, 33 * 1024 * 1024)
            with accepted_path.open("rb") as handle:
                upload = SimpleNamespace(filename="accepted.png", file=handle)
                tasks = asyncio.run(
                    pipeline_router._spool_uploads(
                        [upload], limit_bytes=pipeline_router._MAX_IMAGE_BYTES
                    )
                )
            self.assertEqual(len(tasks), 1)
            spool_dir = Path(tasks[0].image_path).parent
            try:
                self.assertEqual(
                    Path(tasks[0].image_path).stat().st_size, 33 * 1024 * 1024
                )
            finally:
                shutil.rmtree(spool_dir, ignore_errors=True)

            rejected_path = root / "rejected.img"
            _write_sparse_file(rejected_path, 51 * 1024 * 1024)
            with rejected_path.open("rb") as handle:
                upload = SimpleNamespace(filename="rejected.png", file=handle)
                with self.assertRaises(HTTPException) as raised:
                    asyncio.run(
                        pipeline_router._spool_uploads(
                            [upload], limit_bytes=pipeline_router._MAX_IMAGE_BYTES
                        )
                    )

        self.assertEqual(raised.exception.status_code, 413)
        self.assertIn("50 MiB", str(raised.exception.detail))

    # --------------------------------------------------------- 3.2 batch id

    def test_batch_id_is_echoed_on_json_report(self) -> None:
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                    "batch_id": "client-batch_01",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("x-koma-batch-id"), "client-batch_01")
        self.assertEqual(response.json()["batch_id"], "client-batch_01")
        snapshot = pipeline_router.get_batch_progress_registry().snapshot(
            "client-batch_01"
        )
        self.assertIsNotNone(snapshot)
        self.assertEqual(snapshot["completed"], 1)
        self.assertIs(snapshot["finished"], True)

    def test_batch_id_is_generated_when_absent(self) -> None:
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        generated = response.headers.get("x-koma-batch-id", "")
        self.assertIsNotNone(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", generated))
        self.assertEqual(response.json()["batch_id"], generated)

    def test_batch_id_rejects_invalid_value(self) -> None:
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                    "batch_id": "bad id!",
                },
            )

        self.assertEqual(response.status_code, 400)
        self.assertIn("batch_id", response.json()["detail"])

    def test_batch_id_header_is_exposed_to_the_desktop_origin(self) -> None:
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                headers={"Origin": "tauri://localhost"},
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                    "batch_id": "cors-batch",
                },
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("x-koma-batch-id"), "cors-batch")
        self.assertEqual(
            [
                header.strip()
                for header in (response.headers.get("access-control-expose-headers") or "").split(",")
                if header.strip()
            ],
            [
                "X-Koma-Batch-Id",
                "X-Dewatermark-Offset-X",
                "X-Dewatermark-Offset-Y",
                "X-Dewatermark-Match-Score",
            ],
        )

    # ------------------------------------------------------ 3.3 concurrency

    def test_batch_capacity_contract(self) -> None:
        cfg = get_config()
        response = self.client.get(
            "/pipeline/batch/capacity", params={"concurrency": 32}
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        capacity = get_inference_worker_capacity()
        self.assertEqual(body["maxImages"], cfg.batch_max_images)
        self.assertEqual(body["maxImageBytes"], pipeline_router._MAX_IMAGE_BYTES)
        self.assertEqual(body["requestedConcurrency"], 32)
        self.assertEqual(
            body["effectiveConcurrency"],
            min(32, cfg.batch_max_concurrency, capacity),
        )
        self.assertEqual(body["perImageBudgetSeconds"], PER_IMAGE_TIMEOUT_SECONDS)

    def test_batch_capacity_defaults_to_batch_default_concurrency(self) -> None:
        cfg = get_config()
        body = self.client.get("/pipeline/batch/capacity").json()
        self.assertEqual(body["requestedConcurrency"], cfg.batch_default_concurrency)
        self.assertEqual(
            body["effectiveConcurrency"],
            min(
                cfg.batch_default_concurrency,
                cfg.batch_max_concurrency,
                get_inference_worker_capacity(),
            ),
        )

    def test_batch_runs_at_inference_capacity_and_reports_both_values(self) -> None:
        self.fake_ocr = _ConcurrencyTrackingOCREngine()
        cfg = get_config()
        capacity = get_inference_worker_capacity()
        expected = min(32, cfg.batch_max_concurrency, capacity)
        files = [
            ("files", (f"page{i}.png", _png_bytes(18), "image/png"))
            for i in range(8)
        ]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                    "concurrency": "32",
                },
            )

        self.assertEqual(response.status_code, 200)
        report = response.json()
        self.assertEqual(report["requested_concurrency"], 32)
        self.assertEqual(report["effective_concurrency"], expected)
        if capacity == 4:
            # The measured device-independent case: ask 32, run 4.
            self.assertEqual(report["effective_concurrency"], 4)
        self.assertEqual(len(report["results"]), 8)
        self.assertTrue(all(item["status"] == "success" for item in report["results"]))
        self.assertLessEqual(self.fake_ocr.peak, expected)
        if expected < 32:
            self.assertIsNotNone(report["concurrency_note"])
            self.assertIn("32", report["concurrency_note"])
        else:
            self.assertIsNone(report["concurrency_note"])

    def test_batch_without_concurrency_uses_the_default(self) -> None:
        cfg = get_config()
        expected = min(
            cfg.batch_default_concurrency,
            cfg.batch_max_concurrency,
            get_inference_worker_capacity(),
        )
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        report = response.json()
        self.assertEqual(report["requested_concurrency"], cfg.batch_default_concurrency)
        self.assertEqual(report["effective_concurrency"], expected)
        if cfg.batch_default_concurrency < 32:
            self.assertLess(report["effective_concurrency"], 32)

    # -------------------------------------------------- 3.4 failure isolation

    def test_batch_failure_isolated_to_one_item(self) -> None:
        files = [
            ("files", (f"page{i}.png", _png_bytes(17 if i == 2 else 18), "image/png"))
            for i in range(5)
        ]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "true",
                    "concurrency": "2",
                },
            )

        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(BytesIO(response.content), "r") as archive:
            report = json.loads(archive.read("batch_report.json"))

        self.assertEqual(report["total_images"], 5)
        self.assertEqual(
            [item["status"] for item in report["results"]],
            ["success", "success", "partial", "success", "success"],
        )
        self.assertEqual(report["succeeded"], 4)
        self.assertEqual(report["partial"], 1)
        self.assertEqual(report["failed"], 0)
        broken = report["results"][2]
        self.assertEqual([error["stage"] for error in broken["errors"]], ["ocr"])
        self.assertIn("ocr failed", broken["errors"][0]["message"])
        for index, item in enumerate(report["results"]):
            if index != 2:
                self.assertEqual(item["errors"], [])

    # -------------------------------------------------- 3.5 payload / timeout

    def _post_complex_background_batch(self, extra_data: dict[str, str]) -> dict[str, object]:
        """Run the batch with a mask that always reaches the strategy resolver."""
        import numpy as np
        from utils.inpaint_heuristics import HeuristicInpaintPreparation

        preparation = HeuristicInpaintPreparation(
            image_rgb=np.zeros((24, 24, 3), dtype=np.uint8),
            remaining_mask=np.pad(
                np.ones((10, 10), dtype=np.uint8), ((7, 7), (7, 7))
            ),
            filled_components=0,
            total_components=0,
        )
        files = [("files", ("page.png", _png_bytes(24), "image/png"))]
        with self._patch_pipeline_dependencies(), patch.object(
            stages_module,
            "apply_need_inpaint_heuristic",
            lambda *args, **kwargs: preparation,
        ), patch.object(
            stages_module,
            "detect_background_complexity",
            lambda *args, **kwargs: "complex",
        ):
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_detect": "true",
                    "run_ocr": "false",
                    "run_translation": "false",
                    "run_segment": "true",
                    "run_clean": "true",
                    **extra_data,
                },
            )
        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(BytesIO(response.content), "r") as archive:
            report = json.loads(archive.read("batch_report.json"))
        clean = report["results"][0]["clean"]
        assert isinstance(clean, dict)
        return clean

    def test_clean_defaults_to_resize_strategy_for_the_batch(self) -> None:
        """GATE-3 (2026-11-04): the batch clean default resolves "resize".

        The complexity heuristic used to send every unset request to "crop"
        (measured 35-42s/page vs 1.1-1.7s for resize on identical input).
        "crop" stays available to explicit requests.
        """
        clean = self._post_complex_background_batch({})
        self.assertEqual(clean["hd_strategy"], "resize")

    def test_clean_honors_an_explicit_crop_strategy(self) -> None:
        clean = self._post_complex_background_batch({"hd_strategy": "crop"})
        self.assertEqual(clean["hd_strategy"], "crop")

    def test_segment_payload_round_trips_mask_base64(self) -> None:
        self.fake_segmenter = _FakeSegmenter(mask_base64="bWFzay1ieXRlcw==")
        files = [("files", ("page.png", _png_bytes(24), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_detect": "true",
                    "run_ocr": "false",
                    "run_translation": "false",
                    "run_segment": "true",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        region = response.json()["results"][0]["segment"]["regions"][0]
        self.assertEqual(region["mask_base64"], "bWFzay1ieXRlcw==")

    def test_segment_payload_emits_null_mask_when_absent(self) -> None:
        files = [("files", ("page.png", _png_bytes(24), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_detect": "true",
                    "run_ocr": "false",
                    "run_translation": "false",
                    "run_segment": "true",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        region = response.json()["results"][0]["segment"]["regions"][0]
        self.assertIn("mask_base64", region)
        self.assertIsNone(region["mask_base64"])

    def test_ocr_device_decision_reaches_batch_report(self) -> None:
        self.fake_ocr.device_decision_reason = "vram_to_cpu"
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "true",
                },
            )

        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(BytesIO(response.content), "r") as archive:
            report = json.loads(archive.read("batch_report.json"))

        item = report["results"][0]
        self.assertEqual(item["status"], "success")
        self.assertIs(item["ocr"]["fell_back_to_cpu"], True)
        self.assertEqual(item["ocr"]["fallback_reason"], "vram_to_cpu")
        self.assertNotIn("fallback_reason", item["clean"])

    def test_ocr_without_fallback_omits_fallback_fields(self) -> None:
        files = [("files", ("page.png", _png_bytes(20), "image/png"))]
        with self._patch_pipeline_dependencies():
            response = self.client.post(
                "/pipeline/batch",
                files=files,
                data={
                    "run_ocr": "true",
                    "run_translation": "false",
                    "run_clean": "false",
                },
            )

        self.assertEqual(response.status_code, 200)
        ocr_payload = response.json()["results"][0]["ocr"]
        self.assertNotIn("fell_back_to_cpu", ocr_payload)
        self.assertNotIn("fallback_reason", ocr_payload)

    def test_client_disconnect_sets_worker_cancel_event(self) -> None:
        from core.cancellation import get_execution_registry

        async def _run() -> tuple[bool, bool]:
            cancellation_event = asyncio.Event()
            registry = get_execution_registry()
            entry = registry.register("pipeline_batch", execution_id="disconnect-test")

            class _Request:
                async def is_disconnected(self) -> bool:
                    return True

            try:
                await pipeline_router._monitor_client_disconnect(
                    _Request(), cancellation_event, entry.cancel_event
                )
                return cancellation_event.is_set(), entry.cancel_event.is_set()
            finally:
                registry.finish_request(entry.execution_id)

        async_set, worker_set = asyncio.run(_run())
        self.assertTrue(async_set)
        self.assertTrue(worker_set)

    def test_per_image_budget_is_1200_seconds(self) -> None:
        self.assertEqual(PER_IMAGE_TIMEOUT_SECONDS, 1200.0)
        body = self.client.get("/pipeline/batch/capacity").json()
        self.assertEqual(body["perImageBudgetSeconds"], 1200.0)
        self.assertEqual(body["perImageBudgetSeconds"], PER_IMAGE_TIMEOUT_SECONDS)
        self.assertIsInstance(body["perImageBudgetSeconds"], float)

    def test_hibi_global_free_text_id_parity_between_ocr_and_batch_and_hostile_guards(
        self,
    ) -> None:
        from models.ocr.hibi_geometry import HibiLine

        # Free-text image (non-blank) and blank white image.
        free_img = Image.new("RGB", (300, 200), (255, 255, 255))
        free_img.paste((30, 30, 30), (40, 50, 190, 95))
        buf = BytesIO()
        free_img.save(buf, format="PNG")
        free_png = buf.getvalue()

        blank_png = _png_bytes(300, 200)

        class _EmptyDetector:
            async def detect(self, image: Image.Image) -> list[object]:
                _ = image
                return []

        class _HibiRouteStub:
            key = "hibi_global"
            device_decision_reason: str | None = None
            page_dependent_routing = True

            def __init__(self) -> None:
                self.seen_languages: list[str] = []

            async def recognize(
                self,
                image: Image.Image,
                regions: list[OCRInputRegion],
                language: str = "auto",
                cancellation_event: object = None,
            ) -> list[OCRTextResult]:
                _ = image, cancellation_event
                self.seen_languages.append(language)
                return [
                    OCRTextResult(
                        id=region.id,
                        bbox=region.bbox,
                        text="Não acredito que você está aqui!",
                        score=0.94,
                        source=region.source,
                        detector_model_key=region.detector_model_key,
                        model_key="paddleocr_latin_v5",
                    )
                    for region in regions
                ]

            def consume_detected_languages(self) -> dict[str, str]:
                return {"hibi-text-40-50-190-90": "pt-br"}

        hibi_stub = _HibiRouteStub()
        captured_translation_sources: list[str] = []

        class _SourceTrackingTranslator(_FakeTranslationEngine):
            async def translate(
                self,
                regions: list[TranslationInputRegion],
                source_language: str,
                target_language: str,
                extra_context: str = "",
                translation_notes_enabled: bool = True,
                translation_mode: str = "default",
            ) -> list[TranslationTextResult]:
                captured_translation_sources.append(source_language)
                return await super().translate(
                    regions,
                    source_language,
                    target_language,
                    extra_context,
                    translation_notes_enabled,
                    translation_mode,
                )

        translator_stub = _SourceTrackingTranslator()
        empty_det = _EmptyDetector()

        async def _fake_lines(
            image: Image.Image, *, language: str = "auto", cancellation_event: object = None
        ) -> list[HibiLine]:
            _ = language, cancellation_event
            gray = image.convert("L")
            lo, hi = gray.getextrema()
            if int(hi) - int(lo) < 4:
                return []
            return [
                HibiLine("Não acredito", (40, 50, 180, 70)),
                HibiLine("que você está aqui!", (42, 72, 190, 90)),
            ]

        with (
            patch.multiple(
                stages_module,
                get_detector=lambda **_: empty_det,
                get_segmenter=lambda **_: self.fake_segmenter,
                get_inpainter=lambda **_: self.fake_inpainter,
            ),
            patch.object(detection_seeds_module, "get_detector", lambda **_: empty_det),
            patch.object(detection_seeds_module, "hibi_bubble_seeds", return_value=[]),
            patch.object(
                detection_seeds_module,
                "discover_structured_page_lines",
                side_effect=_fake_lines,
            ),
            patch.object(ocr_stage, "get_ocr_engine", lambda **_: hibi_stub),
            patch.object(
                translation_stage, "get_translation_engine", lambda **_: translator_stub
            ),
        ):
            # 1. Single-image POST /ocr with hibi_global & auto
            ocr_resp = self.client.post(
                "/ocr",
                files={"file": ("free.png", free_png, "image/png")},
                data={
                    "model_key": "hibi_global",
                    "language": "auto",
                    "bypass_cache": "true",
                },
            )
            self.assertEqual(ocr_resp.status_code, 200)
            ocr_body = ocr_resp.json()
            self.assertEqual(ocr_body["language"], "auto")
            self.assertEqual(ocr_body["model_used"], "hibi_global")
            self.assertEqual(ocr_body["image_width"], 300)
            self.assertEqual(ocr_body["image_height"], 200)
            self.assertEqual(len(ocr_body["regions"]), 1)
            single_id = ocr_body["regions"][0]["id"]
            self.assertEqual(single_id, "hibi-text-40-50-190-90")
            self.assertEqual(ocr_body["regions"][0]["ocr_model_key"], "paddleocr_latin_v5")

            # 2. Batch POST /pipeline/batch (run_detect=false) with SAME free-text image
            batch_resp = self.client.post(
                "/pipeline/batch",
                files=[("files", ("free.png", free_png, "image/png"))],
                data={
                    "source_language": "auto",
                    "target_language": "en",
                    "ocr_model_key": "hibi_global",
                    "translation_model_key": "m2m100_1_2b_ct2",
                    "run_detect": "false",
                    "run_ocr": "true",
                    "run_translation": "true",
                    "run_segment": "true",
                    "run_clean": "false",
                    "bypass_cache": "true",
                },
            )
            self.assertEqual(batch_resp.status_code, 200)
            batch_item = batch_resp.json()["results"][0]
            self.assertEqual(batch_item["status"], "success")
            self.assertEqual(batch_item["ocr"]["image_width"], 300)
            self.assertEqual(batch_item["ocr"]["image_height"], 200)
            self.assertEqual(batch_item["ocr"]["regions"][0]["id"], single_id)
            self.assertEqual(batch_item["translation"]["regions"][0]["id"], single_id)
            self.assertEqual(batch_item["segment"]["regions"][0]["id"], single_id)
            # Detected per-region language ("pt-br") reached translation in auto mode!
            self.assertEqual(captured_translation_sources, ["pt-br"])

            # 3. Blank white page returns empty regions in both /ocr and /pipeline/batch.
            blank_ocr = self.client.post(
                "/ocr",
                files={"file": ("blank.png", blank_png, "image/png")},
                data={"model_key": "hibi_global", "language": "auto", "bypass_cache": "true"},
            )
            self.assertEqual(blank_ocr.status_code, 200)
            self.assertEqual(blank_ocr.json()["regions"], [])

            # 4. Explicit manual region is never replaced or augmented by discovery.
            manual_resp = self.client.post(
                "/ocr",
                files={"file": ("free.png", free_png, "image/png")},
                data={
                    "model_key": "hibi_global",
                    "language": "auto",
                    "regions": json.dumps(
                        [{"id": "manual-only", "bbox": [10, 10, 80, 40], "source": "manual"}]
                    ),
                    "bypass_cache": "true",
                },
            )
            self.assertEqual(manual_resp.status_code, 200)
            self.assertEqual(
                [r["id"] for r in manual_resp.json()["regions"]], ["manual-only"]
            )

            # 5. Invalid bbox returns 400 with "Invalid bbox for region".
            bad_bbox_resp = self.client.post(
                "/ocr",
                files={"file": ("free.png", free_png, "image/png")},
                data={
                    "model_key": "hibi_global",
                    "language": "auto",
                    "regions": json.dumps([{"id": "bad-1", "bbox": [50, 50, 10, 10]}]),
                },
            )
            self.assertEqual(bad_bbox_resp.status_code, 400)
            self.assertIn("Invalid bbox for region 'bad-1'", bad_bbox_resp.json()["detail"])

            # 6. Legacy model with language="auto" still normalizes to legacy defaults ("en" / "ja").
            legacy_ocr = self.client.post(
                "/ocr",
                files={"file": ("free.png", free_png, "image/png")},
                data={"model_key": "manga_ocr", "language": "auto", "bypass_cache": "true"},
            )
            self.assertEqual(legacy_ocr.status_code, 200)
            self.assertEqual(legacy_ocr.json()["language"], "en")
            self.assertEqual(legacy_ocr.json()["regions"], [])


if __name__ == "__main__":
    unittest.main()
