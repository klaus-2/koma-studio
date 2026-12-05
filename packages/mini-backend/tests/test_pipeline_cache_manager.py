from __future__ import annotations

from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

import pipelines.cache_manager as cache_manager
from pipelines.cache_manager import CacheManager
from pipelines.cache_primitives import json_bytes


class PipelineCacheManagerTests(unittest.TestCase):
    def test_ocr_cache_supports_exact_and_fuzzy_bbox_matching(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)
        key = manager.build_ocr_cache_key(
            image_bytes=b"image-a",
            language="ja",
            model_key="easyocr",
            working_mp=24.0,
            ocr_clean_enabled=False,
        )

        cached_count = manager.cache_ocr_results(
            key,
            [
                {
                    "id": "det-1",
                    "bbox": [10, 20, 30, 40],
                    "text": "hello",
                    "score": 0.9,
                    "source": "model",
                    "detector_model_key": "detector-a",
                    "ocr_model_key": "easyocr",
                },
            ],
        )
        self.assertEqual(cached_count, 1)

        exact_hits, exact_missing = manager.get_cached_ocr_for_regions(
            key,
            [
                {
                    "id": "det-exact",
                    "bbox": [10, 20, 30, 40],
                    "source": "model",
                    "detector_model_key": "detector-a",
                },
            ],
        )
        self.assertEqual(exact_missing, [])
        self.assertEqual(exact_hits["det-exact"]["text"], "hello")

        fuzzy_hits, fuzzy_missing = manager.get_cached_ocr_for_regions(
            key,
            [
                {
                    "id": "det-fuzzy",
                    "bbox": [13, 24, 32, 42],
                    "source": "model",
                    "detector_model_key": "detector-a",
                },
            ],
        )
        self.assertEqual(fuzzy_missing, [])
        self.assertEqual(fuzzy_hits["det-fuzzy"]["text"], "hello")

    def test_translation_cache_validates_source_text(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)
        key = manager.build_translation_cache_key(
            model_key="gpt_4_1_mini",
            source_language="ja",
            target_language="en",
            extra_context="context",
        )
        cached_count = manager.cache_translation_results(
            key,
            [
                {
                    "id": "r1",
                    "source_text": "こんにちは",
                    "translated_text": "hello",
                    "translation_notes": ["NT: saudação casual"],
                    "source": "model",
                    "detector_model_key": "",
                    "ocr_model_key": "easyocr",
                    "translator_model_key": "gpt_4_1_mini",
                },
            ],
        )
        self.assertEqual(cached_count, 1)

        hits, missing = manager.get_cached_translations_for_regions(
            key,
            [
                {
                    "id": "r1",
                    "text": "こんにちは",
                    "source": "model",
                    "detector_model_key": "",
                    "ocr_model_key": "easyocr",
                },
            ],
        )
        self.assertEqual(missing, [])
        self.assertEqual(hits["r1"]["translated_text"], "hello")
        self.assertEqual(hits["r1"]["translation_notes"], ["NT: saudação casual"])

        hits_after_change, missing_after_change = manager.get_cached_translations_for_regions(
            key,
            [
                {
                    "id": "r1",
                    "text": "こんばんは",
                    "source": "model",
                    "detector_model_key": "",
                    "ocr_model_key": "easyocr",
                },
            ],
        )
        self.assertEqual(hits_after_change, {})
        self.assertEqual(len(missing_after_change), 1)

    def test_cache_entry_expires_by_ttl(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)
        key = manager.build_translation_cache_key(
            model_key="gpt_4_1_mini",
            source_language="ja",
            target_language="en",
            extra_context="",
        )
        manager.cache_translation_results(
            key,
            [
                {
                    "id": "r1",
                    "source_text": "a",
                    "translated_text": "b",
                    "translation_notes": ["NT: cached"],
                    "source": "model",
                    "detector_model_key": "",
                    "ocr_model_key": "",
                    "translator_model_key": "gpt_4_1_mini",
                },
            ],
        )

        # Age every entry past the TTL through the store's own clock.
        aged: dict[str, float] = {}
        for store_key, store_entry in manager._cache._entries.items():  # noqa: SLF001
            aged[store_key] = time.monotonic() - 1
        manager._cache._expiry_order.update(aged)  # noqa: SLF001
        for store_key, deadline in aged.items():  # noqa: SLF001
            manager._cache._entries[store_key] = manager._cache._entries[  # noqa: SLF001
                store_key
            ].__class__(expires_at=deadline, value=manager._cache._entries[store_key].value, size_bytes=manager._cache._entries[store_key].size_bytes)  # noqa: SLF001
        hits, missing = manager.get_cached_translations_for_regions(
            key,
            [{"id": "r1", "text": "a", "source": "model", "detector_model_key": "", "ocr_model_key": ""}],
        )
        self.assertEqual(hits, {})
        self.assertEqual(len(missing), 1)

    def test_translation_cache_key_changes_when_notes_toggle_changes(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)
        base_key = manager.build_translation_cache_key(
            model_key="gpt_4_1_mini",
            source_language="ja",
            target_language="pt-br",
            extra_context="ctx",
            llm_settings={"translation_notes_enabled": True},
        )
        notes_off_key = manager.build_translation_cache_key(
            model_key="gpt_4_1_mini",
            source_language="ja",
            target_language="pt-br",
            extra_context="ctx",
            llm_settings={"translation_notes_enabled": False},
        )

        self.assertNotEqual(base_key, notes_off_key)

    def test_translation_cache_key_hashes_tuple_settings(self) -> None:
        # LLMRequestSettings is a frozen dataclass: callers hash asdict()
        # output, which carries tuples rather than JSON lists.
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)

        def key_for(chain: object) -> str:
            return manager.build_translation_cache_key(
                model_key="gpt_4_1_mini",
                source_language="ja",
                target_language="pt-br",
                extra_context="ctx",
                llm_settings={"translation_fallback_chain": chain},
            )

        self.assertEqual(key_for(("deepl", "claude")), key_for(["deepl", "claude"]))
        self.assertNotEqual(key_for(("deepl", "claude")), key_for(()))

    def test_ocr_cache_key_changes_with_working_resolution_policy(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)
        base = manager.build_ocr_cache_key(
            image_bytes=b"image-a",
            language="ja",
            model_key="easyocr",
            working_mp=24.0,
            ocr_clean_enabled=False,
        )
        self.assertEqual(
            manager.build_ocr_cache_key(
                image_bytes=b"image-a",
                language="ja",
                model_key="easyocr",
                working_mp=24.0,
                ocr_clean_enabled=False,
            ),
            base,
        )
        self.assertNotEqual(
            manager.build_ocr_cache_key(
                image_bytes=b"image-a",
                language="ja",
                model_key="easyocr",
                working_mp=12.0,
                ocr_clean_enabled=False,
            ),
            base,
        )
        self.assertNotEqual(
            manager.build_ocr_cache_key(
                image_bytes=b"image-a",
                language="ja",
                model_key="easyocr",
                working_mp=24.0,
                ocr_clean_enabled=True,
            ),
            base,
        )

    def test_cache_evicts_oldest_entries_when_limit_is_exceeded(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=1, bbox_tolerance_px=5)
        key_a = manager.build_ocr_cache_key(
            image_bytes=b"image-a",
            language="ja",
            model_key="easyocr",
            working_mp=24.0,
            ocr_clean_enabled=False,
        )
        key_b = manager.build_ocr_cache_key(
            image_bytes=b"image-b",
            language="ja",
            model_key="easyocr",
            working_mp=24.0,
            ocr_clean_enabled=False,
        )

        manager.cache_ocr_results(
            key_a,
            [{"id": "a", "bbox": [1, 1, 2, 2], "text": "x", "score": 1.0, "source": "model", "detector_model_key": "", "ocr_model_key": "easyocr"}],
        )
        manager.cache_ocr_results(
            key_b,
            [{"id": "b", "bbox": [3, 3, 4, 4], "text": "y", "score": 1.0, "source": "model", "detector_model_key": "", "ocr_model_key": "easyocr"}],
        )

        self.assertEqual(len(manager._cache), 1)  # noqa: SLF001
        self.assertIn(f"ocr:{key_b}", manager._cache._entries)  # noqa: SLF001
        self.assertNotIn(f"ocr:{key_a}", manager._cache._entries)  # noqa: SLF001

    def test_incremental_writes_only_serialize_new_records(self) -> None:
        manager = CacheManager(ttl_seconds=1800, max_entries=16, bbox_tolerance_px=5)
        ocr_key = manager.build_ocr_cache_key(
            image_bytes=b"image-inc",
            language="ja",
            model_key="easyocr",
            working_mp=24.0,
            ocr_clean_enabled=False,
        )
        initial_records = [
            {
                "id": f"det-{idx}",
                "bbox": [idx * 10, 0, idx * 10 + 5, 10],
                "text": f"text-{idx}",
                "score": 0.95,
                "source": "model",
                "detector_model_key": "det-a",
                "ocr_model_key": "easyocr",
            }
            for idx in range(5)
        ]
        self.assertEqual(manager.cache_ocr_results(ocr_key, initial_records), 5)

        seen_payloads: list[object] = []

        def spy_json_bytes(payload: object) -> bytes:
            seen_payloads.append(payload)
            return json_bytes(payload)

        new_record = {
            "id": "det-5",
            "bbox": [50, 0, 55, 10],
            "text": "text-5",
            "score": 0.99,
            "source": "model",
            "detector_model_key": "det-a",
            "ocr_model_key": "easyocr",
        }
        with patch.object(cache_manager, "json_bytes", side_effect=spy_json_bytes):
            self.assertEqual(manager.cache_ocr_results(ocr_key, [new_record]), 1)

        self.assertEqual(len(seen_payloads), 1)
        self.assertIsInstance(seen_payloads[0], dict)
        self.assertEqual(len(seen_payloads[0]), 1)

        tr_key = manager.build_translation_cache_key(
            model_key="gpt_4_1_mini",
            source_language="ja",
            target_language="en",
            extra_context="",
        )
        initial_tr = [
            {
                "id": f"r{idx}",
                "source_text": f"src-{idx}",
                "translated_text": f"dst-{idx}",
                "translation_notes": [],
                "source": "model",
                "detector_model_key": "",
                "ocr_model_key": "easyocr",
                "translator_model_key": "gpt_4_1_mini",
            }
            for idx in range(4)
        ]
        self.assertEqual(manager.cache_translation_results(tr_key, initial_tr), 4)

        seen_payloads.clear()
        new_tr = {
            "id": "r4",
            "source_text": "src-4",
            "translated_text": "dst-4",
            "translation_notes": ["note"],
            "source": "model",
            "detector_model_key": "",
            "ocr_model_key": "easyocr",
            "translator_model_key": "gpt_4_1_mini",
        }
        with patch.object(cache_manager, "json_bytes", side_effect=spy_json_bytes):
            self.assertEqual(manager.cache_translation_results(tr_key, [new_tr]), 1)

        self.assertEqual(len(seen_payloads), 1)
        self.assertIsInstance(seen_payloads[0], dict)
        self.assertEqual(len(seen_payloads[0]), 1)

    def test_overwrite_and_trim_update_tracked_size_bytes_and_enforce_max_bytes(self) -> None:
        rec_a = {
            "id": "r1",
            "bbox": [1, 2, 3, 4],
            "text": "short",
            "score": 0.9,
            "source": "model",
            "detector_model_key": "",
            "ocr_model_key": "easyocr",
        }
        rec_a_updated = {**rec_a, "text": "much longer replacement text"}
        rec_b = {
            "id": "r2",
            "bbox": [5, 6, 7, 8],
            "text": "second",
            "score": 0.9,
            "source": "model",
            "detector_model_key": "",
            "ocr_model_key": "easyocr",
        }
        rec_c = {
            "id": "r3",
            "bbox": [9, 10, 11, 12],
            "text": "third",
            "score": 0.9,
            "source": "model",
            "detector_model_key": "",
            "ocr_model_key": "easyocr",
        }

        size_a = len(json_bytes({"1_2_3_4": rec_a}))
        size_a_updated = len(json_bytes({"1_2_3_4": rec_a_updated}))
        size_b = len(json_bytes({"5_6_7_8": rec_b}))
        size_c = len(json_bytes({"9_10_11_12": rec_c}))

        manager = CacheManager(
            ttl_seconds=1800,
            max_entries=16,
            max_blocks_per_entry=2,
            max_bytes=size_a_updated + size_b + 50,
        )
        key = manager.build_ocr_cache_key(
            image_bytes=b"image-size",
            language="ja",
            model_key="easyocr",
            working_mp=24.0,
            ocr_clean_enabled=False,
        )
        storage_key = f"ocr:{key}"

        self.assertEqual(manager.cache_ocr_results(key, [rec_a]), 1)
        self.assertEqual(manager._cache._entries[storage_key].size_bytes, size_a)  # noqa: SLF001

        # Overwrite same bbox key: size must reflect only the new record.
        self.assertEqual(manager.cache_ocr_results(key, [rec_a_updated]), 1)
        self.assertEqual(manager._cache._entries[storage_key].size_bytes, size_a_updated)  # noqa: SLF001

        # Add second block: total is sum of both.
        self.assertEqual(manager.cache_ocr_results(key, [rec_b]), 1)
        self.assertEqual(
            manager._cache._entries[storage_key].size_bytes,  # noqa: SLF001
            size_a_updated + size_b,
        )

        # Add third block with max_blocks_per_entry=2: oldest (rec_a_updated) is trimmed.
        self.assertEqual(manager.cache_ocr_results(key, [rec_c]), 1)
        entry = manager._cache._entries[storage_key]  # noqa: SLF001
        self.assertEqual(entry.size_bytes, size_b + size_c)
        self.assertEqual(entry.value.total_bytes, size_b + size_c)
        self.assertEqual(set(entry.value.blocks.keys()), {"5_6_7_8", "9_10_11_12"})

        # Oversized record exceeding max_bytes must be rejected.
        oversized = {**rec_c, "bbox": [20, 20, 30, 30], "text": "x" * 2000}
        self.assertEqual(manager.cache_ocr_results(key, [oversized]), 0)
        self.assertEqual(manager._cache._entries[storage_key].size_bytes, size_b + size_c)  # noqa: SLF001


if __name__ == "__main__":
    unittest.main()
