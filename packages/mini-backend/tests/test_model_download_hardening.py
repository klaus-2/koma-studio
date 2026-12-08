from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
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
    from core import hf_download
    from core.hf_download import DownloadSizeExceededError, download_file
    from core.models_store import resolve_model_dir
    from core.url_policy import DownloadUrlPolicyError, SafeRedirectHandler, validate_download_url
    from routers import model_install
except Exception as exc:  # pragma: no cover - optional runtime deps
    IMPORT_ERROR = optional_import_error(exc)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class ModelDownloadHardeningTests(unittest.TestCase):
    def test_trailing_dot_and_space_ids_are_not_paths(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            with patch.dict(os.environ, {"KOMA_MODELS_ROOT": root}):
                self.assertIsNotNone(resolve_model_dir("m2m100_1_2b_ct2"))
                self.assertIsNone(resolve_model_dir("m2m100_1_2b_ct2."))
                self.assertIsNone(resolve_model_dir(".."))

    def test_streaming_byte_cap_stops_an_overlong_transfer(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "source.bin"
            source.write_bytes(b"x" * (2 * 1024 * 1024))
            target = Path(root) / "target.bin"
            with (
                patch.object(hf_download, "validate_download_url", side_effect=lambda u: u),
                self.assertRaises(DownloadSizeExceededError),
            ):
                download_file(source.as_uri(), target, max_bytes=10)

    def test_download_route_rejects_unsafe_ids(self) -> None:
        client = TestClient(mini_app.app)
        for model_id in ["bad.", "../escape", "with/slash", ""]:
            response = client.post(
                "/models/downloads",
                json={"model_id": model_id, "download_url": "https://example.com/model.bin"},
            )
            self.assertIn(response.status_code, (400, 422), model_id)

    def test_download_route_rejects_non_http_urls(self) -> None:
        client = TestClient(mini_app.app)
        response = client.post(
            "/models/downloads",
            json={"model_id": "valid-id", "download_url": "file:///etc/passwd"},
        )
        self.assertEqual(response.status_code, 422)

    def test_generic_installer_rejects_non_http_urls(self) -> None:
        with self.assertRaises(RuntimeError):
            model_install._download_generic_model(
                "valid-id", {"download_url": "file:///etc/passwd"}
            )

    def test_url_policy_rejects_disallowed_hosts_and_http(self) -> None:
        for bad_url in (
            "http://huggingface.co/model.bin",
            "https://evil-huggingface.co/model.bin",
            "https://127.0.0.1/model.bin",
            "https://huggingface.co:8443/model.bin",
            "https://user:pass@huggingface.co/model.bin",
            "https://huggingface.co/model.bin#frag",
        ):
            with self.assertRaises(DownloadUrlPolicyError, msg=bad_url):
                validate_download_url(bad_url)

        self.assertEqual(
            validate_download_url("https://cdn-lfs.huggingface.co/repos/a/b.onnx"),
            "https://cdn-lfs.huggingface.co/repos/a/b.onnx",
        )

    def test_safe_redirect_handler_blocks_disallowed_target_and_loops(self) -> None:
        from urllib.error import URLError
        from urllib.request import Request

        handler = SafeRedirectHandler()
        req = Request("https://huggingface.co/org/repo/resolve/main/model.bin")
        with self.assertRaises(URLError):
            handler.redirect_request(req, None, 302, "Found", {}, "https://evil.example.com/payload.bin")

        loop_req = Request("https://huggingface.co/a")
        setattr(loop_req, "_koma_redirect_count", 5)
        with self.assertRaises(URLError):
            handler.redirect_request(loop_req, None, 302, "Found", {}, "https://huggingface.co/b")

    def test_generic_installer_rejects_zero_checksum_and_pins_enhance_url(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            with (
                patch.dict(os.environ, {"KOMA_MODELS_ROOT": root}),
                self.assertRaises(RuntimeError),
            ):
                model_install._download_generic_model(
                    "valid-id",
                    {
                        "download_url": "https://huggingface.co/org/repo/resolve/main/model.bin",
                        "checksum_sha256": "0" * 64,
                    },
                )

            seen_urls: list[str] = []

            def fake_download(url: str, target_path: Path, **_kw: object) -> None:
                seen_urls.append(url)
                target_path.parent.mkdir(parents=True, exist_ok=True)
                target_path.write_bytes(b"ok")

            with (
                patch.dict(os.environ, {"KOMA_MODELS_ROOT": root}),
                patch.object(model_install, "download_file", side_effect=fake_download),
                patch.object(
                    model_install,
                    "sha256_file",
                    return_value=str(model_install.ENHANCE_MODEL_SPECS["4xspankendata"]["sha256"]),
                ),
            ):
                model_install._download_generic_model(
                    "4xspankendata",
                    {"download_url": "https://evil.example.com/hijack.onnx"},
                )
            self.assertEqual(
                seen_urls,
                [str(model_install.ENHANCE_MODEL_SPECS["4xspankendata"]["url"])],
            )


if __name__ == "__main__":
    unittest.main()
