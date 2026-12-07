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
from core.hf_download import ChecksumMismatchError, download_file  # noqa: E402

PAYLOAD = bytes(range(256)) * 4096
TOTAL = len(PAYLOAD)


class _RangeIgnoringHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args) -> None:
        pass

    def do_GET(self) -> None:  # noqa: N802
        self.send_response(200)
        self.send_header("Content-Length", str(TOTAL))
        self.end_headers()
        self.wfile.write(PAYLOAD[: TOTAL // 2])
        self.wfile.flush()
        self.close_connection = True


class _PartialThenIgnoreRangeHandler(BaseHTTPRequestHandler):
    drops_left = 1

    def log_message(self, *_args) -> None:
        pass

    def do_GET(self) -> None:  # noqa: N802
        if type(self).drops_left > 0:
            type(self).drops_left -= 1
            self.send_response(200)
            self.send_header("Content-Length", str(TOTAL))
            self.end_headers()
            self.wfile.write(PAYLOAD[: TOTAL // 2])
            self.wfile.flush()
            self.close_connection = True
            return
        self.send_response(200)
        self.send_header("Content-Length", str(TOTAL))
        self.end_headers()
        self.wfile.write(PAYLOAD)


class IgnoredRangeIntegrityTests(unittest.TestCase):
    def setUp(self) -> None:
        self._backoff = hf_download._MAX_BACKOFF_SECONDS
        hf_download._MAX_BACKOFF_SECONDS = 0.0
        self._url_patch = patch.object(hf_download, "validate_download_url", side_effect=lambda u: u)
        self._url_patch.start()

    def tearDown(self) -> None:
        self._url_patch.stop()
        hf_download._MAX_BACKOFF_SECONDS = self._backoff

    def test_full_body_is_not_appended_to_a_partial(self) -> None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), _PartialThenIgnoreRangeHandler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}/model.bin"
        try:
            with tempfile.TemporaryDirectory() as root:
                target = Path(root) / "model.bin"
                download_file(
                    url,
                    target,
                    max_retries=3,
                    expected_size=TOTAL,
                    expected_sha256=hashlib.sha256(PAYLOAD).hexdigest(),
                )
                self.assertEqual(target.read_bytes(), PAYLOAD)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
