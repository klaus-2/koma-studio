from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient


os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error

IMPORT_ERROR: Exception | None = None
try:
    import app as mini_app
    from routers import model_downloads as model_downloads_router
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)

# core.download_jobs does not depend on onnxruntime/fastapi â€” unit tests
# run on any Python.
JOBS_IMPORT_ERROR: Exception | None = None
try:
    from core.download_jobs import (
        ChecksumMismatchError,
        DownloadJob,
        JobProgressBridge,
        RateLimitedError,
    )
except Exception as exc:  # pragma: no cover - should not happen
    JOBS_IMPORT_ERROR = optional_import_error(exc)


def _manager():
    return model_downloads_router._MANAGED_JOB_MANAGER


def _gated_installer(gate: threading.Event):
    """Test installer that honors cancellation like the real hf_download."""
    from core.hf_download import progress_bridge_var

    def installer(model_id: str, source_language: str | None, _extras=None) -> dict:
        bridge = progress_bridge_var.get()
        while not gate.wait(timeout=0.05):
            if bridge is not None:
                bridge.raise_if_cancelled()
        return {"directory": f"/models/{model_id}"}

    return installer


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class ModelDownloadsRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(mini_app.app)
        self.manager = _manager()
        # Isolate manager state between tests: cancel any active leftovers
        # from previous tests (the worker thread is shared).
        for snapshot in self.manager.list_snapshots():
            if snapshot["state"] in ("queued", "downloading", "verifying"):
                job = self.manager.get(snapshot["jobId"])
                if job is not None:
                    job.request_cancel()
        self._original_installer = self.manager.installer
        self.manager.installer = lambda model_id, source_language, _extras=None: {"directory": f"/models/{model_id}"}

    def tearDown(self) -> None:
        self.manager.installer = self._original_installer

    def _wait_terminal(self, job_id: str, timeout: float = 5.0):
        job = self.manager.get(job_id)
        assert job is not None
        self.assertTrue(job.wait(timeout), f"job {job_id} did not finish in time")
        return job.snapshot()

    def test_managed_model_classifier_matches_manifest_dispatch_ids(self) -> None:
        from models.manifests import load_manifest
        from routers.model_install import is_backend_managed_model

        install = load_manifest().get("install", {})
        managed_ids = [
            model_id
            for model_id, entry in install.items()
            if isinstance(entry, dict) and entry.get("strategy") == "backend_managed"
        ]
        self.assertTrue(managed_ids)
        self.assertEqual(
            [model_id for model_id in managed_ids if not is_backend_managed_model(model_id)],
            [],
        )

    def test_backend_managed_placeholder_checksum_starts_job(self) -> None:
        response = self.client.post(
            "/models/downloads",
            json={
                "model_id": "easyocr",
                "download_url": "https://huggingface.co/bert-base-uncased/resolve/main/config.json",
                "checksum_sha256": "0" * 64,
                "expected_download_bytes": 1,
            },
        )
        self.assertEqual(response.status_code, 202)
        payload = response.json()
        self.assertTrue(payload["created"])
        self.assertEqual(self._wait_terminal(payload["jobId"])["state"], "ready")

    def test_direct_download_placeholder_checksum_still_rejected(self) -> None:
        response = self.client.post(
            "/models/downloads",
            json={
                "model_id": "nonexistent_direct_model",
                "download_url": "https://github.com/example/model/releases/download/v1/model.bin",
                "checksum_sha256": "0" * 64,
            },
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"], "Checksum placeholder is not allowed.")

    def test_direct_download_rejects_unapproved_url_and_managed_drops_client_extras(self) -> None:
        blocked = self.client.post(
            "/models/downloads",
            json={
                "model_id": "nonexistent_direct_model",
                "download_url": "https://evil.example.com/payload.bin",
                "checksum_sha256": "a" * 64,
            },
        )
        self.assertEqual(blocked.status_code, 400)

        captured: list[dict[str, object]] = []
        self.manager.installer = lambda model_id, source_language, extras=None: (
            captured.append(dict(extras or {})) or {"directory": f"/models/{model_id}"}
        )
        managed = self.client.post(
            "/models/downloads",
            json={
                "model_id": "easyocr",
                "download_url": "https://evil.example.com/smuggled.bin",
                "checksum_sha256": "0" * 64,
            },
        )
        self.assertEqual(managed.status_code, 202)
        self.assertEqual(self._wait_terminal(managed.json()["jobId"])["state"], "ready")
        self.assertEqual(captured, [{}])

    def test_create_and_poll_download_reaches_ready(self) -> None:
        response = self.client.post("/models/downloads", json={"model_id": "manga_ocr"})
        self.assertEqual(response.status_code, 202)
        payload = response.json()
        self.assertTrue(payload["created"])
        snapshot = self._wait_terminal(payload["jobId"])
        self.assertEqual(snapshot["state"], "ready")
        self.assertEqual(snapshot["percent"], 100.0)

        detail = self.client.get(f"/models/downloads/{payload['jobId']}")
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["state"], "ready")

    def test_dedup_returns_same_active_job(self) -> None:
        gate = threading.Event()
        self.manager.installer = _gated_installer(gate)

        first = self.client.post("/models/downloads", json={"model_id": "pororo"})
        self.assertEqual(first.status_code, 202)
        job_id = first.json()["jobId"]

        deadline = time.time() + 5
        while time.time() < deadline and self.manager.get(job_id).snapshot()["state"] != "downloading":
            time.sleep(0.02)

        second = self.client.post("/models/downloads", json={"model_id": "pororo"})
        self.assertEqual(second.status_code, 202)
        body = second.json()
        self.assertFalse(body["created"])
        self.assertEqual(body["jobId"], job_id)

        try:
            gate.set()
            self._wait_terminal(job_id)
        finally:
            gate.set()

    def test_cancel_mid_download_marks_cancelled(self) -> None:
        gate = threading.Event()
        self.manager.installer = _gated_installer(gate)
        created = self.client.post("/models/downloads", json={"model_id": "meiki_ocr"})
        job_id = created.json()["jobId"]

        job = self.manager.get(job_id)
        deadline = time.time() + 5
        while time.time() < deadline and job.snapshot()["state"] != "downloading":
            time.sleep(0.02)
        cancelled = self.client.post(f"/models/downloads/{job_id}/cancel")
        try:
            self.assertEqual(cancelled.status_code, 200)
            self.assertTrue(cancelled.json()["ok"])

            snapshot = self._wait_terminal(job_id)
            self.assertEqual(snapshot["state"], "cancelled")
            self.assertEqual(snapshot["errorCode"], "cancelled")
        finally:
            gate.set()

    def test_error_taxonomy_by_exception_type(self) -> None:
        cases = [
            (RateLimitedError("Rate limited by remote server (HTTP 429): u", 429), "rate_limited", 429),
            (
                ChecksumMismatchError(
                    "Invalid SHA256 checksum for 'x'. Expected: a | Got: b",
                    expected="a",
                    got="b",
                ),
                "checksum_mismatch",
                None,
            ),
            (OSError(28, "No space left on device"), "disk_full", None),
            (RuntimeError("boom"), "unknown", None),
        ]
        for index, (exc, expected_code, expected_status) in enumerate(cases):
            def failing(model_id: str, source_language: str | None, _extras=None, _exc=exc) -> dict:
                raise _exc

            self.manager.installer = failing
            created = self.client.post(
                "/models/downloads", json={"model_id": f"err_model_{index}"}
            )
            snapshot = self._wait_terminal(created.json()["jobId"])
            self.assertEqual(snapshot["state"], "error")
            self.assertEqual(snapshot["errorCode"], expected_code)
            if expected_status is None:
                self.assertNotIn("httpStatus", snapshot)
            else:
                self.assertEqual(snapshot["httpStatus"], expected_status)

    def test_disk_precheck_fails_before_download(self) -> None:
        calls: list[str] = []

        def recording_installer(model_id: str, source_language: str | None, _extras=None) -> dict:
            calls.append(model_id)
            return {}

        self.manager.installer = recording_installer
        with tempfile_models_root() as root:
            created = self.client.post(
                "/models/downloads",
                json={"model_id": "huge_model", "required_disk_bytes": 10**15},
            )
            snapshot = self._wait_terminal(created.json()["jobId"])

        self.assertEqual(snapshot["state"], "error")
        self.assertEqual(snapshot["errorCode"], "disk_full")
        self.assertIn("Insufficient disk space", snapshot["errorMessage"])
        self.assertEqual(calls, [])

    def test_list_filters_active_jobs(self) -> None:
        from core.hf_download import progress_bridge_var

        gate = threading.Event()

        def selective_installer(model_id: str, source_language: str | None, _extras=None) -> dict:
            if model_id != "active_one":
                # Only the test target blocks; the others finish immediately.
                return {}
            bridge = progress_bridge_var.get()
            while not gate.wait(timeout=0.05):
                if bridge is not None:
                    bridge.raise_if_cancelled()
            return {}

        self.manager.installer = selective_installer
        try:
            finished_payload = self.client.post(
                "/models/downloads", json={"model_id": "manga_ocr"}
            )
            self._wait_terminal(finished_payload.json()["jobId"])

            active = self.client.post("/models/downloads", json={"model_id": "active_one"})
            listing = self.client.get("/models/downloads", params={"state": "active"})
            states = {item["modelId"]: item["state"] for item in listing.json()["jobs"]}
            self.assertIn("active_one", states)
            self.assertNotIn("manga_ocr", states)
        finally:
            gate.set()
        self._wait_terminal(active.json()["jobId"])


@unittest.skipIf(JOBS_IMPORT_ERROR is not None, f"download_jobs import failed: {JOBS_IMPORT_ERROR}")

class GenericUrlDownloadTests(unittest.TestCase):
    def test_unknown_model_with_url_downloads_generic_payload(self) -> None:
        """Unknown ids with a client URL still fall through to the generic payload."""
        from routers import model_install

        calls: list[tuple[str, Path]] = []

        def fake_download(
            url: str,
            target_path: Path,
            max_retries: int = 5,
            max_bytes: int | None = None,
        ) -> None:
            calls.append((url, target_path))
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_bytes(b"payload")

        manager = _manager()
        original = manager.installer
        try:
            # model_install hoisted the hf_download imports to module level, so
            # the patch must target the router's bound names, not the source module.
            with tempfile.TemporaryDirectory() as models_root,                 patch.dict(os.environ, {"KOMA_MODELS_ROOT": models_root}),                 patch.object(model_install, "download_file", side_effect=fake_download),                 patch.object(model_install, "sha256_file", return_value="a" * 64):
                job, created = manager.submit(
                    "modelo_generico_url",
                    extras={
                        "download_url": "https://huggingface.co/example/model/resolve/main/model.bin",
                        "checksum_sha256": "a" * 64,
                    },
                )
                self.assertTrue(created)
                self.assertTrue(job.wait(5))

            snapshot = job.snapshot()
            self.assertEqual(snapshot["state"], "ready")
            self.assertEqual(len(calls), 1)
            self.assertTrue(calls[0][1].name.endswith("model.bin"))
        finally:
            manager.installer = original

    def test_nllb_600m_uses_the_local_translation_installer(self) -> None:
        """The managed dispatch intercepts nllb ids before the URL fallback."""
        from routers import model_install

        installer_calls: list[str] = []

        def fake_installer(model_id: str) -> dict[str, object]:
            installer_calls.append(model_id)
            return {"modelId": model_id, "fileCount": 7}

        manager = _manager()
        original = manager.installer
        try:
            # The managed dispatch lives inside the router's installer, so the
            # hoisted translation storage import must be patched on the router
            # module, not on the source module.
            with patch.object(
                model_install,
                "ensure_local_translation_model_installed",
                side_effect=fake_installer,
            ), patch.object(model_install, "_download_generic_model") as generic_mock:
                job, created = manager.submit(
                    "nllb-200-600m-int8",
                    extras={
                        "download_url": "https://example.invalid/model.bin",
                        "checksum_sha256": "a" * 64,
                    },
                )
                self.assertTrue(created)
                self.assertTrue(job.wait(5))

            snapshot = job.snapshot()
            self.assertEqual(snapshot["state"], "ready")
            self.assertEqual(installer_calls, ["nllb-200-600m-int8"])
            generic_mock.assert_not_called()
        finally:
            manager.installer = original

    def test_unknown_model_without_url_fails_invalid(self) -> None:
        manager = _manager()
        original = manager.installer
        try:
            job, created = manager.submit("modelo_inexistente")
            self.assertTrue(created)
            self.assertTrue(job.wait(5))
        finally:
            manager.installer = original
        snapshot = job.snapshot()
        self.assertEqual(snapshot["state"], "error")
        self.assertIn("Invalid managed model", snapshot["errorMessage"])


class QueuedCancelUnitTests(unittest.TestCase):
    def test_request_cancel_before_run_skips_installer(self) -> None:
        calls: list[str] = []

        def installer(model_id: str, source_language: str | None, _extras=None) -> dict:
            calls.append(model_id)
            return {}

        job = DownloadJob(model_id="never_runs")
        self.assertTrue(job.request_cancel())
        self.assertFalse(job.request_cancel())  # already terminal
        job.run(installer)
        self.assertEqual(calls, [])
        self.assertEqual(job.state, "cancelled")


@unittest.skipIf(JOBS_IMPORT_ERROR is not None, f"download_jobs import failed: {JOBS_IMPORT_ERROR}")
class ProgressBridgeTests(unittest.TestCase):
    def test_declared_total_is_stable_and_percent_is_monotonic(self) -> None:
        job = DownloadJob(model_id="bridge")
        bridge = JobProgressBridge(job)

        # The installer declares the whole bundle before the first byte.
        bridge.declare_total(150)
        bridge.report_download("file-a.gguf", 0)
        bridge.report_download("file-a.gguf", 40)
        bridge.report_download("file-b.bin", 0)
        bridge.report_download("file-b.bin", 25)

        snapshot = job.snapshot()
        self.assertEqual(snapshot["bytesDownloaded"], 65)
        self.assertEqual(snapshot["totalBytes"], 150)
        self.assertAlmostEqual(snapshot["percent"], 43.33, places=2)
        self.assertEqual(snapshot["state"], "downloading")

    def test_percent_never_goes_backwards_across_assets(self) -> None:
        job = DownloadJob(model_id="bundle")
        bridge = JobProgressBridge(job)

        bridge.declare_total(12_725_723)
        seen: list[float] = []
        for chunk in range(0, 12_725_723, 512_000):
            bridge.report_download("asset", chunk)
            seen.append(job.snapshot()["percent"])

        self.assertEqual(seen, sorted(seen))
        self.assertAlmostEqual(seen[-1], 100.0, places=2)
        self.assertEqual(job.snapshot()["totalBytes"], 12_725_723)

    def test_unknown_total_keeps_percent_at_zero(self) -> None:
        job = DownloadJob(model_id="opaque")
        bridge = JobProgressBridge(job)
        bridge.report_download("file", 1024)
        snapshot = job.snapshot()
        self.assertEqual(snapshot["percent"], 0.0)
        self.assertIsNone(snapshot["totalBytes"])
        self.assertEqual(snapshot["bytesDownloaded"], 1024)

    def test_verifying_phase_and_cancel(self) -> None:
        job = DownloadJob(model_id="phases")
        bridge = JobProgressBridge(job)
        bridge.report_phase("downloading")
        self.assertEqual(job.state, "downloading")
        bridge.report_phase("verifying")
        self.assertEqual(job.state, "verifying")
        # Multi-file: the next file's download comes back from verifying.
        bridge.report_phase("downloading")
        self.assertEqual(job.state, "downloading")

        job.cancel_event.set()
        with self.assertRaises(Exception):
            bridge.raise_if_cancelled()


def tempfile_models_root():
    import tempfile
    from contextlib import contextmanager

    @contextmanager
    def ctx():
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("KOMA_MODELS_ROOT")
            os.environ["KOMA_MODELS_ROOT"] = tmp
            try:
                yield tmp
            finally:
                if old is None:
                    os.environ.pop("KOMA_MODELS_ROOT", None)
                else:
                    os.environ["KOMA_MODELS_ROOT"] = old

    return ctx()


if __name__ == "__main__":
    unittest.main()

