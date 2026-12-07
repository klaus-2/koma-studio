from __future__ import annotations

import hashlib
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import hf_download  # noqa: E402
from core.hf_download import ChecksumMismatchError, NetworkDownloadError, download_file  # noqa: E402

PAYLOAD = bytes((i * 37) % 256 for i in range(512 * 1024))
TOTAL = len(PAYLOAD)
SHA256 = hashlib.sha256(PAYLOAD).hexdigest()


class _MultiDropHandler(BaseHTTPRequestHandler):
    """Drops every Range response after serving at most CHUNK_STEP bytes."""

    CHUNK_STEP = 64 * 1024
    calls = 0

    def log_message(self, *_args) -> None:
        pass

    def do_GET(self) -> None:  # noqa: N802
        type(self).calls += 1
        range_header = self.headers.get("Range")
        start = 0
        if range_header and range_header.startswith("bytes="):
            start = int(range_header.removeprefix("bytes=").split("-", 1)[0])
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{TOTAL - 1}/{TOTAL}")
        else:
            self.send_response(200)
        remaining = PAYLOAD[start:]
        self.send_header("Content-Length", str(len(remaining)))
        self.end_headers()
        piece = remaining[: type(self).CHUNK_STEP]
        self.wfile.write(piece)
        self.wfile.flush()
        self.close_connection = True


class _StalledDropHandler(BaseHTTPRequestHandler):
    """Always drops after sending 0 bytes."""

    calls = 0

    def log_message(self, *_args) -> None:
        pass

    def do_GET(self) -> None:  # noqa: N802
        type(self).calls += 1
        range_header = self.headers.get("Range")
        start = 0
        if range_header and range_header.startswith("bytes="):
            start = int(range_header.removeprefix("bytes=").split("-", 1)[0])
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{TOTAL - 1}/{TOTAL}")
        else:
            self.send_response(200)
        remaining = PAYLOAD[start:]
        self.send_header("Content-Length", str(len(remaining)))
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True


class _CleanFullOrRangeHandler(BaseHTTPRequestHandler):
    """Serves exact requested range cleanly, and returns 416 if start >= TOTAL."""

    def log_message(self, *_args) -> None:
        pass

    def do_GET(self) -> None:  # noqa: N802
        range_header = self.headers.get("Range")
        start = 0
        if range_header and range_header.startswith("bytes="):
            start = int(range_header.removeprefix("bytes=").split("-", 1)[0])
            if start >= TOTAL:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{TOTAL}")
                self.end_headers()
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{TOTAL - 1}/{TOTAL}")
        else:
            self.send_response(200)
        body = PAYLOAD[start:]
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class ResumeReliabilityTests(unittest.TestCase):
    def setUp(self) -> None:
        self._backoff = hf_download._MAX_BACKOFF_SECONDS
        hf_download._MAX_BACKOFF_SECONDS = 0.0
        self._url_patch = patch.object(hf_download, "validate_download_url", side_effect=lambda u: u)
        self._url_patch.start()

    def tearDown(self) -> None:
        self._url_patch.stop()
        hf_download._MAX_BACKOFF_SECONDS = self._backoff

    def _run_server(self, handler_cls: type[BaseHTTPRequestHandler]):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server, f"http://127.0.0.1:{server.server_address[1]}/model.bin"

    def test_multi_drop_resume_with_progress_exceeds_max_retries_and_succeeds(self) -> None:
        _MultiDropHandler.calls = 0
        server, url = self._run_server(_MultiDropHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "model.bin"
                download_file(
                    url,
                    target,
                    max_retries=2,
                    expected_size=TOTAL,
                    expected_sha256=SHA256,
                )
                self.assertEqual(target.read_bytes(), PAYLOAD)
                self.assertEqual(_MultiDropHandler.calls, 8)
        finally:
            server.shutdown()
            server.server_close()

    def test_zero_progress_drops_fail_after_max_retries(self) -> None:
        _StalledDropHandler.calls = 0
        server, url = self._run_server(_StalledDropHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "model.bin"
                with self.assertRaises(NetworkDownloadError):
                    download_file(url, target, max_retries=3, expected_size=TOTAL)
                self.assertEqual(_StalledDropHandler.calls, 3)
                self.assertFalse(target.exists())
        finally:
            server.shutdown()
            server.server_close()

    def test_corrupt_preexisting_partial_recovers_once_from_scratch(self) -> None:
        server, url = self._run_server(_CleanFullOrRangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "model.bin"
                part = Path(root) / "model.bin.part"
                part.write_bytes(b"\x00" * (TOTAL // 2))
                download_file(
                    url,
                    target,
                    max_retries=2,
                    expected_size=TOTAL,
                    expected_sha256=SHA256,
                )
                self.assertEqual(target.read_bytes(), PAYLOAD)
        finally:
            server.shutdown()
            server.server_close()

    def test_416_oversized_partial_recovers_even_when_max_retries_is_one(self) -> None:
        server, url = self._run_server(_CleanFullOrRangeHandler)
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "model.bin"
                part = Path(root) / "model.bin.part"
                part.write_bytes(PAYLOAD + b"extra-garbage")
                download_file(
                    url,
                    target,
                    max_retries=1,
                    expected_size=TOTAL,
                    expected_sha256=SHA256,
                )
                self.assertEqual(target.read_bytes(), PAYLOAD)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
