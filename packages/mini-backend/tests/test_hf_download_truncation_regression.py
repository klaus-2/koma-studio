from __future__ import annotations

import hashlib
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import hf_download  # noqa: E402
from core.hf_download import download_file  # noqa: E402

PAYLOAD = bytes(range(256)) * 4096
TOTAL = len(PAYLOAD)


class _TruncatingHandler(BaseHTTPRequestHandler):
    sends_content_range = False

    def do_GET(self) -> None:  # noqa: N802
        range_header = self.headers.get("Range")
        start = 0
        if range_header:
            start = int(range_header.removeprefix("bytes=").split("-", 1)[0])
            self.send_response(206)
            if type(self).sends_content_range:
                self.send_header(
                    "Content-Range", f"bytes {start}-{TOTAL - 1}/{TOTAL}"
                )
        else:
            self.send_response(200)
        body = PAYLOAD[start:]
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body[: len(body) // 2])
        self.wfile.flush()
        self.close_connection = True

    def log_message(self, *_args) -> None:
        pass


class _IgnoringRangeHandler(_TruncatingHandler):
    """Answers every request with 200 and the whole body, ignoring Range."""

    def do_GET(self) -> None:  # noqa: N802
        self.send_response(200)
        self.send_header("Content-Length", str(TOTAL))
        self.end_headers()
        self.wfile.write(PAYLOAD[: TOTAL // 2])
        self.wfile.flush()
        self.close_connection = True


class _ServerTestCase(unittest.TestCase):
    handler_class: type[BaseHTTPRequestHandler] = _TruncatingHandler

    def setUp(self) -> None:
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.handler_class)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/model.bin"
        self._backoff = hf_download._MAX_BACKOFF_SECONDS
        hf_download._MAX_BACKOFF_SECONDS = 0.0
        self._url_patch = unittest.mock.patch.object(hf_download, "validate_download_url", side_effect=lambda u: u)
        self._url_patch.start()

    def tearDown(self) -> None:
        self._url_patch.stop()
        hf_download._MAX_BACKOFF_SECONDS = self._backoff
        self.server.shutdown()
        self.server.server_close()


class TruncatedBodyWithoutContentRangeTests(_ServerTestCase):
    handler_class = _TruncatingHandler

    def test_short_body_is_never_accepted_as_a_finished_download(self) -> None:
        """A truncated transfer must fail loudly, not produce a short file."""
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / "model.bin"
            with self.assertRaises(hf_download.HFDownloadError):
                download_file(self.url, target, max_retries=2)
            self.assertFalse(target.exists())

    def test_declared_size_mismatch_is_reported(self) -> None:
        """A short body must fail even when the expected size is declared."""
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / "model.bin"
            with self.assertRaises(hf_download.HFDownloadError):
                download_file(self.url, target, max_retries=1, expected_size=TOTAL)
            self.assertFalse(target.exists())


class RangeIgnoredByServerTests(_ServerTestCase):
    handler_class = _IgnoringRangeHandler

    def test_ignored_range_never_truncates_the_partial_to_zero(self) -> None:
        """A server that ignores Range must not reset the partial file."""
        seen: list[int] = []
        original = hf_download._download_once

        def _tracked(url, temp_path, existing_bytes, bridge, max_bytes=None):
            seen.append(existing_bytes)
            return original(url, temp_path, existing_bytes, bridge, max_bytes)

        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / "model.bin"
            with patch.object(hf_download, "_download_once", _tracked):
                with self.assertRaises(hf_download.HFDownloadError):
                    download_file(self.url, target, max_retries=3)

        self.assertTrue(seen)
        self.assertEqual(seen[0], 0)
        for offset in seen[1:]:
            self.assertGreater(offset, 0)


if __name__ == "__main__":
    unittest.main()
