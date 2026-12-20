from pathlib import Path
from unittest.mock import patch

import pytest

from core.config import GlossaryTerm, LLMRequestSettings
from core.device import DeviceInfo
from models.translation import local_gguf, local_storage
from models.translation.index_translate import INDEX_KEY, index_prompt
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
    terms = (GlossaryTerm("민수", "Min-su"), GlossaryTerm("A", "A", True))
    assert index_prompt("A", "pt-br", terms) == "请将以下文本翻译为巴西葡萄牙语，直接输出翻译结果，不要进行任何解释。\n\nA"
    assert "민수→Min-su" in index_prompt("민수!", "en", terms)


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
