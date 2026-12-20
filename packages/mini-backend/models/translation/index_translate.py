from __future__ import annotations

import re
from collections.abc import Callable

from core.config import GlossaryTerm

INDEX_KEY = "index_translate_9b"

_TARGETS = {
    "ar": "阿拉伯语", "bg": "保加利亚语", "cs": "捷克语", "da": "丹麦语",
    "de": "德语", "el": "希腊语", "en": "英语", "es": "西班牙语", "fa": "波斯语",
    "fi": "芬兰语", "fr": "法语", "hi": "印地语", "hu": "匈牙利语", "id": "印尼语",
    "it": "意大利语", "ja": "日语", "ko": "韩语", "ms": "马来语", "nl": "荷兰语",
    "no": "书面挪威语", "pl": "波兰语", "pt": "葡萄牙语", "pt-br": "巴西葡萄牙语",
    "ro": "罗马尼亚语", "ru": "俄语", "sk": "斯洛伐克语", "sv": "瑞典语",
    "th": "泰语", "tr": "土耳其语", "uk": "乌克兰语", "vi": "越南语",
    "zh": "中文", "zh-cn": "简体中文", "zh-tw": "繁体中文",
}
INDEX_LANGUAGES = frozenset(_TARGETS)


def _matches_glossary_source(folded_text: str, source: str) -> bool:
    needle = source.strip().casefold()
    if not needle:
        return False
    left = r"(?<![A-Za-z0-9_])" if needle[0].isascii() and needle[0].isalnum() else ""
    right = r"(?![A-Za-z0-9_])" if needle[-1].isascii() and needle[-1].isalnum() else ""
    if left or right:
        return re.search(f"{left}{re.escape(needle)}{right}", folded_text) is not None
    return needle in folded_text


def split_index_text(
    text: str,
    max_tokens: int,
    estimate_fn: Callable[[str], int],
) -> list[str]:
    if max_tokens <= 0 or estimate_fn(text) <= max_tokens:
        return [text]
    chunks: list[str] = []
    current: list[str] = []
    for line in text.splitlines():
        if estimate_fn(line) > max_tokens:
            if current:
                chunks.append("\n".join(current))
                current = []
            step = max(1, int(len(line) * (max_tokens / max(1, estimate_fn(line)))))
            for start in range(0, len(line), step):
                part = line[start : start + step].strip()
                if part:
                    chunks.append(part)
            continue
        candidate = "\n".join([*current, line]) if current else line
        if current and estimate_fn(candidate) > max_tokens:
            chunks.append("\n".join(current))
            current = [line]
        else:
            current.append(line)
    if current:
        chunks.append("\n".join(current))
    return chunks or [text]


def index_prompt(text: str, target: str, glossary: tuple[GlossaryTerm, ...]) -> str:
    language = _TARGETS[target.lower()]
    folded = text.casefold()
    terms = [
        f"{term.source}→{term.target}" for term in glossary
        if not term.never_translate and _matches_glossary_source(folded, term.source)
    ]
    if not terms:
        return f"请将以下文本翻译为{language}，直接输出翻译结果，不要进行任何解释。\n\n{text}"
    return (
        f"请将以下文本翻译成{language}，并且严格遵循所有约束要求。\n\n【源文】\n{text}\n\n"
        f"【约束要求】\n1. 【硬性要求】术语映射：{'，'.join(terms)}\n\n只输出译文，不要有任何额外说明。"
    )
