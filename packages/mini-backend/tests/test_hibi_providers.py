from __future__ import annotations

import asyncio
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from PIL import Image

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import cloud_registry
from core.cancellation import ExecutionCancelledError, _current_cancel_event
from models.ocr.hibi_native import (
    HibiOcrLine,
    HibiOcrWord,
    HibiStructuredOcrResult,
    NativeOcrInputLimitError,
    NativeOcrLanguageUnavailableError,
    NativeOcrUnavailableError,
    NormalizedBox,
    TesseractOcrAdapter,
    WinRTOcrAdapter,
    parse_tesseract_tsv,
    parse_winrt_payload,
    recognize_local_with_fallback,
    resolve_winrt_language,
)
from routers import ocr as ocr_router
from services import cloud_ocr
from services.hibi_ocr import (
    LENS_MAX_IMAGE_BYTES,
    WIRE_FIXED32,
    HibiProviderConfigError,
    HibiRemoteOcrError,
    ProtoWriter,
    decode_lens_overlay_response,
    encode_lens_overlay_request,
    lens_response_to_structured,
    parse_ocr_space_response,
    parse_vlm_structured_text,
    recognize_google_lens_structured,
    recognize_ocr_space_structured,
)


def _make_png(width: int = 200, height: int = 120) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), (255, 255, 255)).save(buf, format="PNG")
    return buf.getvalue()


def _write_center_box(
    cx: float, cy: float, w: float, h: float, *, coord_type: int = 1
) -> ProtoWriter:
    box = ProtoWriter()
    box.write_float32_field(1, cx, write_zero=True)
    box.write_float32_field(2, cy, write_zero=True)
    box.write_float32_field(3, w, write_zero=True)
    box.write_float32_field(4, h, write_zero=True)
    if coord_type != 1:
        box.write_int32_field(6, coord_type)
    geom = ProtoWriter()
    geom.write_message_field(1, box)
    return geom


def _build_lens_two_word_response(
    *,
    content_language: str = "pt-BR",
    include_line_box: bool = False,
) -> bytes:
    word1 = ProtoWriter()
    word1.write_string_field(1, "Olá")
    word1.write_string_field(2, " ")
    # [0.10, 0.20]..[0.30, 0.30] -> cx=0.20, cy=0.25, w=0.20, h=0.10
    word1.write_message_field(3, _write_center_box(0.20, 0.25, 0.20, 0.10))

    word2 = ProtoWriter()
    word2.write_string_field(1, "mundo")
    # [0.35, 0.22]..[0.65, 0.34] -> cx=0.50, cy=0.28, w=0.30, h=0.12
    word2.write_message_field(3, _write_center_box(0.50, 0.28, 0.30, 0.12))

    line = ProtoWriter()
    line.write_message_field(1, word1)
    line.write_message_field(1, word2)
    if include_line_box:
        line.write_message_field(2, _write_center_box(0.375, 0.27, 0.55, 0.14))

    para = ProtoWriter()
    para.write_int32_field(1, 1)
    para.write_message_field(2, line)
    para.write_string_field(5, content_language)

    layout = ProtoWriter()
    layout.write_message_field(1, para)

    text_msg = ProtoWriter()
    text_msg.write_message_field(1, layout)
    text_msg.write_string_field(2, content_language)

    obj_resp = ProtoWriter()
    obj_resp.write_message_field(2, text_msg)

    root = ProtoWriter()
    root.write_message_field(2, obj_resp)
    return root.finish()


class HibiStructuredFixtureTests(unittest.TestCase):
    def test_lens_two_words_without_line_bbox_uses_word_union_and_no_fake_confidence(
        self,
    ) -> None:
        raw = _build_lens_two_word_response(content_language="pt-BR", include_line_box=False)
        decoded = decode_lens_overlay_response(raw)
        self.assertIsNone(decoded.error_type)
        self.assertEqual(decoded.content_language, "pt-BR")
        self.assertEqual(len(decoded.paragraphs), 1)
        self.assertIsNone(decoded.paragraphs[0].lines[0].box)

        result = lens_response_to_structured(
            decoded,
            image_width=1000,
            image_height=500,
            language_hint="en",
            elapsed_ms=12,
        )
        self.assertEqual(result.text, "Olá mundo")
        self.assertEqual(result.geometry_source, "real")
        self.assertEqual(result.observed_language, "pt-br")
        self.assertEqual(result.language_hint, "en")
        self.assertEqual(result.executor, "hibi_google_lens")
        self.assertEqual(len(result.lines), 1)
        line = result.lines[0]
        self.assertEqual(len(line.words), 2)
        self.assertIsNone(line.confidence)
        self.assertTrue(all(w.confidence is None for w in line.words))
        # Union of [0.10, 0.20, 0.30, 0.30] and [0.35, 0.22, 0.65, 0.34]
        self.assertAlmostEqual(line.bbox.x, 0.10, places=4)
        self.assertAlmostEqual(line.bbox.y, 0.20, places=4)
        self.assertAlmostEqual(line.bbox.w, 0.55, places=4)
        self.assertAlmostEqual(line.bbox.h, 0.14, places=4)

    def test_ocr_space_two_words_without_line_bbox_uses_word_union(self) -> None:
        payload = {
            "OCRExitCode": 1,
            "IsErroredOnProcessing": False,
            "ParsedResults": [
                {
                    "ParsedText": "Hello world",
                    "TextOverlay": {
                        "Lines": [
                            {
                                "LineText": "Hello world",
                                "Words": [
                                    {"WordText": "Hello", "Left": 100, "Top": 50, "Width": 80, "Height": 20},
                                    {"WordText": "world", "Left": 200, "Top": 55, "Width": 100, "Height": 25},
                                ],
                            }
                        ]
                    },
                }
            ],
        }
        result = parse_ocr_space_response(
            status_code=200,
            body=json.dumps(payload),
            image_width=1000,
            image_height=500,
            language_hint="en",
            elapsed_ms=20,
        )
        self.assertEqual(result.geometry_source, "real")
        self.assertEqual(result.text, "Hello world")
        self.assertIsNone(result.observed_language)
        self.assertEqual(result.executor, "hibi_ocr_space")
        self.assertEqual(len(result.lines), 1)
        line = result.lines[0]
        self.assertIsNone(line.confidence)
        # Union: x=[100..300]/1000 -> 0.10..0.30 (w=0.20), y=[50..80]/500 -> 0.10..0.16 (h=0.06)
        self.assertAlmostEqual(line.bbox.x, 0.10, places=4)
        self.assertAlmostEqual(line.bbox.y, 0.10, places=4)
        self.assertAlmostEqual(line.bbox.w, 0.20, places=4)
        self.assertAlmostEqual(line.bbox.h, 0.06, places=4)

    def test_ocr_space_without_overlay_is_marked_synthetic_and_not_projected(self) -> None:
        payload = {
            "OCRExitCode": 1,
            "IsErroredOnProcessing": False,
            "ParsedResults": [{"ParsedText": "Line A\nLine B"}],
        }
        result = parse_ocr_space_response(
            status_code=200,
            body=json.dumps(payload),
            image_width=800,
            image_height=600,
            language_hint="pt-br",
            elapsed_ms=10,
        )
        self.assertEqual(result.geometry_source, "synthetic")
        self.assertEqual(result.text, "Line A\nLine B")
        self.assertEqual(result.to_hibi_lines(crop=(0, 0, 800, 600), image_size=(800, 600)), [])

    def test_winrt_and_tesseract_parsers_use_word_union_when_line_bbox_missing(self) -> None:
        winrt_res = parse_winrt_payload(
            {
                "width": 500,
                "height": 200,
                "recognizer_language": "pt-BR",
                "lines": [
                    {
                        "text": "Bom dia",
                        "words": [
                            {"text": "Bom", "x": 0.1, "y": 0.2, "w": 0.15, "h": 0.1},
                            {"text": "dia", "x": 0.3, "y": 0.2, "w": 0.2, "h": 0.12},
                        ],
                    }
                ],
            },
            language_hint="auto",
            fallback_width=500,
            fallback_height=200,
            elapsed_ms=15,
        )
        self.assertEqual(winrt_res.observed_language, "pt-br")
        self.assertEqual(winrt_res.language_hint, "auto")
        self.assertEqual(winrt_res.executor, "winrt")
        self.assertIsNone(winrt_res.lines[0].confidence)
        self.assertAlmostEqual(winrt_res.lines[0].bbox.x, 0.10, places=4)
        self.assertAlmostEqual(winrt_res.lines[0].bbox.w, 0.40, places=4)

        tsv = "\n".join(
            [
                "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
                "5\t1\t1\t1\t1\t1\t100\t40\t60\t20\t92\tHello",
                "5\t1\t1\t1\t1\t2\t180\t44\t80\t22\t88\tWorld",
            ]
        )
        tess_res = parse_tesseract_tsv(
            tsv,
            image_width=1000,
            image_height=500,
            language_hint="en",
            observed_language=None,
            elapsed_ms=9,
        )
        self.assertEqual(tess_res.text, "Hello World")
        self.assertEqual(tess_res.executor, "tesseract")
        self.assertEqual(tess_res.lines[0].confidence, 0.9)
        self.assertAlmostEqual(tess_res.lines[0].bbox.x, 0.10, places=4)
        self.assertAlmostEqual(tess_res.lines[0].bbox.w, 0.16, places=4)

    def test_vlm_structured_parser_tags_estimated_vs_synthetic(self) -> None:
        vlm_json = '```json\n{"lines":[{"text":"Hi","bbox":[100,200,300,50],"confidence":0.91}]}\n```'
        est = parse_vlm_structured_text(
            vlm_json,
            provider_id="custom_ocr",
            executor="byok:openai_compatible",
            language_hint="en",
            image_width=800,
            image_height=600,
            elapsed_ms=10,
        )
        self.assertEqual(est.geometry_source, "estimated")
        self.assertEqual(est.lines[0].confidence, 0.91)
        self.assertAlmostEqual(est.lines[0].bbox.x, 0.1, places=4)

        plain = parse_vlm_structured_text(
            "Just plain text",
            provider_id="custom_ocr",
            executor="byok:openai_compatible",
            language_hint="en",
            image_width=800,
            image_height=600,
            elapsed_ms=10,
        )
        self.assertEqual(plain.geometry_source, "synthetic")
        self.assertIsNone(plain.lines[0].confidence)


class HibiHostileAndLocalTests(unittest.IsolatedAsyncioTestCase):
    def test_truncated_and_malformed_protobuf_fail_cleanly(self) -> None:
        valid = _build_lens_two_word_response()
        with self.assertRaises(HibiRemoteOcrError) as truncated_ctx:
            decode_lens_overlay_response(valid[:-3])
        self.assertEqual(truncated_ctx.exception.code, "invalid_protobuf")

        # Invalid tag with field_number == 0
        with self.assertRaises(HibiRemoteOcrError) as zero_ctx:
            decode_lens_overlay_response(b"\x00\x01")
        self.assertEqual(zero_ctx.exception.code, "invalid_protobuf")

        # Truncated float32 inside geometry
        bad_float = ProtoWriter()
        bad_float.write_tag(1, WIRE_FIXED32)
        with self.assertRaises(HibiRemoteOcrError):
            decode_lens_overlay_response(bad_float.finish() + b"\x00\x01")

    def test_encode_lens_request_roundtrips_non_empty_payload(self) -> None:
        png = _make_png(64, 48)
        encoded = encode_lens_overlay_request(
            image_bytes=png,
            image_width=64,
            image_height=48,
            language="pt-BR",
            region="BR",
        )
        self.assertGreater(len(encoded), len(png))

    async def test_missing_credentials_or_oversized_image_emit_zero_http_requests(self) -> None:
        called = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal called
            called += 1
            return httpx.Response(200)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with self.assertRaises(HibiProviderConfigError):
                await recognize_ocr_space_structured(
                    png_bytes=_make_png(),
                    image_width=200,
                    image_height=120,
                    language="en",
                    api_key="   ",
                    client=client,
                )
            with self.assertRaises(HibiProviderConfigError):
                await recognize_google_lens_structured(
                    image_bytes=_make_png(),
                    image_width=200,
                    image_height=120,
                    language="en",
                    api_key="",
                    client=client,
                )
            with self.assertRaises(HibiProviderConfigError):
                await recognize_google_lens_structured(
                    image_bytes=b"x" * (LENS_MAX_IMAGE_BYTES + 1),
                    image_width=200,
                    image_height=120,
                    language="en",
                    api_key="lens-secret",
                    client=client,
                )
        self.assertEqual(called, 0)

    async def test_http_429_and_oversized_response_are_sanitized_remote_errors(self) -> None:
        secret = "super-secret-ocr-key-999"

        def rate_limit_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(429, text=f"Rate limit exceeded for {secret}")

        async with httpx.AsyncClient(transport=httpx.MockTransport(rate_limit_handler)) as client:
            with self.assertRaises(HibiRemoteOcrError) as os_ctx:
                await recognize_ocr_space_structured(
                    png_bytes=_make_png(),
                    image_width=200,
                    image_height=120,
                    language="en",
                    api_key=secret,
                    client=client,
                )
            self.assertEqual(os_ctx.exception.code, "rate_limited")
            self.assertEqual(os_ctx.exception.status_code, 429)
            self.assertNotIn(secret, os_ctx.exception.message)

            with self.assertRaises(HibiRemoteOcrError) as lens_ctx:
                await recognize_google_lens_structured(
                    image_bytes=_make_png(),
                    image_width=200,
                    image_height=120,
                    language="en",
                    api_key=secret,
                    client=client,
                )
            self.assertEqual(lens_ctx.exception.code, "rate_limited")
            self.assertEqual(lens_ctx.exception.status_code, 429)
            self.assertNotIn(secret, lens_ctx.exception.message)

        def huge_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=b"a" * 2048)

        async with httpx.AsyncClient(transport=httpx.MockTransport(huge_handler)) as client:
            with self.assertRaises(HibiRemoteOcrError) as size_ctx:
                await recognize_google_lens_structured(
                    image_bytes=_make_png(),
                    image_width=200,
                    image_height=120,
                    language="en",
                    api_key=secret,
                    max_response_bytes=128,
                    client=client,
                )
            self.assertEqual(size_ctx.exception.code, "response_too_large")

    async def test_cancellation_aborts_before_network_send(self) -> None:
        called = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal called
            called += 1
            return httpx.Response(200)

        cancel_event = threading.Event()
        cancel_event.set()
        token = _current_cancel_event.set(cancel_event)
        try:
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
                with self.assertRaises(ExecutionCancelledError):
                    await recognize_google_lens_structured(
                        image_bytes=_make_png(),
                        image_width=200,
                        image_height=120,
                        language="en",
                        api_key="lens-key",
                        client=client,
                    )
        finally:
            _current_cancel_event.reset(token)
        self.assertEqual(called, 0)

    async def test_winrt_refuses_explicit_unsupported_language_without_profile_fallback(
        self,
    ) -> None:
        available = ("en-US", "pt-BR")
        self.assertEqual(resolve_winrt_language("en", available), "en-US")
        self.assertEqual(resolve_winrt_language("pt-br", available), "pt-BR")
        self.assertIsNone(resolve_winrt_language("auto", available))
        for unsupported in ("ja", "ko", "ru", "es", "zh-tw"):
            with self.assertRaises(NativeOcrLanguageUnavailableError):
                resolve_winrt_language(unsupported, available)

        adapter = WinRTOcrAdapter(available_languages_provider=lambda: available)
        with (
            patch.object(adapter, "is_available", return_value=True),
            patch("models.ocr.hibi_native._run_cancellable_subprocess") as subproc,
        ):
            with self.assertRaises(NativeOcrLanguageUnavailableError):
                await adapter.recognize(Image.new("RGB", (100, 50)), language="ja")
            with self.assertRaises(NativeOcrInputLimitError):
                await adapter.recognize(Image.new("RGB", (720, 10_500)), language="en")
            subproc.assert_not_called()

    async def test_tesseract_verifies_traineddata_and_releases_warm_worker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tessdata_dir = Path(tmp)
            eng_file = tessdata_dir / "eng.traineddata"
            eng_file.write_bytes(b"fake-lstm-traineddata")
            good_sha = hashlib.sha256(eng_file.read_bytes()).hexdigest()

            bad_adapter = TesseractOcrAdapter(
                tesseract_cmd="tesseract",
                tessdata_dir=tessdata_dir,
                pinned_sha256={"eng": "0" * 64},
            )
            with self.assertRaises(NativeOcrLanguageUnavailableError):
                bad_adapter.verify_traineddata("eng")

            adapter = TesseractOcrAdapter(
                tesseract_cmd="tesseract",
                tessdata_dir=tessdata_dir,
                pinned_sha256={"eng": good_sha},
            )
            with self.assertRaises(NativeOcrLanguageUnavailableError):
                adapter.verify_traineddata("jpn")

            tsv = (
                "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n"
                "5\t1\t1\t1\t1\t1\t10\t10\t40\t15\t95\tHello\n"
            )
            fake_completed = type(
                "Completed", (), {"returncode": 0, "stdout": tsv, "stderr": ""}
            )()
            with (
                patch.object(adapter, "_resolve_binary", return_value="tesseract"),
                patch(
                    "models.ocr.hibi_native._run_cancellable_subprocess",
                    return_value=fake_completed,
                ),
            ):
                res1 = await adapter.recognize(Image.new("RGB", (120, 40)), language="en")
                worker_id = id(adapter._executor)
                res2 = await adapter.recognize(Image.new("RGB", (120, 40)), language="en")
                self.assertEqual(id(adapter._executor), worker_id)
                self.assertEqual(res1.text, "Hello")
                self.assertEqual(res2.text, "Hello")
            adapter.release()
            self.assertIsNone(adapter._executor)
            self.assertEqual(adapter._verified_files, {})

    async def test_local_fallback_never_invokes_remote_network(self) -> None:
        winrt = WinRTOcrAdapter(available_languages_provider=lambda: ("en-US",))
        local_result = HibiStructuredOcrResult(
            text="こんにちは",
            lines=(
                HibiOcrLine(
                    id="local-1",
                    line_index=0,
                    text="こんにちは",
                    bbox=NormalizedBox(0.1, 0.1, 0.8, 0.2),
                    words=(HibiOcrWord("w1", "こんにちは", NormalizedBox(0.1, 0.1, 0.8, 0.2)),),
                    confidence=0.93,
                ),
            ),
            geometry_source="real",
            observed_language=None,
            language_hint="ja",
            executor="local:meiki_ocr",
            provider_id="local",
            image_width=100,
            image_height=60,
            elapsed_ms=5,
        )

        async def _local_fallback(img: Image.Image, lang: str) -> HibiStructuredOcrResult:
            _ = img, lang
            return local_result

        with (
            patch.object(winrt, "is_available", return_value=True),
            patch("httpx.AsyncClient.stream", side_effect=AssertionError("unexpected network call")),
        ):
            out = await recognize_local_with_fallback(
                Image.new("RGB", (100, 60)),
                language="ja",
                winrt_adapter=winrt,
                tesseract_adapter=None,
                local_ocr_fallback=_local_fallback,
            )
            self.assertEqual(out.executor, "local:meiki_ocr")

            with self.assertRaises(NativeOcrLanguageUnavailableError):
                await recognize_local_with_fallback(
                    Image.new("RGB", (100, 60)),
                    language="ja",
                    winrt_adapter=winrt,
                    tesseract_adapter=None,
                    local_ocr_fallback=None,
                )


class HibiRouteAndCloudRegistryTests(unittest.TestCase):
    def _client(self) -> TestClient:
        app = FastAPI()
        app.include_router(ocr_router.router)
        return TestClient(app)

    def test_cloud_registry_separates_lens_and_ocr_space_from_google_cloud_vision(
        self,
    ) -> None:
        listings = {item["key"]: item for item in cloud_registry.list_cloud_ocr_models()}
        self.assertIn("hibi_google_lens", listings)
        self.assertIn("hibi_ocr_space", listings)
        self.assertIn("google_cloud_vision", listings)
        self.assertNotEqual(
            listings["hibi_google_lens"].get("provider"),
            listings["google_cloud_vision"].get("provider"),
        )
        lens_spec = cloud_registry.get_ocr_model_spec("hibi_google_lens")
        gcv_spec = cloud_registry.get_ocr_model_spec("google_cloud_vision")
        assert lens_spec is not None and gcv_spec is not None
        self.assertNotEqual(lens_spec.get("api_key_envs"), gcv_spec.get("api_key_envs"))
        self.assertNotEqual(
            lens_spec.get("default_api_base"), gcv_spec.get("default_api_base")
        )

    def test_ocr_route_returns_400_without_credentials_and_never_reuses_gcv_key(
        self,
    ) -> None:
        client = self._client()
        env_patch = {
            "MINI_BACKEND_GOOGLE_CLOUD_VISION_API_KEY": "gcv-other-provider-key",
            "MINI_BACKEND_GOOGLE_LENS_API_KEY": "",
            "MINI_BACKEND_OCR_SPACE_API_KEY": "",
        }
        with (
            patch.dict(os.environ, env_patch, clear=False),
            patch("httpx.AsyncClient.stream", side_effect=AssertionError("unexpected network")),
        ):
            for key in ("hibi_google_lens", "hibi_ocr_space"):
                resp = client.post(
                    "/ocr",
                    files={"file": ("page.png", _make_png(), "image/png")},
                    data={"model_key": key, "language": "en"},
                )
                self.assertEqual(resp.status_code, 400)
                self.assertNotIn("gcv-other-provider-key", resp.text)

    def test_ocr_route_maps_remote_429_and_truncated_protobuf_to_502(self) -> None:
        client = self._client()
        with patch.object(
            cloud_ocr,
            "recognize_google_lens_structured",
            new=AsyncMock(
                side_effect=HibiRemoteOcrError(
                    "Google Lens (Chromium Proto) reached the request limit (HTTP 429).",
                    provider="hibi_google_lens",
                    code="rate_limited",
                    status_code=429,
                )
            ),
        ):
            resp_429 = client.post(
                "/ocr",
                files={"file": ("page.png", _make_png(), "image/png")},
                data={
                    "model_key": "hibi_google_lens",
                    "language": "en",
                    "custom_llm": json.dumps({"api_key": "lens-test-key"}),
                },
            )
            self.assertEqual(resp_429.status_code, 502)
            self.assertIn("429", resp_429.json()["detail"])

        with patch.object(
            cloud_ocr,
            "recognize_google_lens_structured",
            new=AsyncMock(
                side_effect=HibiRemoteOcrError(
                    "Truncated protobuf while reading varint.",
                    provider="hibi_google_lens",
                    code="invalid_protobuf",
                )
            ),
        ):
            resp_trunc = client.post(
                "/ocr",
                files={"file": ("page.png", _make_png(), "image/png")},
                data={
                    "model_key": "hibi_google_lens",
                    "language": "en",
                    "custom_llm": json.dumps({"api_key": "lens-test-key"}),
                },
            )
            self.assertEqual(resp_trunc.status_code, 502)
            self.assertIn("Truncated protobuf", resp_trunc.json()["detail"])

    def test_ocr_route_crop_selection_sends_only_crop_never_full_page(self) -> None:
        client = self._client()
        seen_dims: list[tuple[int, int]] = []

        async def _fake_lens(**kwargs: object) -> HibiStructuredOcrResult:
            w = int(kwargs["image_width"])  # type: ignore[arg-type]
            h = int(kwargs["image_height"])  # type: ignore[arg-type]
            seen_dims.append((w, h))
            return HibiStructuredOcrResult(
                text="Crop text",
                lines=(
                    HibiOcrLine(
                        id="lens-line-1",
                        line_index=0,
                        text="Crop text",
                        bbox=NormalizedBox(0.1, 0.1, 0.8, 0.5),
                        words=(),
                        confidence=None,
                    ),
                ),
                geometry_source="real",
                observed_language="en",
                language_hint="en",
                executor="hibi_google_lens",
                provider_id="hibi_google_lens",
                image_width=w,
                image_height=h,
                elapsed_ms=5,
            )

        with patch.object(cloud_ocr, "recognize_google_lens_structured", side_effect=_fake_lens):
            resp = client.post(
                "/ocr",
                files={"file": ("page.png", _make_png(400, 300), "image/png")},
                data={
                    "model_key": "hibi_google_lens",
                    "language": "en",
                    "regions": json.dumps([{"id": "crop-1", "bbox": [20, 30, 80, 70]}]),
                    "custom_llm": json.dumps({"api_key": "lens-key"}),
                },
            )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(seen_dims, [(60, 40)])
        body = resp.json()
        self.assertEqual(body["regions"][0]["text"], "Crop text")
        # Never copies Lens's fixed 0.96 as a metric
        self.assertEqual(body["regions"][0]["score"], 0.0)

    def test_custom_ocr_invariant_continues_using_configured_profile(self) -> None:
        client = self._client()
        seen_calls: list[dict[str, object]] = []

        async def _fake_openai_post(
            *,
            api_base: str,
            api_key: str | None,
            payload: dict[str, object],
            timeout: float,
        ) -> dict[str, object]:
            seen_calls.append(
                {
                    "api_base": api_base,
                    "api_key": api_key,
                    "model": payload.get("model"),
                    "timeout": timeout,
                }
            )
            return {"choices": [{"message": {"content": "BYOK profile text"}}]}

        with patch.object(cloud_ocr, "post_openai_compatible_json", side_effect=_fake_openai_post):
            resp = client.post(
                "/ocr",
                files={"file": ("page.png", _make_png(120, 80), "image/png")},
                data={
                    "model_key": "custom_ocr:my-profile",
                    "language": "en",
                    "regions": json.dumps([{"id": "r1", "bbox": [10, 10, 100, 70]}]),
                    "custom_llm": json.dumps(
                        {
                            "api_base": "http://127.0.0.1:11434/v1",
                            "api_key": "local-token",
                            "model": "qwen-vl-custom",
                        }
                    ),
                },
            )

        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["model_used"], "custom_ocr:my-profile")
        self.assertEqual(body["regions"][0]["text"], "BYOK profile text")
        self.assertEqual(body["regions"][0]["ocr_model_key"], "custom_ocr:my-profile")
        self.assertEqual(len(seen_calls), 1)
        self.assertEqual(seen_calls[0]["model"], "qwen-vl-custom")
        self.assertEqual(seen_calls[0]["api_base"], "http://127.0.0.1:11434/v1")

    def test_recognize_byok_structured_reuses_existing_custom_adapter(self) -> None:
        async def _fake_openai_post(
            *,
            api_base: str,
            api_key: str | None,
            payload: dict[str, object],
            timeout: float,
        ) -> dict[str, object]:
            _ = api_base, api_key, payload, timeout
            return {
                "choices": [
                    {
                        "message": {
                            "content": '{"lines":[{"text":"Structured BYOK","bbox":[0.1,0.2,0.5,0.1],"confidence":0.94}]}'
                        }
                    }
                ]
            }

        with patch.object(cloud_ocr, "post_openai_compatible_json", side_effect=_fake_openai_post):
            result = asyncio.run(
                cloud_ocr.recognize_byok_structured(
                    image_bytes=_make_png(120, 80),
                    image_width=120,
                    image_height=80,
                    language="en",
                    llm_settings=None,
                    custom_llm={
                        "api_base": "http://127.0.0.1:11434/v1",
                        "api_key": "local-token",
                        "model": "qwen-vl-custom",
                    },
                )
            )
        self.assertEqual(result.geometry_source, "estimated")
        self.assertEqual(result.executor, "byok:openai_compatible")
        self.assertEqual(result.text, "Structured BYOK")
        self.assertEqual(result.lines[0].confidence, 0.94)


if __name__ == "__main__":
    unittest.main()
