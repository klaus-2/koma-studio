from pathlib import Path
from unittest.mock import patch

import pytest

from core.config import GlossaryTerm, LLMRequestSettings
from core.device import DeviceInfo
from models.translation import local_gguf, local_storage
from models.translation.base_translator import (
    TranslationInputRegion,
    TranslationRequest,
)
from models.translation.index_translate import (
    INDEX_KEY,
    index_batch_prompt,
    index_page_context,
    index_prompt,
    is_suspect_batch_translation,
    parse_index_batch_json,
)
from models.translation.json_types import JsonValue
from pipelines.batch.records import OCRRecord
from pipelines.batch.stages import run_translation_stage


def test_managed_index_checkpoint(tmp_path: Path) -> None:
    filename = "Index-Translate-9B.Q4_K_M.gguf"
    digest = "9cc6758b0007f4cbf42ea3400768cbff91ae74ef8d640e467158348426d33713"
    with (
        patch.object(local_storage, "resolve_local_translation_model_dir", return_value=tmp_path),
        patch.object(local_storage, "ensure_file_from_hf", return_value={
            "path": filename, "sha256": digest, "downloaded": True,
        }) as download,
    ):
        local_storage.ensure_local_translation_model_installed(INDEX_KEY)
    download.assert_called_once_with(
        repo="IndexTeam/Index-Translate-9B-GGUF", candidate_paths=[filename],
        target_path=tmp_path / filename, revision="645939fbab839a656f1bc39975a872bc8ad749f8",
        expected_size=5780090304, expected_sha256=digest,
    )


@pytest.mark.parametrize(("vram", "layers"), [(None, 0), (2, 0), (4, 6), (6, 6), (8, -1)])
def test_index_offload(tmp_path: Path, vram: float | None, layers: int) -> None:
    device = DeviceInfo("test", True, "CPUExecutionProvider", (), vram)
    with (
        patch.object(local_gguf, "get_device_info", return_value=device),
        patch.object(local_gguf, "_resolve_forced_profile", return_value=None),
    ):
        engine = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path)
        cpu = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path, prefer_cpu=True)
        assert engine._effective_n_gpu_layers() == layers
        assert cpu._effective_n_gpu_layers() == 0


def test_index_prompt_uses_only_matching_terms() -> None:
    terms = (
        GlossaryTerm("민수", "Min-su"),
        GlossaryTerm("선배", "Sunbae"),
        GlossaryTerm("art", "craft"),
        GlossaryTerm("A", "A", True),
    )
    assert index_prompt("A", "pt-br", terms) == "请将以下文本翻译为巴西葡萄牙语，直接输出翻译结果，不要进行任何解释。\n\nA"
    assert "민수→Min-su" in index_prompt("민수!", "en", terms)
    assert "선배→Sunbae" in index_prompt("선배가 왔어", "en", terms)
    assert "art→craft" not in index_prompt("This cartoon is great.", "pt-br", terms)
    assert "art→craft" in index_prompt("Modern art is great.", "pt-br", terms)


def test_index_long_text_chunks_and_scales_output_budget(tmp_path: Path) -> None:
    calls: list[tuple[str, int]] = []

    class Chat:
        def create_chat_completion(
            self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int
        ) -> JsonValue:
            content = str(messages[0]["content"])
            calls.append((content, max_tokens))
            return {"choices": [{"message": {"content": f"part-{len(calls)}"}}]}

    engine = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path, prefer_cpu=True)
    engine._llm = Chat()
    long_text = "\n".join(f"Line {i}: " + ("dialogue words " * 20) for i in range(18))

    results = engine._infer(
        TranslationRequest(
            regions=(TranslationInputRegion(id="r0", text=long_text),),
            source_language="en",
            target_language="pt-br",
        )
    )
    assert len(calls) >= 2
    assert all(max_tok > 256 for _, max_tok in calls)
    assert results[0].translated_text == "\n".join(f"part-{i}" for i in range(1, len(calls) + 1))


async def test_index_glossary_bypasses_translation_memory(tmp_path: Path) -> None:
    class FakeStore:
        def get_cached(self, _keys):
            return {}

        def put_cached(self, _rows):
            return 0

        def lookup_tm(self, _keys):
            raise AssertionError("TM lookup must be bypassed for Index with active glossary")

        def put_tm(self, _rows):
            return None

        def bump_tm_hits(self, _keys):
            return None

    class Chat:
        def create_chat_completion(
            self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int
        ) -> JsonValue:
            return {"choices": [{"message": {"content": "Sunbae!"}}]}

    from pipelines.translation_stage import (
        CachedTranslationRequest,
        run_cached_translation,
    )

    engine = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path, prefer_cpu=True)
    engine._llm = Chat()
    result = await run_cached_translation(
        CachedTranslationRequest(
            model_key=INDEX_KEY,
            source_language="ko",
            target_language="en",
            seeds=(
                {
                    "id": "0",
                    "text": "선배!",
                    "source": "manual",
                    "detector_model_key": "",
                    "ocr_model_key": "",
                },
            ),
            translation_mode="default",
            settings=LLMRequestSettings(
                glossary=(GlossaryTerm("선배", "Sunbae"),),
                translation_memory_enabled=True,
            ),
            custom_llm=None,
            prefer_cpu=True,
        ),
        resolve_engine=lambda **_kwargs: engine,
        store=FakeStore(),  # type: ignore[arg-type]
    )
    assert result.records[0]["translated_text"] == "Sunbae!"


async def test_batch_preserves_ids_and_never_translate_and_invalidates_glossary(tmp_path: Path) -> None:
    prompts: list[str] = []

    class Chat:
        def create_chat_completion(
            self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int
        ) -> JsonValue:
            assert temperature == 0
            assert len(messages) == 1 and messages[0]["role"] == "user"
            content = str(messages[0]["content"])
            prompts.append(content)
            assert "KOMA" not in content and "【硬性要求】" in content
            result = "Sunbae!" if "선배→Sunbae" in content else "Senior!"
            return {"choices": [{"message": {"content": result}}]}

    engine = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path, prefer_cpu=True)
    engine._llm = Chat()
    seeds = [
        OCRRecord(id=str(i), text=text, score=1, bbox=[0, 0, 1, 1], source="manual",
                  detector_model_key="", ocr_model_key="")
        for i, text in enumerate(("KOMA 선배!", "", "선배!"))
    ]
    with patch("pipelines.translation_stage.get_translation_engine", return_value=engine):
        for target in ("Sunbae", "Sunbae", "Senior"):
            result = await run_translation_stage(
                model_key=INDEX_KEY, source_language="ko", target_language="en",
                extra_context="", settings=LLMRequestSettings(glossary=(
                    GlossaryTerm("KOMA", "KOMA", True), GlossaryTerm("선배", target),
                )), ocr_regions=seeds, custom_llm=None, neighbor_context="", prefer_cpu=True,
            )
            assert result.model_used == INDEX_KEY
            assert [(r["id"], r["translated_text"]) for r in result.regions] == [
                ("0", f"KOMA {target}!"), ("1", ""), ("2", f"{target}!"),
            ]
    assert len(prompts) == 2


def test_index_single_prompt_never_embeds_neighbor_dialogue_and_keeps_extra_notes() -> None:
    context = index_page_context(
        ("아 XX, 빨리 안 나와?!", "안 나오면 뒤진다"),
        (),
        extra="Keep angry tone.",
        neighbor="Previous line\nSecretTerm line",
    )
    prompt = index_prompt("안 나오면 뒤진다", "en", (), context)
    assert "【上下文】" not in prompt
    assert "아 XX, 빨리 안 나와?!" not in prompt
    assert "Keep angry tone." in prompt
    assert "【源文】\n안 나오면 뒤진다" in prompt

    # Multiline neighbor drops only the line carrying a protected term in the fingerprint.
    filtered = index_page_context(
        ("b1", "b2", "b3", "b4", "b5", "b6"),
        (GlossaryTerm("SecretTerm", "SecretTerm", True),),
        extra="Custom instruction",
        neighbor="Safe neighbor\nSecretTerm leak",
    )
    assert "SecretTerm" not in filtered
    assert "Safe neighbor" in filtered
    late_prompt = index_prompt("b6", "en", (), filtered)
    assert "Custom instruction" in late_prompt


def test_index_batch_json_prompt_parser_and_leakage_guard() -> None:
    prompt = index_batch_prompt(
        [("01", "야XX 빨리 안 나와?!"), ("02", "안 나오면 뒤진다"), ("03", "에휴 쟤는 사람 구실을 언제 할련지..")],
        "en",
        (GlossaryTerm("선배", "Sunbae"),),
        notes=("Keep casual tone",),
    )
    assert '"01": "야XX 빨리 안 나와?!"' in prompt
    assert '"02": "안 나오면 뒤진다"' in prompt
    assert "仅翻译JSON的字符串值" in prompt
    assert "Keep casual tone" in prompt

    parsed = parse_index_batch_json(
        '<think>ok</think>```json\n{"01": "Hey XX, aren\'t you coming out soon?!", "02": "If you don\'t come out, you\'re done for."}\n```',
        ["01", "02", "03"],
    )
    assert parsed == {
        "01": "Hey XX, aren't you coming out soon?!",
        "02": "If you don't come out, you're done for.",
    }
    assert is_suspect_batch_translation(
        "안 나오면 뒤진다",
        "Hey XX, aren't you coming out soon?! If you don't come out, you're done for.",
        ["야XX 빨리 안 나와?!"],
        ["Hey XX, aren't you coming out soon?!"],
    )
    assert not is_suspect_batch_translation(
        "안 나오면 뒤진다",
        "If you don't come out, you're done for.",
        ["야XX 빨리 안 나와?!"],
        ["Hey XX, aren't you coming out soon?!"],
    )


async def test_index_dialogue_batch_json_separates_cache_and_falls_back_on_leak(tmp_path: Path) -> None:
    prompts: list[str] = []

    class Chat:
        def create_chat_completion(
            self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int
        ) -> JsonValue:
            content = str(messages[0]["content"])
            prompts.append(content)
            if '"01"' in content and '"02"' in content:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": (
                                    '<think>ctx</think>{"01": "Hey XX, aren\'t you coming out soon?!", '
                                    '"02": "If you don\'t come out, you\'re done for."}'
                                )
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "If it doesn't come out, you're screwed."}}]}

    engine = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path, prefer_cpu=True)
    engine._llm = Chat()
    bubble_b = OCRRecord(
        id="1", text="안 나오면 뒤진다", score=1, bbox=[0, 0, 1, 1],
        source="manual", detector_model_key="", ocr_model_key="",
    )
    bubble_a = OCRRecord(
        id="0", text="야XX 빨리 안 나와?!", score=1, bbox=[0, 0, 1, 1],
        source="manual", detector_model_key="", ocr_model_key="",
    )
    with patch("pipelines.translation_stage.get_translation_engine", return_value=engine):
        alone = await run_translation_stage(
            model_key=INDEX_KEY, source_language="ko", target_language="en",
            extra_context="", settings=LLMRequestSettings(),
            ocr_regions=[bubble_b], custom_llm=None, neighbor_context="", prefer_cpu=True,
        )
        with_context = await run_translation_stage(
            model_key=INDEX_KEY, source_language="ko", target_language="en",
            extra_context="", settings=LLMRequestSettings(),
            ocr_regions=[bubble_a, bubble_b], custom_llm=None, neighbor_context="", prefer_cpu=True,
        )
    assert alone.regions[0]["translated_text"] == "If it doesn't come out, you're screwed."
    assert with_context.regions[0]["translated_text"] == "Hey XX, aren't you coming out soon?!"
    assert with_context.regions[1]["translated_text"] == "If you don't come out, you're done for."
    assert any('"01"' in prompt and '"02"' in prompt for prompt in prompts)


def test_index_detects_reordered_sentences_between_batch_slots() -> None:
    first = "If you don't come out, you're screwed!"
    second = "When will you grow up?"
    assert is_suspect_batch_translation(
        "야 XX", f"{first} {second}", ["안 나오면 뒤진다"], [f"{second} Hey XX! {first}"]
    )
    assert is_suspect_batch_translation("야 XX", first, ["안 나오면 뒤진다"], [first])
    assert not is_suspect_batch_translation("야 XX", first, ["야 XX"], [first])
    assert not is_suspect_batch_translation("야 XX", first, ["안 나오면 뒤진다"], [f"{second} {first}"])


async def test_index_batch_leak_retranslates_only_contaminated_slot(tmp_path: Path) -> None:
    calls: list[str] = []

    class LeakyBatchChat:
        def create_chat_completion(
            self, *, messages: list[dict[str, object]], temperature: float, max_tokens: int
        ) -> JsonValue:
            content = str(messages[0]["content"])
            calls.append(content)
            if '"01"' in content:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": (
                                    '{"01": "Hey XX, aren\'t you coming out soon?!", '
                                    '"02": "Hey XX, aren\'t you coming out soon?! If you don\'t come out, you\'re screwed."}'
                                )
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "If you don't come out, you're dead."}}]}

    engine = local_gguf.GGUFLocalTranslator(INDEX_KEY, tmp_path, prefer_cpu=True)
    engine._llm = LeakyBatchChat()
    results = engine._infer(
        TranslationRequest(
            regions=(
                TranslationInputRegion(id="r1", text="야XX 빨리 안 나와?!"),
                TranslationInputRegion(id="r2", text="안 나오면 뒤진다"),
            ),
            source_language="ko",
            target_language="en",
        )
    )
    assert results[0].translated_text == "Hey XX, aren't you coming out soon?!"
    assert results[1].translated_text == "If you don't come out, you're dead."
    assert len(calls) == 2
    assert "【上下文】" not in calls[1]

