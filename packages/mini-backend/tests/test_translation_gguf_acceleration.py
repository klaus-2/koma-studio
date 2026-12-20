from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.translation import factory as translation_factory  # noqa: E402
from models.translation import http as http_mod  # noqa: E402
from models.translation import llama_server  # noqa: E402
from models.translation.base_translator import (  # noqa: E402
    TranslationInputRegion,
    TranslationRequest,
)
from models.translation.chunking import (  # noqa: E402
    estimate_tokens,
    split_regions_by_token_budget,
)
from models.translation.errors import LocalModelError  # noqa: E402
from models.translation.json_types import JsonValue  # noqa: E402
from models.translation.local_gguf import GGUFLocalTranslator  # noqa: E402
from models.translation.providers._llm_base import (  # noqa: E402
    LLMHttpRequest,
    LLMTranslatorBase,
)


def _region(idx: int, text: str) -> TranslationInputRegion:
    return TranslationInputRegion(
        id=str(idx),
        text=text,
    )


class _DummyLLMTranslator(LLMTranslatorBase):
    provider_label = "DummyLLM"

    def __init__(self) -> None:
        super().__init__(key="dummy_llm", model_name="dummy", temperature=0.1)

    def _build_http_request(self, system_prompt: str, user_prompt: str) -> LLMHttpRequest:
        return LLMHttpRequest(
            url="https://example.invalid/v1/chat/completions",
            payload={"system": system_prompt, "user": user_prompt},
            headers={"Authorization": "Bearer test"},
        )

    def _extract_text(self, response: JsonValue) -> str | None:
        if not isinstance(response, dict):
            return None
        text = response.get("text")
        return text if isinstance(text, str) else None


class ChunkingTests(unittest.TestCase):
    def test_estimate_tokens_handles_empty_ascii_and_cjk(self) -> None:
        self.assertEqual(estimate_tokens(""), 0)
        self.assertGreater(estimate_tokens("Hello world from KOMA!"), 0)
        cjk_tokens = estimate_tokens("こんにちは世界")
        self.assertGreaterEqual(cjk_tokens, 10)

    def test_split_regions_respects_budget_and_keeps_oversized_single_region(self) -> None:
        self.assertEqual(
            split_regions_by_token_budget([], context_window=512, max_output_tokens=128),
            [],
        )
        oversized = _region(0, "あ" * 400)
        normal = _region(1, "テスト")
        chunks = split_regions_by_token_budget(
            [oversized, normal],
            context_window=300,
            max_output_tokens=100,
            system_tokens=50,
            safety_margin=50,
        )
        self.assertEqual(len(chunks), 2)
        self.assertEqual(chunks[0].regions, (oversized,))
        self.assertEqual(chunks[1].regions, (normal,))


class GGUFLocalAccelerationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.model_dir = Path(self._tmp.name)
        (self.model_dir / "LFM2-350M-ENJP-MT-Q4_0.gguf").write_bytes(b"GGUF")
        self.addCleanup(llama_server.shutdown_llama_server)

    def test_threads_env_forwarded_only_when_positive_int(self) -> None:
        recorded_calls: list[dict[str, object]] = []

        class _FakeLlama:
            def __init__(self, **kwargs: object) -> None:
                recorded_calls.append(kwargs)

            def create_chat_completion(self, **kwargs: object) -> object:
                return {"choices": [{"message": {"content": ""}}]}

        fake_mod = types.ModuleType("llama_cpp")
        fake_mod.Llama = _FakeLlama  # type: ignore[attr-defined]

        translator_default = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=self.model_dir)
        with patch.dict(sys.modules, {"llama_cpp": fake_mod}):
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("MINI_BACKEND_INTRA_OP_THREADS", None)
                os.environ.pop("KOMA_GGUF_BACKEND", None)
                os.environ.pop("KOMA_LLAMA_SERVER_URL", None)
                translator_default._ensure_runtime()

        self.assertNotIn("n_threads", recorded_calls[0])

        translator_threaded = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=self.model_dir)
        with patch.dict(sys.modules, {"llama_cpp": fake_mod}):
            with patch.dict(
                os.environ,
                {"MINI_BACKEND_INTRA_OP_THREADS": "6", "KOMA_GGUF_BACKEND": "llama_cpp"},
                clear=False,
            ):
                translator_threaded._ensure_runtime()

        self.assertEqual(recorded_calls[1]["n_threads"], 6)

    def test_gguf_chunks_large_region_list_and_merges_results(self) -> None:
        calls: list[tuple[list[dict[str, str]], int]] = []

        class _ChunkEchoModel:
            def __init__(self) -> None:
                self.closed = False

            def create_chat_completion(
                self, *, messages: list[dict[str, str]], temperature: float, max_tokens: int
            ) -> JsonValue:
                del temperature
                calls.append((messages, max_tokens))
                user_text = messages[1]["content"]
                import re

                translated_blocks = [
                    f'<block id="{rid}">EN:{rid}</block>'
                    for rid in re.findall(r'<block\s+id="([^"]+)">', user_text)
                ]
                return {"choices": [{"message": {"content": "\n".join(translated_blocks)}}]}

            def close(self) -> None:
                self.closed = True

        translator = GGUFLocalTranslator("vntl_llama3_8b_v2", model_dir=self.model_dir)
        fake_model = _ChunkEchoModel()
        translator._llm = fake_model

        regions = tuple(_region(i, "長いセリフ" * 24) for i in range(6))
        results = translator._infer(
            TranslationRequest(regions=regions, source_language="ja", target_language="en")
        )

        self.assertGreater(len(calls), 1)
        self.assertTrue(all(max_tokens == 1000 for _, max_tokens in calls))
        self.assertEqual(
            [item.translated_text for item in results],
            [f"EN:{i}" for i in range(6)],
        )

        translator.close()
        self.assertTrue(fake_model.closed)
        self.assertIsNone(translator._llm)

    def test_hunyuan_group_preserves_ids_without_relying_on_block_markup(self) -> None:
        translator = GGUFLocalTranslator("hunyuan_7b_mt_v1_0", model_dir=self.model_dir)
        translator._llm = MagicMock()
        request = TranslationRequest(
            regions=(_region(3, "Olá"), _region(2, "  "), _region(1, "Até amanhã")),
            source_language="pt-br",
            target_language="en",
        )

        def complete(model: object, *, messages: list[dict[str, str]], **settings: object) -> str:
            content = messages[1]["content"]
            if "<block" in content:
                return '<block id="3">Hello</block>\n<block id="1">See you tomorrow'
            return {"Olá": "Hello", "Até amanhã": "See you tomorrow"}[content]

        with patch("models.translation.local_gguf._run_chat_completion_cancellable", side_effect=complete):
            results = translator._infer(request)
        self.assertEqual(
            [(item.id, item.translated_text) for item in results],
            [("3", "Hello"), ("2", ""), ("1", "See you tomorrow")],
        )

    def test_hy_mt3_retries_complete_echo_and_preserves_empty_and_identical(self) -> None:
        translator = GGUFLocalTranslator("hy_mt3_1_8b", model_dir=self.model_dir)
        translator._llm = MagicMock()
        request = TranslationRequest(
            regions=(
                _region(1, "Berlin"),
                _region(2, "08:30"),
                _region(3, "   "),
                _region(4, "BUCH"),
                _region(5, "ZEITUNG"),
            ),
            source_language="de",
            target_language="en",
        )
        seen_inputs: list[str] = []

        def complete(model: object, *, messages: list[dict[str, str]], **settings: object) -> str:
            content = messages[1]["content"]
            seen_inputs.append(content)
            if "<block" in content:
                # Real hy_mt3_1_8b failure mode: echoes XML <block> batch verbatim.
                return content
            return {
                "Berlin": "Berlin",
                "08:30": "08:30",
                "BUCH": "Book",
                "ZEITUNG": "Newspaper",
            }[content]

        with patch("models.translation.local_gguf._run_chat_completion_cancellable", side_effect=complete):
            results = translator._infer(request)

        self.assertIn('<block id="1">Berlin</block>', seen_inputs[0])
        self.assertEqual(seen_inputs[1:], ["Berlin", "08:30", "BUCH", "ZEITUNG"])
        self.assertEqual(
            [(item.id, item.translated_text) for item in results],
            [
                ("1", "Berlin"),
                ("2", "08:30"),
                ("3", ""),
                ("4", "Book"),
                ("5", "Newspaper"),
            ],
        )

    def test_hy_mt3_keeps_partial_matches_without_retry(self) -> None:
        translator = GGUFLocalTranslator("hy_mt3_1_8b", model_dir=self.model_dir)
        translator._llm = MagicMock()
        request = TranslationRequest(
            regions=(_region(1, "Berlin"), _region(2, "Buch")),
            source_language="de",
            target_language="en",
        )
        with patch(
            "models.translation.local_gguf._run_chat_completion_cancellable",
            return_value='<block id="1">Berlin</block>\n<block id="2">Book</block>',
        ) as complete:
            results = translator._infer(request)

        complete.assert_called_once()
        self.assertEqual([item.translated_text for item in results], ["Berlin", "Book"])

    def test_empty_regions_skip_inference(self) -> None:
        translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=self.model_dir)
        fake_llm = MagicMock()
        translator._llm = fake_llm

        results = translator._infer(
            TranslationRequest(
                regions=(_region(0, "   "),),
                source_language="ja",
                target_language="en",
            )
        )
        self.assertEqual([item.translated_text for item in results], [""])
        fake_llm.create_chat_completion.assert_not_called()

    def test_llama_server_external_url_and_managed_lifecycle(self) -> None:
        captured_payloads: list[dict[str, object]] = []

        class _Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/health":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"status":"ok"}')
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                captured_payloads.append(body)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                resp = {
                    "choices": [
                        {"message": {"content": '<block id="0">Hello</block>'}}
                    ]
                }
                self.wfile.write(json.dumps(resp).encode("utf-8"))

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        server = HTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def _stop_server() -> None:
            server.shutdown()
            server.server_close()
            thread.join(timeout=1.0)

        self.addCleanup(_stop_server)

        url = f"http://127.0.0.1:{server.server_port}"
        translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=self.model_dir)
        with patch.dict(
            os.environ,
            {"KOMA_LLAMA_SERVER_URL": url, "KOMA_GGUF_BACKEND": "auto"},
            clear=False,
        ):
            translator._ensure_runtime()

        results = translator._infer(
            TranslationRequest(
                regions=(_region(0, "こんにちは"),),
                source_language="ja",
                target_language="en",
            )
        )
        self.assertEqual(results[0].translated_text, "Hello")
        self.assertIs(captured_payloads[0]["cache_prompt"], True)
        translator.close()

    def test_managed_cpu_server_disables_device_offload(self) -> None:
        command = llama_server.build_llama_server_command(
            binary_path=Path("llama-server"), model_path=Path("model.gguf"),
            port=54321, n_ctx=1024, n_gpu_layers=0,
        )
        self.assertIn("--device", command)
        self.assertEqual(command[command.index("--device") + 1], "none")

    def test_managed_llama_server_fallback_args_and_shutdown(self) -> None:
        fake_bin = Path(self._tmp.name) / (
            "llama-server.exe" if sys.platform == "win32" else "llama-server"
        )
        fake_bin.write_bytes(b"binary")

        cmd = llama_server.build_llama_server_command(
            binary_path=fake_bin,
            model_path=self.model_dir / "LFM2-350M-ENJP-MT-Q4_0.gguf",
            port=54321,
            n_ctx=1024,
            n_gpu_layers=-1,
            n_threads=4,
        )
        self.assertEqual(
            cmd,
            [
                str(fake_bin),
                "-m",
                str(self.model_dir / "LFM2-350M-ENJP-MT-Q4_0.gguf"),
                "--host",
                "127.0.0.1",
                "--port",
                "54321",
                "-c",
                "1024",
                "-ngl",
                "-1",
                "--cache-reuse",
                "256",
                "--parallel",
                "1",
                "-t",
                "4",
            ],
        )

        mock_proc = MagicMock()
        mock_proc.poll.return_value = None
        mock_proc.stderr = MagicMock()
        mock_proc.stderr.read.return_value = b""
        mock_response = MagicMock(status_code=200)

        translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=self.model_dir)
        with (
            patch.dict(
                sys.modules,
                {"llama_cpp": None},  # type: ignore[dict-item]
            ),
            patch.dict(
                os.environ,
                {
                    "KOMA_LLAMA_SERVER_BIN": str(fake_bin),
                    "MINI_BACKEND_INTRA_OP_THREADS": "4",
                    "KOMA_GGUF_BACKEND": "llama-server",
                },
                clear=False,
            ),
            patch("models.translation.llama_server.subprocess.Popen", return_value=mock_proc) as popen_mock,
            patch.object(llama_server.httpx.Client, "get", return_value=mock_response),
        ):
            os.environ.pop("KOMA_LLAMA_SERVER_URL", None)
            translator._ensure_runtime()

        popen_args = popen_mock.call_args.args[0]
        self.assertIn("--cache-reuse", popen_args)
        self.assertIn("--parallel", popen_args)
        self.assertIn("-t", popen_args)

        translation_factory.clear_translator_cache()
        mock_proc.terminate.assert_called_once()

        with patch.dict(os.environ, {"KOMA_GGUF_BACKEND": "invalid-backend"}, clear=False):
            os.environ.pop("KOMA_LLAMA_SERVER_URL", None)
            with self.assertRaises(LocalModelError):
                GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=self.model_dir)._ensure_runtime()


class LLMChunkingTests(unittest.TestCase):
    def test_llm_translator_splits_mega_page_and_keeps_small_page_single_call(self) -> None:
        translator = _DummyLLMTranslator()
        posted_users: list[str] = []

        async def _fake_post_json(**kwargs: object) -> JsonValue:
            payload = kwargs["payload"]
            assert isinstance(payload, dict)
            user_prompt = payload["user"]
            assert isinstance(user_prompt, str)
            posted_users.append(user_prompt)
            marker = "\nInput:\n"
            raw_items = json.loads(user_prompt.split(marker, 1)[1])
            translations = [
                {"id": item["id"], "text": f"out:{item['id']}", "notes": []}
                for item in raw_items
            ]
            return {"text": json.dumps({"translations": translations})}

        with patch.object(http_mod, "post_json", side_effect=_fake_post_json):
            small_results = asyncio.run(
                translator.translate(
                    (_region(0, "こんにちは"), _region(1, "世界")),
                    "ja",
                    "en",
                )
            )
            self.assertEqual(len(posted_users), 1)
            self.assertEqual(
                [r.translated_text for r in small_results],
                ["out:0", "out:1"],
            )

            posted_users.clear()
            mega_regions = tuple(_region(i, "長い台詞です。" * 250) for i in range(6))
            mega_results = asyncio.run(
                translator.translate(
                    mega_regions,
                    "ja",
                    "en",
                )
            )
            self.assertGreater(len(posted_users), 1)
            self.assertEqual(
                [r.translated_text for r in mega_results],
                [f"out:{i}" for i in range(6)],
            )

    def test_llama_server_command_includes_cpu_moe_and_mmproj(self) -> None:
        cmd = llama_server.build_llama_server_command(
            binary_path=Path("/bin/llama-server"),
            model_path=Path("/models/m.gguf"),
            port=8080,
            n_ctx=4096,
            n_gpu_layers=-1,
            cpu_moe=True,
            mmproj_path=Path("/models/mmproj.gguf"),
        )
        self.assertIn("--cpu-moe", cmd)
        idx = cmd.index("--mmproj")
        self.assertEqual(cmd[idx + 1], str(Path("/models/mmproj.gguf")))

    def test_qwen3_no_think_strips_think_tags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            t = GGUFLocalTranslator("qwen3_8b_mt", model_dir=Path(tmp))
            seen_prompts: list[str] = []

            class _FakeChat:
                def create_chat_completion(self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int) -> JsonValue:
                    seen_prompts.append(str(messages[-1]["content"]))
                    return {"choices": [{"message": {"content": '<think>reasoning</think><block id="0">Hello!</block>'}}]}

            t._llm = _FakeChat()
            req = TranslationRequest(
                regions=(_region(0, "こんにちは"),),
                source_language="ja",
                target_language="en",
            )
            results = t._infer(req)
            self.assertTrue(seen_prompts[0].startswith("/no_think\n"))
            self.assertEqual(results[0].translated_text, "Hello!")

    def test_build_llama_cpp_excludes_translator_cache_from_gpu_eviction(self) -> None:
        from models.translation import local_gguf as local_gguf_mod

        class _FakeLlama:
            def __init__(self, **kwargs: object) -> None:
                self.kwargs = kwargs

            def create_chat_completion(self, **kwargs: object) -> object:
                return {"choices": [{"message": {"content": ""}}]}

        fake_mod = types.ModuleType("llama_cpp")
        fake_mod.Llama = _FakeLlama  # type: ignore[attr-defined]
        excluded_calls: list[tuple[object, ...]] = []

        def _fake_release(*, exclude: tuple[object, ...] = ()) -> None:
            excluded_calls.append(tuple(exclude))

        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            (model_dir / "Hy-MT3-1.8B-Q4_K_M.gguf").write_bytes(b"GGUF")
            translator = GGUFLocalTranslator("hy_mt3_1_8b", model_dir=model_dir)
            with (
                patch.dict(sys.modules, {"llama_cpp": fake_mod}),
                patch.object(local_gguf_mod, "release_onnx_gpu_memory", side_effect=_fake_release),
            ):
                translator._ensure_runtime()

        self.assertEqual(len(excluded_calls), 1)
        self.assertIn(translation_factory.clear_translator_cache, excluded_calls[0])

    def test_close_during_inference_defers_until_the_call_exits(self) -> None:
        self._assert_deferred_close(fail=False)

    def test_close_during_failing_inference_still_closes_once(self) -> None:
        self._assert_deferred_close(fail=True)

    def _assert_deferred_close(self, *, fail: bool) -> None:
        closed = threading.Event()
        inside = threading.Event()
        release = threading.Event()

        with tempfile.TemporaryDirectory() as tmp:
            self._run_deferred_close(Path(tmp), fail, closed, inside, release)

    def _run_deferred_close(
        self,
        model_dir: Path,
        fail: bool,
        closed: threading.Event,
        inside: threading.Event,
        release: threading.Event,
    ) -> None:
        class _HeldModel:
            def create_chat_completion(
                self, *, messages: list[dict[str, str]], temperature: float, max_tokens: int
            ) -> JsonValue:
                del messages, temperature, max_tokens
                inside.set()
                assert release.wait(timeout=5)
                if fail:
                    raise RuntimeError("inference failed")
                return {"choices": [{"message": {"content": "ok"}}]}

            def close(self) -> None:
                closed.set()

        translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=model_dir)
        translator._llm = _HeldModel()  # type: ignore[assignment]
        request = TranslationRequest(
            regions=(_region(0, "hello"),),
            source_language="en",
            target_language="ja",
        )
        errors: list[BaseException] = []

        def _infer() -> None:
            try:
                translator._translate_blocking(request)
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        worker = threading.Thread(target=_infer)
        worker.start()
        self.assertTrue(inside.wait(timeout=5))
        translator.close()
        self.assertFalse(closed.is_set())
        self.assertIsNotNone(translator._llm)
        release.set()
        worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertTrue(closed.is_set())
        self.assertIsNone(translator._llm)
        if fail:
            self.assertEqual(len(errors), 1)
            self.assertIsInstance(errors[0], RuntimeError)
        else:
            self.assertEqual(errors, [])

    def test_queued_inference_reloads_after_deferred_close_and_closes_once(self) -> None:
        inside_first = threading.Event()
        release_first = threading.Event()
        close_counts: list[str] = []

        class _TrackedModel:
            def __init__(self, tag: str) -> None:
                self.tag = tag

            def create_chat_completion(
                self, *, messages: list[dict[str, str]], temperature: float, max_tokens: int
            ) -> JsonValue:
                del messages, temperature, max_tokens
                if self.tag == "first":
                    inside_first.set()
                    assert release_first.wait(timeout=5)
                return {"choices": [{"message": {"content": self.tag}}]}

            def close(self) -> None:
                close_counts.append(self.tag)

        with tempfile.TemporaryDirectory() as tmp:
            translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=Path(tmp))
            first_model = _TrackedModel("first")
            second_model = _TrackedModel("second")
            translator._llm = first_model  # type: ignore[assignment]

            def _reload() -> None:
                if translator._llm is None:
                    translator._llm = second_model  # type: ignore[assignment]

            request = TranslationRequest(
                regions=(_region(0, "hello"),),
                source_language="en",
                target_language="ja",
            )
            results: dict[str, str] = {}
            errors: list[BaseException] = []

            def _call(name: str) -> None:
                try:
                    out = translator._translate_blocking(request)
                    results[name] = out[0].translated_text
                except BaseException as exc:  # noqa: BLE001
                    errors.append(exc)

            with patch.object(translator, "_ensure_runtime", side_effect=_reload):
                t1 = threading.Thread(target=_call, args=("t1",))
                t1.start()
                self.assertTrue(inside_first.wait(timeout=5))

                # Duplicate close() calls while inference is active must close once.
                translator.close()
                translator.close()
                self.assertEqual(close_counts, [])

                t2 = threading.Thread(target=_call, args=("t2",))
                t2.start()

                release_first.set()
                t1.join(timeout=5)
                t2.join(timeout=5)

            self.assertFalse(t1.is_alive())
            self.assertFalse(t2.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(results, {"t1": "first", "t2": "second"})
            self.assertEqual(close_counts, ["first"])
            self.assertIs(translator._llm, second_model)

            translator.close()
            translator.close()
            self.assertEqual(close_counts, ["first", "second"])
            self.assertIsNone(translator._llm)

    def test_streaming_chat_completion_aborts_immediately_on_cancel(self) -> None:
        from core.cancellation import ExecutionCancelledError, _current_cancel_event

        cancel_event = threading.Event()
        yielded = 0

        class _StreamingModel:
            def create_chat_completion(
                self,
                *,
                messages: list[dict[str, object]],
                temperature: float,
                max_tokens: int,
                stream: bool = False,
                repeat_penalty: float = 1.0,
            ) -> object:
                del messages, temperature, max_tokens, repeat_penalty
                assert stream is True

                def _gen():
                    nonlocal yielded
                    for idx in range(100):
                        yielded += 1
                        if idx == 2:
                            cancel_event.set()
                        yield {"choices": [{"delta": {"content": f"tok{idx} "}}]}

                return _gen()

        with tempfile.TemporaryDirectory() as tmp:
            translator = GGUFLocalTranslator("hy_mt3_1_8b", model_dir=Path(tmp))
            translator._llm = _StreamingModel()  # type: ignore[assignment]
            token = _current_cancel_event.set(cancel_event)
            try:
                with self.assertRaises(ExecutionCancelledError):
                    translator._infer(
                        TranslationRequest(
                            regions=(_region(0, "テスト"),),
                            source_language="ja",
                            target_language="pt-BR",
                        )
                    )
            finally:
                _current_cancel_event.reset(token)

        self.assertLessEqual(yielded, 4)

    def test_streaming_chat_completion_stops_on_degenerate_repetition(self) -> None:
        yielded = 0
        unit = "repeticao-em-loop-sem-parar-0123"  # 32 chars

        class _LoopingModel:
            def create_chat_completion(
                self,
                *,
                messages: list[dict[str, object]],
                temperature: float,
                max_tokens: int,
                stream: bool = False,
                repeat_penalty: float = 1.0,
            ) -> object:
                del messages, temperature, max_tokens, repeat_penalty
                assert stream is True

                def _gen():
                    nonlocal yielded
                    for _ in range(200):
                        yielded += 1
                        yield {"choices": [{"delta": {"content": unit}}]}

                return _gen()

        with tempfile.TemporaryDirectory() as tmp:
            translator = GGUFLocalTranslator("hy_mt3_1_8b", model_dir=Path(tmp))
            translator._llm = _LoopingModel()  # type: ignore[assignment]
            results = translator._infer(
                TranslationRequest(
                    regions=(_region(0, "テスト"),),
                    source_language="ja",
                    target_language="pt-BR",
                )
            )

        self.assertEqual(len(results), 1)
        self.assertLess(yielded, 32)

    def test_gguf_respects_forced_cpu_and_zero_layers_and_keeps_own_gpu_retry(self) -> None:
        from dataclasses import replace

        tmp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(tmp_dir.cleanup)
        model_dir = Path(tmp_dir.name)
        (model_dir / "LFM2-350M-ENJP-MT-Q4_0.gguf").write_bytes(b"GGUF")

        # 1. Forced CPU via env forces prefer_gpu=False, n_gpu_layers=0, and skips ONNX eviction.
        for env_key, env_val in (
            ("MINI_BACKEND_ACCELERATION_PROFILE", "cpu"),
            ("MINI_BACKEND_FORCE_DEVICE", "cpu"),
        ):
            with self.subTest(env=f"{env_key}={env_val}"):
                recorded_llama: list[dict[str, object]] = []
                recorded_prefer: list[bool] = []

                class _FakeLlama:
                    def __init__(self, **kwargs: object) -> None:
                        recorded_llama.append(kwargs)

                    def create_chat_completion(self, **kwargs: object) -> object:
                        return {"choices": [{"message": {"content": ""}}]}

                fake_mod = types.ModuleType("llama_cpp")
                fake_mod.Llama = _FakeLlama  # type: ignore[attr-defined]

                def _fake_ready(*, prefer_gpu: bool = True) -> types.ModuleType:
                    recorded_prefer.append(prefer_gpu)
                    return fake_mod

                translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=model_dir)
                clean_env = {
                    k: v
                    for k, v in os.environ.items()
                    if k not in {"MINI_BACKEND_ACCELERATION_PROFILE", "MINI_BACKEND_FORCE_DEVICE", "KOMA_GGUF_BACKEND", "KOMA_LLAMA_SERVER_URL"}
                }
                clean_env[env_key] = env_val
                with (
                    patch.dict(os.environ, clean_env, clear=True),
                    patch("models.translation.local_gguf.ensure_llama_cpp_ready", side_effect=_fake_ready),
                    patch("models.translation.local_gguf.release_onnx_gpu_memory") as evict_mock,
                ):
                    translator._ensure_runtime()

                self.assertEqual(recorded_prefer, [False])
                self.assertEqual(recorded_llama[0]["n_gpu_layers"], 0)
                self.assertIs(recorded_llama[0].get("offload_kqv"), False)
                self.assertIs(recorded_llama[0].get("op_offload"), False)
                evict_mock.assert_not_called()

        # 2. Zero layers configured never retries GPU and passes prefer_gpu=False.
        zero_translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=model_dir)
        zero_translator._config = replace(zero_translator._config, n_gpu_layers=0)
        zero_attempts: list[int] = []

        class _FailingZeroLlama:
            def __init__(self, **kwargs: object) -> None:
                zero_attempts.append(int(kwargs["n_gpu_layers"]))  # type: ignore[arg-type]
                raise RuntimeError("cpu load failed")

        fake_zero_mod = types.ModuleType("llama_cpp")
        fake_zero_mod.Llama = _FailingZeroLlama  # type: ignore[attr-defined]
        clean_auto_env = {
            k: v
            for k, v in os.environ.items()
            if k not in {"MINI_BACKEND_ACCELERATION_PROFILE", "MINI_BACKEND_FORCE_DEVICE", "KOMA_GGUF_BACKEND", "KOMA_LLAMA_SERVER_URL"}
        }
        with (
            patch.dict(os.environ, clean_auto_env, clear=True),
            patch("models.translation.local_gguf.ensure_llama_cpp_ready", return_value=fake_zero_mod) as ready_mock,
        ):
            with self.assertRaises(LocalModelError):
                zero_translator._ensure_runtime()
        ready_mock.assert_called_once_with(prefer_gpu=False)
        self.assertEqual(zero_attempts, [0])

        # 3. Non-forced profile does NOT let ONNX CPU-only status block llama.cpp GPU + retry.
        retry_attempts: list[int] = []

        class _RetryLlama:
            def __init__(self, **kwargs: object) -> None:
                ngl = int(kwargs["n_gpu_layers"])  # type: ignore[arg-type]
                retry_attempts.append(ngl)
                if ngl != 0:
                    raise RuntimeError("vulkan init failed")

            def create_chat_completion(self, **kwargs: object) -> object:
                return {"choices": [{"message": {"content": ""}}]}

        fake_retry_mod = types.ModuleType("llama_cpp")
        fake_retry_mod.Llama = _RetryLlama  # type: ignore[attr-defined]
        from core.device import DeviceInfo

        onnx_cpu_only = DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            acceleration_profile="cpu",
            torch_gpu_available=False,
            onnx_gpu_available=False,
        )
        retry_translator = GGUFLocalTranslator("lfm2_350m_enjp_mt", model_dir=model_dir)
        with (
            patch.dict(os.environ, clean_auto_env, clear=True),
            patch("models.translation.local_gguf.get_device_info", return_value=onnx_cpu_only),
            patch("models.translation.local_gguf.ensure_llama_cpp_ready", return_value=fake_retry_mod) as ready_mock,
            patch("models.translation.local_gguf.release_onnx_gpu_memory"),
        ):
            retry_translator._ensure_runtime()

        ready_mock.assert_called_once_with(prefer_gpu=True)
        self.assertEqual(retry_attempts, [-1, 0])
