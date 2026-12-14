from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import types
import unittest
from io import BytesIO
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "0"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from models.translation.multimodal import (
    build_balloon_mosaic,
    build_numbered_page_overlay,
    build_prompt_cache_messages,
    run_three_stage_vlm_refine,
)
from models.translation.prompts import format_speaker_tag
from models.translation.providers._llm_base import (
    build_openai_multimodal_payload,
    is_context_length_error,
)
from pipelines.speaker_attribution import (
    BalloonGeometry,
    CharacterDetection,
    CharacterProfile,
    attribute_balloons_to_speakers,
    solve_chapter_character_ilp,
)
from pipelines.translation_memory_compact import (
    CompactMemoryManager,
    evict_history_on_context_error,
)
from pipelines.translation_store import TranslationStore


class Phase3VlmMemorySpeakerTests(unittest.TestCase):
    def test_numbered_overlay_and_balloon_mosaic(self) -> None:
        img = Image.new("RGB", (1600, 1200), (240, 240, 240))
        regions = [(f"r{i}", (i * 50, 40, i * 50 + 40, 100)) for i in range(25)]
        overlay_bytes = build_numbered_page_overlay(img, regions[:5], max_edge=1024)
        with Image.open(BytesIO(overlay_bytes)) as ov:
            self.assertLessEqual(max(ov.size), 1024)

        mosaic_bytes, mapping = build_balloon_mosaic(img, regions, max_crops=20, tile_size=128)
        self.assertEqual(len(mapping), 20)
        self.assertEqual(mapping[0], (1, "r0"))
        with Image.open(BytesIO(mosaic_bytes)) as mos:
            self.assertEqual(mos.width, 4 * 128)
            self.assertEqual(mos.height, 5 * 128)

    def test_prompt_cache_prefix_order_and_multimodal_payload(self) -> None:
        msgs = build_prompt_cache_messages(
            system_rules="RULES",
            glossary_and_memory="GLOSSARY",
            recent_history=[("u1", "a1")],
            current_page_prompt="CURRENT",
            image_bytes=b"png",
        )
        self.assertEqual([m["role"] for m in msgs], ["system", "system", "user", "assistant", "user"])
        payload = build_openai_multimodal_payload(
            model_name="gemini-2.5-flash",
            system_rules="RULES",
            glossary_and_memory="GLOSSARY",
            recent_history=[],
            user_prompt="CURRENT",
            temperature=0.2,
        )
        self.assertEqual(payload["response_format"], {"type": "json_object"})
        self.assertTrue(is_context_length_error(RuntimeError("context_length_exceeded: too many tokens")))

    def test_three_stage_vlm_refine_reorders_and_remaps(self) -> None:
        img = Image.new("RGB", (400, 400), (255, 255, 255))
        regions = [
            ("r_left", (20, 20, 100, 80), "typo1"),
            ("r_right", (220, 20, 320, 80), "typo2"),
        ]

        async def fake_stage1(_img_bytes: bytes, _prompt: str) -> str:
            return json.dumps(
                {
                    "regions": [
                        {"id": "r_right", "text": "fixed2", "order": 1},
                        {"id": "r_left", "text": "fixed1", "order": 2},
                    ]
                }
            )

        seen_order: list[str] = []

        async def fake_stage2(ordered_payload: list[dict[str, object]]) -> dict[str, str]:
            seen_order.extend(str(item["id"]) for item in ordered_payload)
            return {"r_right": "First!", "r_left": "Second!"}

        res = asyncio.run(
            run_three_stage_vlm_refine(
                image=img,
                regions=regions,
                stage1_refine=fake_stage1,
                stage2_translate=fake_stage2,
            )
        )
        self.assertEqual(seen_order, ["r_right", "r_left"])
        self.assertEqual(res.translations_by_id["r_left"], "Second!")
        self.assertEqual(res.translations_by_id["r_right"], "First!")

    def test_compact_memory_auto_compacts_and_persists(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = TranslationStore(Path(tmp) / "store.sqlite3")
            try:
                mgr = CompactMemoryManager(
                    work_id="w1",
                    chapter_id="c1",
                    store=store,
                    token_threshold=20,
                )

                async def fake_sum(full: str) -> str:
                    return f"CHECKPOINT({len(full)})"

                compacted = asyncio.run(
                    mgr.append_page_summary("x " * 120, summarizer=fake_sum)
                )
                self.assertTrue(compacted)
                self.assertTrue(mgr.checkpoint_summary.startswith("CHECKPOINT("))

                reloaded = CompactMemoryManager(work_id="w1", chapter_id="c1", store=store)
                reloaded.load_persisted()
                self.assertEqual(reloaded.checkpoint_summary, mgr.checkpoint_summary)
                self.assertEqual(evict_history_on_context_error([("u1", "a1"), ("u2", "a2")]), [("u2", "a2")])
            finally:
                store.close()

    def test_speaker_ilp_cannot_link_and_balloon_attribution(self) -> None:
        profiles = [
            CharacterProfile(
                id="c1",
                name="Maomao",
                pronouns="she/her",
                register="informal",
                embedding=np.array([1.0, 0.0], dtype=np.float32),
            ),
            CharacterProfile(
                id="c2",
                name="Jinshi",
                pronouns="he/him",
                register="formal",
                embedding=np.array([0.0, 1.0], dtype=np.float32),
            ),
        ]
        detections = [
            CharacterDetection(
                page_index=0,
                detection_id="d1",
                bbox=(10, 10, 80, 120),
                embedding=np.array([0.95, 0.05], dtype=np.float32),
            ),
            CharacterDetection(
                page_index=0,
                detection_id="d2",
                bbox=(200, 10, 280, 120),
                embedding=np.array([0.75, 0.65], dtype=np.float32),
            ),
        ]
        char_map = solve_chapter_character_ilp(detections, profiles, min_similarity=0.35)
        self.assertEqual(char_map["d1"].id, "c1")
        self.assertEqual(char_map["d2"].id, "c2")

        balloons = [
            BalloonGeometry(id="b1", page_index=0, bbox=(20, 130, 100, 180)),
            BalloonGeometry(id="b2", page_index=0, bbox=(210, 130, 300, 180)),
        ]
        assigned = attribute_balloons_to_speakers(balloons, detections, char_map)
        self.assertEqual(len(assigned), 2)
        self.assertEqual(assigned[0].character_name, "Maomao")
        self.assertEqual(assigned[1].character_name, "Jinshi")
        self.assertEqual(
            format_speaker_tag("Jinshi", "he/him", "formal"),
            "[Speaker: Jinshi (he/him/formal)]",
        )

    @staticmethod
    def _sample_speaker_ilp_inputs() -> tuple[list[CharacterDetection], list[CharacterProfile]]:
        profiles = [
            CharacterProfile(
                id="c1",
                name="Maomao",
                pronouns="she/her",
                register="informal",
                embedding=np.array([1.0, 0.0], dtype=np.float32),
            ),
            CharacterProfile(
                id="c2",
                name="Jinshi",
                pronouns="he/him",
                register="formal",
                embedding=np.array([0.0, 1.0], dtype=np.float32),
            ),
        ]
        detections = [
            CharacterDetection(
                page_index=0,
                detection_id="d1",
                bbox=(10, 10, 80, 120),
                embedding=np.array([0.95, 0.05], dtype=np.float32),
            ),
            CharacterDetection(
                page_index=0,
                detection_id="d2",
                bbox=(200, 10, 280, 120),
                embedding=np.array([0.75, 0.65], dtype=np.float32),
            ),
        ]
        return detections, profiles

    def test_speaker_ilp_selects_legacy_pulp_cbc_when_available(self) -> None:
        detections, profiles = self._sample_speaker_ilp_inputs()
        solved_with: list[object] = []

        class FakeSolver:
            def __init__(self, *, msg: bool = False) -> None:
                self.msg = msg

            def available(self) -> bool:
                return True

        class FakeVar:
            def __init__(self, name: str, *, cat: str) -> None:
                self.name = name
                self.cat = cat

            def __rmul__(self, other: float) -> tuple[float, FakeVar]:
                return (other, self)

        class FakeExpr:
            def __init__(self, terms: list[object]) -> None:
                self.terms = terms

            def __le__(self, bound: int) -> tuple[list[object], int]:
                return (self.terms, bound)

        class FakeProblem:
            def __init__(self, name: str, sense: int) -> None:
                self.name = name
                self.sense = sense
                self.items: list[object] = []

            def __iadd__(self, item: object) -> FakeProblem:
                self.items.append(item)
                return self

            def solve(self, solver: object) -> int:
                solved_with.append(solver)
                return 1

        fake_pulp = types.SimpleNamespace(
            LpMaximize=-1,
            LpProblem=FakeProblem,
            LpVariable=FakeVar,
            lpSum=lambda terms: FakeExpr(list(terms)),
            PULP_CBC_CMD=FakeSolver,
            value=lambda var: 1.0 if var.name in {"x_0_0", "x_1_1"} else 0.0,
        )

        with (
            mock.patch.dict(sys.modules, {"pulp": fake_pulp}),
            mock.patch(
                "pipelines.speaker_attribution._solve_with_scipy_milp",
                side_effect=AssertionError("SciPy fallback should not run when legacy CBC is available"),
            ),
        ):
            char_map = solve_chapter_character_ilp(detections, profiles, min_similarity=0.35)

        self.assertEqual(len(solved_with), 1)
        self.assertIsInstance(solved_with[0], FakeSolver)
        self.assertEqual(char_map["d1"].id, "c1")
        self.assertEqual(char_map["d2"].id, "c2")

    def test_speaker_ilp_falls_back_to_scipy_when_pulp_or_cbc_unavailable(self) -> None:
        detections, profiles = self._sample_speaker_ilp_inputs()

        class UnavailableSolver:
            def __init__(self, *, msg: bool = False) -> None:
                self.msg = msg

            def available(self) -> bool:
                return False

        def fail_lp_variable(*_args: object, **_kwargs: object) -> None:
            raise AssertionError("LpVariable must not be built when CBC is unavailable")

        fake_pulp_no_cbc = types.SimpleNamespace(
            PULP_CBC_CMD=UnavailableSolver,
            LpVariable=fail_lp_variable,
        )

        for label, pulp_entry in (
            ("cbc_unavailable", fake_pulp_no_cbc),
            ("pulp_missing", None),
        ):
            with self.subTest(case=label):
                with mock.patch.dict(sys.modules, {"pulp": pulp_entry}):
                    char_map = solve_chapter_character_ilp(detections, profiles, min_similarity=0.35)
                self.assertEqual(char_map["d1"].id, "c1")
                self.assertEqual(char_map["d2"].id, "c2")

    def test_speaker_ilp_propagates_legacy_pulp_solver_errors(self) -> None:
        detections, profiles = self._sample_speaker_ilp_inputs()

        class AvailableSolver:
            def __init__(self, *, msg: bool = False) -> None:
                self.msg = msg

            def available(self) -> bool:
                return True

        class FakeVar:
            def __init__(self, name: str, *, cat: str) -> None:
                self.name = name
                self.cat = cat

            def __rmul__(self, other: float) -> tuple[float, FakeVar]:
                return (other, self)

        class FakeExpr:
            def __init__(self, terms: list[object]) -> None:
                self.terms = terms

            def __le__(self, bound: int) -> tuple[list[object], int]:
                return (self.terms, bound)

        class FailingProblem:
            def __init__(self, name: str, sense: int) -> None:
                self.name = name
                self.sense = sense

            def __iadd__(self, _item: object) -> FailingProblem:
                return self

            def solve(self, _solver: object) -> int:
                raise RuntimeError("cbc solver failed")

        fake_pulp = types.SimpleNamespace(
            LpMaximize=-1,
            LpProblem=FailingProblem,
            LpVariable=FakeVar,
            lpSum=lambda terms: FakeExpr(list(terms)),
            PULP_CBC_CMD=AvailableSolver,
            value=lambda _var: 0.0,
        )

        with (
            mock.patch.dict(sys.modules, {"pulp": fake_pulp}),
            mock.patch(
                "pipelines.speaker_attribution._solve_with_scipy_milp",
                side_effect=AssertionError("SciPy fallback must not swallow solver errors"),
            ),
            self.assertRaisesRegex(RuntimeError, "cbc solver failed"),
        ):
            solve_chapter_character_ilp(detections, profiles, min_similarity=0.35)


if __name__ == "__main__":
    unittest.main()
