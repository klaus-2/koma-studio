from __future__ import annotations

import re
from collections.abc import Mapping
from typing import NamedTuple, TypedDict


class LanguageOption(TypedDict):
    value: str
    label: str


class _Language(NamedTuple):
    name: str
    code: str


_LANGUAGE_REGISTRY: tuple[_Language, ...] = (
    _Language("Korean", "ko"),
    _Language("Japanese", "ja"),
    _Language("Chinese", "zh"),
    _Language("Simplified Chinese", "zh-cn"),
    _Language("Traditional Chinese", "zh-tw"),
    _Language("English", "en"),
    _Language("Russian", "ru"),
    _Language("French", "fr"),
    _Language("German", "de"),
    _Language("Dutch", "nl"),
    _Language("Spanish", "es"),
    _Language("Italian", "it"),
    _Language("Turkish", "tr"),
    _Language("Polish", "pl"),
    _Language("Portuguese", "pt"),
    _Language("Brazilian Portuguese", "pt-br"),
    _Language("Thai", "th"),
    _Language("Vietnamese", "vi"),
    _Language("Indonesian", "id"),
    _Language("Hungarian", "hu"),
    _Language("Finnish", "fi"),
    _Language("Arabic", "ar"),
    _Language("Persian", "fa"),
    _Language("Afrikaans", "af"),
    _Language("Amharic", "am"),
    _Language("Asturian", "ast"),
    _Language("Azerbaijani", "az"),
    _Language("Bashkir", "ba"),
    _Language("Belarusian", "be"),
    _Language("Bulgarian", "bg"),
    _Language("Bengali", "bn"),
    _Language("Tibetan", "bo"),
    _Language("Breton", "br"),
    _Language("Bosnian", "bs"),
    _Language("Catalan", "ca"),
    _Language("Cebuano", "ceb"),
    _Language("Czech", "cs"),
    _Language("Welsh", "cy"),
    _Language("Danish", "da"),
    _Language("Greek", "el"),
    _Language("Estonian", "et"),
    _Language("Fulah", "ff"),
    _Language("Western Frisian", "fy"),
    _Language("Irish", "ga"),
    _Language("Scottish Gaelic", "gd"),
    _Language("Galician", "gl"),
    _Language("Gujarati", "gu"),
    _Language("Hausa", "ha"),
    _Language("Hebrew", "he"),
    _Language("Hindi", "hi"),
    _Language("Croatian", "hr"),
    _Language("Haitian Creole", "ht"),
    _Language("Armenian", "hy"),
    _Language("Igbo", "ig"),
    _Language("Ilocano", "ilo"),
    _Language("Icelandic", "is"),
    _Language("Javanese", "jv"),
    _Language("Georgian", "ka"),
    _Language("Kazakh", "kk"),
    _Language("Khmer", "km"),
    _Language("Kannada", "kn"),
    _Language("Luxembourgish", "lb"),
    _Language("Ganda", "lg"),
    _Language("Lingala", "ln"),
    _Language("Lao", "lo"),
    _Language("Lithuanian", "lt"),
    _Language("Latvian", "lv"),
    _Language("Malagasy", "mg"),
    _Language("Macedonian", "mk"),
    _Language("Malayalam", "ml"),
    _Language("Mongolian", "mn"),
    _Language("Marathi", "mr"),
    _Language("Malay", "ms"),
    _Language("Burmese", "my"),
    _Language("Nepali", "ne"),
    _Language("Norwegian", "no"),
    _Language("Northern Sotho", "ns"),
    _Language("Occitan", "oc"),
    _Language("Odia", "or"),
    _Language("Punjabi", "pa"),
    _Language("Pashto", "ps"),
    _Language("Romanian", "ro"),
    _Language("Sindhi", "sd"),
    _Language("Sinhala", "si"),
    _Language("Slovak", "sk"),
    _Language("Slovenian", "sl"),
    _Language("Somali", "so"),
    _Language("Albanian", "sq"),
    _Language("Serbian", "sr"),
    _Language("Swati", "ss"),
    _Language("Sundanese", "su"),
    _Language("Swedish", "sv"),
    _Language("Swahili", "sw"),
    _Language("Tamil", "ta"),
    _Language("Telugu", "te"),
    _Language("Tagalog", "tl"),
    _Language("Tswana", "tn"),
    _Language("Uyghur", "ug"),
    _Language("Ukrainian", "uk"),
    _Language("Urdu", "ur"),
    _Language("Uzbek", "uz"),
    _Language("Wolof", "wo"),
    _Language("Xhosa", "xh"),
    _Language("Yiddish", "yi"),
    _Language("Yoruba", "yo"),
    _Language("Cantonese", "yue"),
    _Language("Zulu", "zu"),
)

_SOURCE_LANGUAGE_PREFIX: tuple[str, ...] = (
    "ko",
    "ja",
    "fr",
    "zh",
    "en",
    "ru",
    "de",
    "nl",
    "es",
    "it",
)

_TARGET_LANGUAGE_PREFIX: tuple[str, ...] = (
    "en",
    "ko",
    "ja",
    "fr",
    "zh-cn",
    "zh-tw",
    "ru",
    "de",
    "nl",
    "es",
    "it",
    "tr",
    "pl",
    "pt",
    "pt-br",
    "th",
    "vi",
    "hu",
    "id",
    "fi",
    "ar",
    "fa",
)


_NAME_TO_CODE: Mapping[str, str] = {item.name.lower(): item.code for item in _LANGUAGE_REGISTRY}
_CODE_TO_NAME: Mapping[str, str] = {item.code: item.name for item in _LANGUAGE_REGISTRY}

_ALIAS_TO_CODE: Mapping[str, str] = {
    "ptbr": "pt-br",
    "portuguese (br)": "pt-br",
    "portuguese (brazil)": "pt-br",
    "zh-hans": "zh-cn",
    "chinese (simplified)": "zh-cn",
    "zh-hant": "zh-tw",
    "chinese (traditional)": "zh-tw",
    "farsi": "fa",
    "fa-ir": "fa",
    "pes": "fa",
    "persian (farsi)": "fa",
    "detect": "auto",
    "auto-detect": "auto",
    "automatic": "auto",
    "automatico": "auto",
    "detectar": "auto",
}


def normalize_language_code(
    value: str | None,
    default: str = "en",
    allow_auto: bool = False,
) -> str:
    fallback = (default or "en").strip().lower().replace("_", "-")
    if not fallback:
        fallback = "auto" if allow_auto else "en"

    normalized = (value or "").strip().lower().replace("_", "-")
    code = _ALIAS_TO_CODE.get(normalized, _NAME_TO_CODE.get(normalized, normalized))
    if code == "auto":
        return "auto" if allow_auto else fallback
    if code not in _CODE_TO_NAME:
        regional = re.fullmatch(r"([a-z]{2,3}|zh-hans|zh-hant)-(?:[a-z]{2}|[0-9]{3})", code)
        if regional:
            base = regional.group(1)
            code = _ALIAS_TO_CODE.get(base, base)
    return code if code in _CODE_TO_NAME else fallback


def _language_options(prefix: tuple[str, ...]) -> list[LanguageOption]:
    codes = [*prefix, *sorted(_CODE_TO_NAME.keys() - set(prefix))]
    return [{"value": code, "label": _CODE_TO_NAME[code]} for code in codes]


def get_source_language_options() -> list[LanguageOption]:
    return _language_options(_SOURCE_LANGUAGE_PREFIX)


def is_no_space_lang(code: str | None) -> bool:
    if not code:
        return False
    normalized = normalize_language_code(code, default="", allow_auto=True)
    if not normalized or normalized == "auto":
        normalized = str(code).strip().lower().replace("_", "-")
    return normalized.startswith(("zh", "ja", "th"))


def get_target_language_options() -> list[LanguageOption]:
    return _language_options(_TARGET_LANGUAGE_PREFIX)


_RTL_SCRIPT_RE = re.compile(
    r"[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u07FF\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]"
)


def has_rtl_script(text: str | None) -> bool:
    if not text:
        return False
    return bool(_RTL_SCRIPT_RE.search(text))


def get_language_label(code: str) -> str:
    return _CODE_TO_NAME.get(code, code)
