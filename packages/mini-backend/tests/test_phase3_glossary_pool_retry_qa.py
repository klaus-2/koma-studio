from __future__ import annotations

import asyncio
import os
import sys
import unittest
from pathlib import Path

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.api_key_pool import (
    MAX_KEYS_PER_PROVIDER,
    ApiKeyPool,
    parse_retry_after_seconds,
    redact_api_key,
    redact_secrets_in_text,
)
from pipelines.glossary_miner import (
    GLOSSARY_MINING_CATEGORIES,
    mine_glossary_candidates,
    strip_furigana,
)
from pipelines.translation_masking import plan_masked_segment, reassemble_masked
from pipelines.translation_qa import (
    ROLE_LENGTH_PROFILES,
    audit_chapter_name_consistency,
    build_bilingual_spread_rows,
    build_proofreading_prompt,
    parse_proofreading_response,
    run_translation_qa,
)
from pipelines.translation_retry import translate_with_halving_retry


class Phase3GlossaryPoolRetryQaTests(unittest.TestCase):
    def test_glossary_miner_strips_furigana_and_validates_literal_source(self) -> None:
        self.assertEqual(len(GLOSSARY_MINING_CATEGORIES), 6)
        self.assertEqual(strip_furigana("猫猫(マオマオ)"), "猫猫")
        raw = (
            "NEW TERMS:\n"
            "Person | 猫猫(マオマオ) | Maomao | 小猫 | Protagonist\n"
            "Item | 存在しない剣 | Phantom Sword | - | Hallucinated\n"
        )
        mined = mine_glossary_candidates(raw, ["猫猫が薬を作った。"])
        self.assertEqual(len(mined), 1)
        self.assertEqual(mined[0].category, "Person")
        self.assertEqual(mined[0].source, "猫猫")
        self.assertEqual(mined[0].target, "Maomao")
        self.assertEqual(mined[0].aliases, ("小猫",))

    def test_regex_never_translate_masking(self) -> None:
        seg = plan_masked_segment(
            "Error code SYS-404 detected in sector.",
            [r"/SYS-\d+/"],
        )
        self.assertEqual(len(seg.run_texts), 2)
        restored = reassemble_masked(seg.steps, ["Código de erro", "detectado no setor."])
        self.assertIn("SYS-404", restored)

    def test_api_key_pool_30_slots_rotation_cooldown_and_redaction(self) -> None:
        pool = ApiKeyPool()
        keys = [f"AIzaTestKeyNumber{i:02d}" for i in range(35)]
        count = pool.configure_provider("gemini", keys, mode="round_robin")
        self.assertEqual(count, MAX_KEYS_PER_PROVIDER)

        k1 = pool.acquire("gemini", now=100.0)
        k2 = pool.acquire("gemini", now=100.0)
        self.assertEqual(k1, "AIzaTestKeyNumber00")
        self.assertEqual(k2, "AIzaTestKeyNumber01")

        cooldown = pool.report_error(
            "gemini",
            "AIzaTestKeyNumber00",
            status_code=429,
            error_body="Please retry in 12.5s",
            now=100.0,
        )
        self.assertAlmostEqual(cooldown, 14.0, places=2)
        self.assertAlmostEqual(
            parse_retry_after_seconds(headers={"Retry-After": "10"}),
            11.5,
            places=2,
        )
        self.assertEqual(redact_api_key("AIzaTestKeyNumber00"), "AIza...er00")
        self.assertNotIn(
            "AIzaTestKeyNumber00",
            redact_secrets_in_text("Failed with AIzaTestKeyNumber00", ["AIzaTestKeyNumber00"]),
        )

    def test_halving_retry_and_targeted_single_item_escalation(self) -> None:
        calls: list[tuple[tuple[str, ...], str]] = []

        async def fake_translate(batch, policy):
            ids = tuple(batch)
            calls.append((ids, policy.mode))
            if len(batch) > 1:
                return {batch[0]: f"tr:{batch[0]}"} if batch[0] != "r3" else {}
            if batch[0] == "r3" and policy.mode == "default":
                return {}
            return {batch[0]: f"tr:{batch[0]}({policy.mode})"}

        res = asyncio.run(
            translate_with_halving_retry(
                ["r1", "r2", "r3", "r4"],
                fake_translate,
                id_fn=lambda x: x,
            )
        )
        self.assertEqual(res["r1"], "tr:r1")
        self.assertEqual(res["r2"], "tr:r2(default)")
        self.assertEqual(res["r3"], "tr:r3(temp_up)")
        self.assertEqual(res["r4"], "tr:r4(default)")
        self.assertTrue(any(mode == "temp_up" for _, mode in calls))

    def test_qa_structure_role_profiles_name_consistency_and_spread(self) -> None:
        self.assertEqual(ROLE_LENGTH_PROFILES["dialogue"], 1.7)
        self.assertEqual(ROLE_LENGTH_PROFILES["narration"], 2.2)
        self.assertEqual(ROLE_LENGTH_PROFILES["sfx"], 1.3)
        self.assertEqual(ROLE_LENGTH_PROFILES["signboard"], 1.9)

        outcome = run_translation_qa(
            "Line 1\nLine 2\nLine 3\nWait?",
            "Linha única.",
            target_language="pt-br",
            translation_mode="default",
            region_role="dialogue",
            check_structure=True,
        )
        self.assertIn("LINE_COUNT_MISMATCH", outcome.flags)
        self.assertIn("PUNCTUATION_MISMATCH", outcome.flags)

        findings = audit_chapter_name_consistency(
            [
                ("r1", "猫猫", "Maomao said yes"),
                ("r2", "猫猫", "Maomao smiled"),
                ("r3", "猫猫", "Maumau ran"),
            ]
        )
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0].majority_rendering, "Maomao")
        self.assertEqual(findings[0].divergent_id, "r3")

        prompt = build_proofreading_prompt([("r1", "原", "draft")], "pt-BR")
        self.assertIn("Proofread", prompt)
        parsed = parse_proofreading_response('{"corrections":[{"id":"r1","text":"final"}]}')
        self.assertEqual(parsed, {"r1": "final"})

        rows = build_bilingual_spread_rows([("r1", "原", "final", "dialogue", ())])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].translated, "final")


if __name__ == "__main__":
    unittest.main()
