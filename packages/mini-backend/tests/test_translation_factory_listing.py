
from __future__ import annotations

from pathlib import Path
import sys
import unittest
from unittest.mock import patch

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core.languages import get_language_label, normalize_language_code
from models.translation import factory, lang_codes
from models.translation.factory import list_translation_models
from models.translation.gguf_manifests import GGUFModelConfig


class TranslationFactoryListingTests(unittest.TestCase):
    def test_custom_gguf_keeps_its_directional_manifest(self) -> None:
        config = GGUFModelConfig("test.gguf", frozenset({"yue"}), frozenset({"pt-br"}))
        self.addCleanup(factory.refresh_custom_gguf_models)
        with patch.object(factory, "load_custom_gguf_configs", return_value={"custom_test": config}):
            option = next(item for item in list_translation_models() if item["key"] == "custom_test")
        self.assertEqual(option.get("source_languages"), ["yue"])
        self.assertEqual(option.get("target_languages"), ["pt-br"])

    def test_service_codes_are_resolved_at_the_provider_boundary(self) -> None:
        self.assertEqual(lang_codes._google_lang("ns"), "nso")
        self.assertEqual(lang_codes._google_lang("no"), "no")
        self.assertEqual(lang_codes._microsoft_target_lang("ns"), "nso")
        self.assertEqual(lang_codes._microsoft_source_lang("no"), "nb")
        self.assertEqual(lang_codes._microsoft_source_lang("PT_BR"), "pt")
        self.assertEqual(lang_codes._deepl_source_lang("pt-br"), "PT")
        self.assertEqual(lang_codes._deepl_target_lang("pt-br"), "PT-BR")
        self.assertEqual(lang_codes._deepl_target_lang("zh-Hant"), "ZH-HANT")
        self.assertEqual(lang_codes._deepl_target_lang("no"), "NB")
        self.assertEqual(lang_codes._yandex_source_lang("pt-br"), "pt")
        self.assertEqual(lang_codes._libretranslate_target_lang("pt-br"), "pt")

    def test_local_language_codes_and_names_round_trip(self) -> None:
        models = {option["key"]: option for option in list_translation_models()}
        for key in ("m2m100_1_2b_ct2", "hunyuan_7b_mt_v1_0", "nllb-200-600m-int8"):
            model = models[key]
            assert "source_languages" in model and "target_languages" in model
            for code in set(model["source_languages"]) | set(model["target_languages"]):
                with self.subTest(model=key, code=code):
                    normalized = normalize_language_code(code.upper(), default="auto", allow_auto=True)
                    self.assertEqual(normalized, code)
                    self.assertEqual(normalize_language_code(get_language_label(code), default="ja"), code)

    def test_language_aliases_regions_and_fallbacks(self) -> None:
        for raw, expected in {
            " PT_BR ": "pt-br", "pt-PT": "pt", "ptbr": "pt-br", "zh-Hant": "zh-tw",
            "zh_Hant_HK": "zh-tw", "zh-Hans-CN": "zh-cn", "zh": "zh", "pes": "fa",
            "ast": "ast", "ceb": "ceb", "ILO": "ilo", "yue-HK": "yue",
        }.items():
            with self.subTest(raw=raw):
                self.assertEqual(normalize_language_code(raw, default="ja"), expected)
        for invalid in (None, "", "zz", "???", "zhgarbage", "zh-invalid", "*", "44"):
            with self.subTest(invalid=invalid):
                self.assertEqual(normalize_language_code(invalid, default="ja"), "ja")
                self.assertEqual(normalize_language_code(invalid, default="auto", allow_auto=True), "auto")
        for sentinel in ("auto", "detect", "auto-detect", "automatico", "detectar"):
            self.assertEqual(normalize_language_code(sentinel, allow_auto=True), "auto")
            self.assertEqual(normalize_language_code(sentinel, default="pt-br"), "pt-br")

    def test_llm_entries_carry_provider_and_default_api_base(self) -> None:
        listings = {
            option["key"]: option for option in list_translation_models()
        }

        gpt = listings["gpt_4_1"]
        self.assertEqual(gpt["provider"], "openai")
        self.assertEqual(gpt["default_api_base"], "https://api.openai.com/v1")

        gemini = listings["gemini_2_5_flash"]
        self.assertEqual(gemini["provider"], "gemini")
        self.assertEqual(
            gemini["default_api_base"],
            "https://generativelanguage.googleapis.com/v1beta/models",
        )

        claude = listings["claude_3_7_sonnet"]
        self.assertEqual(claude["provider"], "anthropic")
        self.assertEqual(
            claude["default_api_base"], "https://api.anthropic.com/v1/messages"
        )

        self.assertEqual(listings["deepseek_v3"]["provider"], "deepseek")
        self.assertEqual(
            listings["deepseek_v3"]["default_api_base"],
            "https://api.deepseek.com/v1",
        )
        self.assertEqual(listings["grok_2_vision"]["provider"], "grok")
        self.assertEqual(
            listings["grok_2_vision"]["default_api_base"], "https://api.x.ai/v1"
        )
        self.assertEqual(listings["z_ai_glm_4_5v"]["provider"], "z_ai")
        self.assertEqual(
            listings["z_ai_glm_4_5v"]["default_api_base"],
            "https://api.z.ai/api/paas/v4",
        )

    def test_non_llm_entries_omit_destination_fields(self) -> None:
        listings = {
            option["key"]: option for option in list_translation_models()
        }

        for key in ("google_translate", "sugoi_v4_ja_en_ct2", "opus-mt-ja-en"):
            self.assertNotIn("provider", listings[key])
            self.assertNotIn("default_api_base", listings[key])

    def test_listings_never_leak_env_values(self) -> None:
        for option in list_translation_models():
            for value in option.values():
                self.assertNotIn("sk-", str(value).lower())
            if "default_api_base" in option:
                self.assertTrue(option["default_api_base"].startswith("https://"))

if __name__ == "__main__":
    unittest.main()
