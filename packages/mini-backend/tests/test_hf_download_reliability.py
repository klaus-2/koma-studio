from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import hf_download
from core.hf_download import (
    DownloadCancelled,
    DownloadSizeExceededError,
    DownloadStalledError,
    download_file,
    download_file_from_mirrors,
    progress_bridge_var,
    rank_mirrors_by_latency,
)

PAYLOAD = bytes((index * 37) % 256 for index in range(256 * 1024))
DIGEST = hashlib.sha256(PAYLOAD).hexdigest()


class _ThreadedServer:
    def __init__(self, handler: type[BaseHTTPRequestHandler]) -> None:
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/asset.bin"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class _ThrottleThenFastHandler(BaseHTTPRequestHandler):
    calls = 0

    def log_message(self, format: str, *args: object) -> None:
        _ = (format, args)

    def do_GET(self) -> None:
        type(self).calls += 1
        range_header = self.headers.get("Range")
        start = int(range_header.removeprefix("bytes=").split("-", 1)[0]) if range_header else 0
        if start:
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(PAYLOAD)-1}/{len(PAYLOAD)}")
        else:
            self.send_response(200)
        self.send_header("Content-Length", str(len(PAYLOAD) - start))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        if not start:
            try:
                for offset in range(0, 32 * 1024, 2048):
                    self.wfile.write(PAYLOAD[offset : offset + 2048])
                    self.wfile.flush()
                    time.sleep(0.1)
                self.wfile.write(PAYLOAD[32 * 1024 :])
                self.wfile.flush()
            except OSError:
                return
        else:
            self.wfile.write(PAYLOAD[start:])


class _DropAfterPartialHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        _ = (format, args)

    def do_GET(self) -> None:
        range_header = self.headers.get("Range")
        start = int(range_header.removeprefix("bytes=").split("-", 1)[0]) if range_header else 0
        end = min(start + 32767, len(PAYLOAD) - 1)
        self.send_response(206 if start else 200)
        if start:
            self.send_header("Content-Range", f"bytes {start}-{len(PAYLOAD)-1}/{len(PAYLOAD)}")
        self.send_header("Content-Length", str(len(PAYLOAD) - start))
        self.end_headers()
        try:
            self.wfile.write(PAYLOAD[start : end + 1])
            self.wfile.flush()
        except OSError:
            return
        self.close_connection = True


class _RangeHandler(BaseHTTPRequestHandler):
    ignore_range = False
    delay = 0.0

    def log_message(self, format: str, *args: object) -> None:
        _ = (format, args)

    def do_GET(self) -> None:
        if self.delay:
            time.sleep(self.delay)
        range_header = self.headers.get("Range")
        if range_header and not type(self).ignore_range:
            start_text, end_text = range_header.removeprefix("bytes=").split("-", 1)
            start = int(start_text)
            end = min(int(end_text) if end_text else len(PAYLOAD) - 1, len(PAYLOAD) - 1)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(PAYLOAD)}")
            body = PAYLOAD[start : end + 1]
        else:
            self.send_response(200)
            body = PAYLOAD
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("ETag", '"asset-v1"')
        self.end_headers()
        self.wfile.write(body)


class _PartialThenForbiddenHandler(BaseHTTPRequestHandler):
    calls = 0

    def log_message(self, format: str, *args: object) -> None:
        _ = (format, args)

    def do_GET(self) -> None:
        type(self).calls += 1
        if self.headers.get("Range"):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(PAYLOAD)))
        self.end_headers()
        self.wfile.write(PAYLOAD[:32768])
        self.wfile.flush()
        self.close_connection = True


class HfDownloadReliabilityTests(unittest.TestCase):
    def setUp(self) -> None:
        self._url_patch = patch.object(hf_download, "validate_download_url", side_effect=lambda url: url)
        self._url_patch.start()
        self._backoff = hf_download._MAX_BACKOFF_SECONDS
        hf_download._MAX_BACKOFF_SECONDS = 0.0

    def tearDown(self) -> None:
        self._url_patch.stop()
        hf_download._MAX_BACKOFF_SECONDS = self._backoff

    def test_stall_watchdog_reconnects_with_range_and_completes(self) -> None:
        _ThrottleThenFastHandler.calls = 0
        server = _ThreadedServer(_ThrottleThenFastHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                with (
                    patch.object(hf_download, "_STALL_GRACE_SECONDS", 0.05),
                    patch.object(hf_download, "_STALL_WINDOW_SECONDS", 0.1),
                    patch.object(hf_download, "_STALL_MIN_BYTES_PER_SEC", 100_000),
                ):
                    download_file(server.url, target, max_retries=2, expected_size=len(PAYLOAD), expected_sha256=DIGEST)
                self.assertEqual(target.read_bytes(), PAYLOAD)
                self.assertGreaterEqual(_ThrottleThenFastHandler.calls, 2)
        finally:
            server.close()

    def test_mid_download_mirror_failover_resumes_partial(self) -> None:
        class PartialThenFailHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

            def do_GET(self) -> None:
                if self.headers.get("Range"):
                    self.send_response(503)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(PAYLOAD)))
                self.end_headers()
                self.wfile.write(PAYLOAD[:65536])
                self.wfile.flush()
                self.close_connection = True

        mirror_ranges: list[str] = []

        class RecordingRangeHandler(_RangeHandler):
            def do_GET(self) -> None:
                mirror_ranges.append(self.headers.get("Range") or "")
                super().do_GET()

        primary = _ThreadedServer(PartialThenFailHandler)
        mirror = _ThreadedServer(RecordingRangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                selected = download_file_from_mirrors(
                    [primary.url, mirror.url],
                    target,
                    max_retries=1,
                    expected_size=len(PAYLOAD),
                    expected_sha256=DIGEST,
                    probe_mirrors=False,
                )
                self.assertEqual(selected, mirror.url)
                self.assertEqual(target.read_bytes(), PAYLOAD)
                self.assertEqual(mirror_ranges, ["bytes=65536-"])
        finally:
            primary.close()
            mirror.close()

    def test_http_403_preserves_partial_file(self) -> None:
        _PartialThenForbiddenHandler.calls = 0
        server = _ThreadedServer(_PartialThenForbiddenHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                with self.assertRaises(hf_download.NetworkDownloadError):
                    download_file(server.url, target, max_retries=1, expected_size=len(PAYLOAD))
                part = target.with_suffix(".bin.part")
                self.assertTrue(part.is_file())
                self.assertEqual(part.stat().st_size, 32768)
        finally:
            server.close()

    def test_parallel_ranges_assemble_exact_file_and_remove_metadata(self) -> None:
        server = _ThreadedServer(_RangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                with patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024):
                    download_file(server.url, target, expected_size=len(PAYLOAD), expected_sha256=DIGEST)
                self.assertEqual(target.read_bytes(), PAYLOAD)
                self.assertFalse(target.with_suffix(".bin.part.meta").exists())
        finally:
            server.close()

    def test_parallel_probe_falls_back_when_server_ignores_range(self) -> None:
        _RangeHandler.ignore_range = True
        server = _ThreadedServer(_RangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                with patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024):
                    download_file(server.url, target, expected_size=len(PAYLOAD), expected_sha256=DIGEST)
                self.assertEqual(target.read_bytes(), PAYLOAD)
        finally:
            _RangeHandler.ignore_range = False
            server.close()

    def test_latency_ranking_places_fast_mirror_first(self) -> None:
        slow = _ThreadedServer(_RangeHandler)
        fast = _ThreadedServer(_RangeHandler)
        _RangeHandler.delay = 0.15
        try:
            class FastRangeHandler(_RangeHandler):
                delay = 0.0

            fast.close()
            fast = _ThreadedServer(FastRangeHandler)
            ordered = rank_mirrors_by_latency([slow.url, fast.url], probe_timeout=1.0)
            self.assertEqual(ordered[0], fast.url)
        finally:
            _RangeHandler.delay = 0.0
            slow.close()
            fast.close()

    def test_cancel_during_blocked_socket_completes_under_half_second(self) -> None:
        release = threading.Event()

        class SilentSocketHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

            def do_GET(self) -> None:
                self.send_response(200)
                self.send_header("Content-Length", str(len(PAYLOAD)))
                self.end_headers()
                self.wfile.flush()
                release.wait(timeout=5.0)

        cancel_flag = threading.Event()

        class CancelBridge:
            def report_download(self, file_key: str, delta_bytes: int) -> None:
                _ = (file_key, delta_bytes)

            def declare_total(self, total_bytes: int) -> None:
                _ = total_bytes

            def report_phase(self, phase: str) -> None:
                _ = phase

            def raise_if_cancelled(self) -> None:
                if cancel_flag.is_set():
                    raise DownloadCancelled()

        server = _ThreadedServer(SilentSocketHandler)
        timer = threading.Timer(0.05, cancel_flag.set)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                token = progress_bridge_var.set(CancelBridge())
                started = time.monotonic()
                timer.start()
                try:
                    with self.assertRaises(DownloadCancelled):
                        download_file(server.url, target, max_retries=1)
                finally:
                    elapsed = time.monotonic() - started
                    progress_bridge_var.reset(token)
                self.assertLess(elapsed, 0.5)
        finally:
            timer.cancel()
            release.set()
            server.close()

    def test_parallel_worker_stall_watchdog_fails_over_to_fast_mirror(self) -> None:
        class StallSliceHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

            def do_GET(self) -> None:
                range_header = self.headers.get("Range") or ""
                if range_header == "bytes=0-0":
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes 0-0/{len(PAYLOAD)}")
                    self.send_header("Content-Length", "1")
                    self.send_header("ETag", '"asset-v1"')
                    self.end_headers()
                    self.wfile.write(PAYLOAD[:1])
                    return
                start_text, end_text = range_header.removeprefix("bytes=").split("-", 1)
                start, end = int(start_text), int(end_text)
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(PAYLOAD)}")
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("ETag", '"asset-v1"')
                self.end_headers()
                try:
                    for offset in range(start, min(end + 1, start + 4096), 512):
                        self.wfile.write(PAYLOAD[offset : offset + 512])
                        self.wfile.flush()
                        time.sleep(0.08)
                except OSError:
                    return

        stalling = _ThreadedServer(StallSliceHandler)
        fast = _ThreadedServer(_RangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                with (
                    patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024),
                    patch.object(hf_download, "_STALL_GRACE_SECONDS", 0.05),
                    patch.object(hf_download, "_STALL_WINDOW_SECONDS", 0.1),
                    patch.object(hf_download, "_STALL_MIN_BYTES_PER_SEC", 100_000),
                ):
                    selected = download_file_from_mirrors(
                        [stalling.url, fast.url],
                        target,
                        max_retries=1,
                        expected_size=len(PAYLOAD),
                        expected_sha256=DIGEST,
                        probe_mirrors=False,
                    )
                self.assertEqual(selected, fast.url)
                self.assertEqual(target.read_bytes(), PAYLOAD)
        finally:
            stalling.close()
            fast.close()

    def test_parallel_meta_resumes_only_unfinished_slices_after_cancel(self) -> None:
        cancel_flag = threading.Event()
        first_slice_persisted = threading.Event()
        phase1_done = threading.Event()
        allow_upper = threading.Event()
        requested_ranges: list[str] = []
        req_lock = threading.Lock()
        original_write_parallel_meta = hf_download._write_parallel_meta

        def write_parallel_meta_and_signal(path: Path, payload: dict[str, object]) -> None:
            original_write_parallel_meta(path, payload)
            ranges = payload.get("ranges")
            if isinstance(ranges, list) and any(
                isinstance(item, list)
                and len(item) == 3
                and item[0] == 0
                and item[1] == 65535
                and item[2] is True
                for item in ranges
            ):
                first_slice_persisted.set()

        class CancelHalfwayRangeHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

            def do_GET(self) -> None:
                range_header = self.headers.get("Range") or ""
                with req_lock:
                    requested_ranges.append(range_header)
                start_text, end_text = range_header.removeprefix("bytes=").split("-", 1)
                start = int(start_text)
                end = min(int(end_text) if end_text else len(PAYLOAD) - 1, len(PAYLOAD) - 1)
                should_block = not allow_upper.is_set() and start >= len(PAYLOAD) // 2
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(PAYLOAD)}")
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("ETag", '"asset-v1"')
                self.end_headers()
                if should_block:
                    if not first_slice_persisted.wait(timeout=5.0):
                        return
                    cancel_flag.set()
                    phase1_done.wait(timeout=5.0)
                    return
                try:
                    self.wfile.write(PAYLOAD[start : end + 1])
                    self.wfile.flush()
                except OSError:
                    return

        class TrackingBridge:
            def __init__(self) -> None:
                self.lock = threading.Lock()
                self.bytes_total = 0

            def report_download(self, file_key: str, delta_bytes: int) -> None:
                _ = file_key
                with self.lock:
                    self.bytes_total += delta_bytes

            def declare_total(self, total_bytes: int) -> None:
                _ = total_bytes

            def report_phase(self, phase: str) -> None:
                _ = phase

            def raise_if_cancelled(self) -> None:
                if cancel_flag.is_set():
                    raise DownloadCancelled()

        server = _ThreadedServer(CancelHalfwayRangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                bridge1 = TrackingBridge()
                token = progress_bridge_var.set(bridge1)
                try:
                    with (
                        patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024),
                        patch.object(
                            hf_download,
                            "_write_parallel_meta",
                            side_effect=write_parallel_meta_and_signal,
                        ),
                        self.assertRaises(DownloadCancelled),
                    ):
                        download_file(server.url, target, expected_size=len(PAYLOAD), expected_sha256=DIGEST)
                finally:
                    phase1_done.set()
                    progress_bridge_var.reset(token)

                meta_path = target.with_suffix(".bin.part.meta")
                self.assertTrue(first_slice_persisted.is_set())
                self.assertTrue(meta_path.is_file())
                saved_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                saved_ranges = saved_meta["ranges"]
                self.assertIn([0, 65535, True], saved_ranges)
                completed_ranges = {
                    f"bytes={start}-{end}" for start, end, is_done in saved_ranges if is_done
                }
                pending_ranges = {
                    f"bytes={start}-{end}" for start, end, is_done in saved_ranges if not is_done
                }
                self.assertIn("bytes=0-65535", completed_ranges)
                self.assertTrue(pending_ranges)

                allow_upper.set()
                cancel_flag.clear()
                with req_lock:
                    requested_ranges.clear()

                bridge2 = TrackingBridge()
                token = progress_bridge_var.set(bridge2)
                try:
                    with patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024):
                        download_file(server.url, target, expected_size=len(PAYLOAD), expected_sha256=DIGEST)
                finally:
                    progress_bridge_var.reset(token)

                with req_lock:
                    resumed_requests = list(requested_ranges)
                resumed_slices = [rng for rng in resumed_requests if rng != "bytes=0-0"]
                self.assertEqual(target.read_bytes(), PAYLOAD)
                self.assertFalse(meta_path.exists())
                self.assertNotIn("bytes=0-65535", resumed_requests)
                self.assertEqual(set(resumed_slices), pending_ranges)
                self.assertEqual(len(resumed_slices), len(pending_ranges))
                self.assertTrue(completed_ranges.isdisjoint(resumed_slices))
                self.assertEqual(bridge2.bytes_total, len(PAYLOAD))
        finally:
            first_slice_persisted.set()
            phase1_done.set()
            server.close()

    def test_parallel_to_serial_fallback_preserves_exact_progress_continuity(self) -> None:
        class FailLastSliceThenFullHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

            def do_GET(self) -> None:
                range_header = self.headers.get("Range")
                if not range_header:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(PAYLOAD)))
                    self.end_headers()
                    self.wfile.write(PAYLOAD)
                    return
                start_text, end_text = range_header.removeprefix("bytes=").split("-", 1)
                start = int(start_text)
                end = min(int(end_text) if end_text else len(PAYLOAD) - 1, len(PAYLOAD) - 1)
                if start >= (len(PAYLOAD) * 3) // 4:
                    self.send_response(500)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(PAYLOAD)}")
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("ETag", '"asset-v1"')
                self.end_headers()
                self.wfile.write(PAYLOAD[start : end + 1])

        class TrackingBridge:
            def __init__(self) -> None:
                self.lock = threading.Lock()
                self.bytes_total = 0

            def report_download(self, file_key: str, delta_bytes: int) -> None:
                _ = file_key
                with self.lock:
                    self.bytes_total += delta_bytes

            def declare_total(self, total_bytes: int) -> None:
                _ = total_bytes

            def report_phase(self, phase: str) -> None:
                _ = phase

            def raise_if_cancelled(self) -> None:
                return

        server = _ThreadedServer(FailLastSliceThenFullHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                bridge = TrackingBridge()
                token = progress_bridge_var.set(bridge)
                try:
                    with patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024):
                        download_file(server.url, target, expected_size=len(PAYLOAD), expected_sha256=DIGEST)
                finally:
                    progress_bridge_var.reset(token)
                self.assertEqual(target.read_bytes(), PAYLOAD)
                self.assertEqual(bridge.bytes_total, len(PAYLOAD))
        finally:
            server.close()

    def test_parallel_enforces_max_bytes_when_expected_size_is_none(self) -> None:
        server = _ThreadedServer(_RangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                temp_path = Path(root) / "asset.bin.part"
                with (
                    patch.object(hf_download, "_PARALLEL_TEST_THRESHOLD_BYTES", 128 * 1024),
                    self.assertRaises(DownloadSizeExceededError),
                ):
                    hf_download._download_parallel_ranges(
                        [server.url],
                        temp_path,
                        expected_size=None,
                        max_bytes=len(PAYLOAD) - 1,
                        bridge=None,
                    )
        finally:
            server.close()

    def test_mirror_download_completes_multi_drop_resume_with_progress(self) -> None:
        primary = _ThreadedServer(_DropAfterPartialHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "asset.bin"
                selected = download_file_from_mirrors(
                    [primary.url],
                    target,
                    max_retries=2,
                    expected_size=len(PAYLOAD),
                    expected_sha256=DIGEST,
                    probe_mirrors=False,
                )
                self.assertEqual(selected, primary.url)
                self.assertEqual(target.read_bytes(), PAYLOAD)
        finally:
            primary.close()


if __name__ == "__main__":
    unittest.main()
