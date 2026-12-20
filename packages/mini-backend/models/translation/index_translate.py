from __future__ import annotations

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


def index_prompt(text: str, target: str, glossary: tuple[GlossaryTerm, ...]) -> str:
    language = _TARGETS[target.lower()]
    folded = text.casefold()
    terms = [
        f"{term.source}→{term.target}" for term in glossary
        if not term.never_translate and term.source.casefold() in folded
    ]
    if not terms:
        return f"请将以下文本翻译为{language}，直接输出翻译结果，不要进行任何解释。\n\n{text}"
    return (
        f"请将以下文本翻译成{language}，并且严格遵循所有约束要求。\n\n【源文】\n{text}\n\n"
        f"【约束要求】\n1. 【硬性要求】术语映射：{'，'.join(terms)}\n\n只输出译文，不要有任何额外说明。"
    )
