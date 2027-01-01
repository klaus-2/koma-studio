from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable, Sequence

from core.config import GlossaryTerm

INDEX_KEY = "index_translate_9b"
INDEX_CONTEXT_VERSION = "json-v3"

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

_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")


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


def _clean_context_lines(block: str, protected: list[str]) -> list[str]:
    result: list[str] = []
    for raw in block.splitlines():
        cleaned = " ".join(raw.split())
        if cleaned and not any(term in cleaned.casefold() for term in protected):
            result.append(cleaned)
    return result


def index_user_notes(
    extra: str, glossary: tuple[GlossaryTerm, ...] = ()
) -> tuple[str, ...]:
    """Extract only explicit user-written instructions (never neighboring dialogue lines)."""
    protected = [term.source.casefold() for term in glossary if term.never_translate or term.enforce]
    notes: list[str] = []
    for raw in extra.splitlines():
        stripped = raw.strip()
        if not stripped:
            continue
        if stripped.startswith("[note] "):
            stripped = stripped.removeprefix("[note] ").strip()
        cleaned = " ".join(stripped.split())
        if cleaned and not any(term in cleaned.casefold() for term in protected):
            notes.append(cleaned[:160])
    return tuple(notes[:4])


def index_page_context(
    texts: Iterable[str], glossary: tuple[GlossaryTerm, ...], extra: str = "", neighbor: str = ""
) -> str:
    """Deterministic page-context fingerprint for cache/TM isolation."""
    protected = [term.source.casefold() for term in glossary if term.never_translate or term.enforce]
    extra_lines = [f"[note] {line}" for line in _clean_context_lines(extra, protected)]
    balloons = [" ".join(text.split()) for text in texts if text.strip()]
    balloon_lines = (
        [line for line in balloons if not any(term in line.casefold() for term in protected)]
        if len(balloons) > 1
        else []
    )
    neighbor_lines = _clean_context_lines(neighbor, protected)
    body = [*extra_lines, *balloon_lines, *neighbor_lines]
    if not body:
        return ""
    return "\n".join([f"[version] {INDEX_CONTEXT_VERSION}", *body])


def _extract_notes_from_context(context: str) -> tuple[str, ...]:
    if not context:
        return ()
    notes: list[str] = []
    for line in context.splitlines():
        stripped = line.strip()
        if stripped.startswith("[note] "):
            note = stripped.removeprefix("[note] ").strip()
            if note:
                notes.append(note[:160])
    return tuple(notes[:4])


def _matched_glossary_terms(
    folded_text: str, glossary: tuple[GlossaryTerm, ...]
) -> list[str]:
    return [
        f"{term.source}→{term.target}"
        for term in glossary
        if not term.never_translate and _matches_glossary_source(folded_text, term.source)
    ]


def index_prompt(
    text: str, target: str, glossary: tuple[GlossaryTerm, ...], context: str = ""
) -> str:
    """Official Bilibili Index-Translate single-text / instTrans prompt.

    Never embeds neighboring dialogue lines in an invented tag block because
    Index-Translate 9B treats extra source-language blocks as text to translate.
    """
    language = _TARGETS[target.lower()]
    terms = _matched_glossary_terms(text.casefold(), glossary)
    notes = _extract_notes_from_context(context)
    if not terms and not notes:
        return f"请将以下文本翻译为{language}，直接输出翻译结果，不要进行任何解释。\n\n{text}"
    constraints: list[str] = []
    if terms:
        constraints.append(f"{len(constraints) + 1}. 【硬性要求】术语映射：{'，'.join(terms)}")
    if notes:
        joined_notes = "；".join(notes)[:240]
        constraints.append(f"{len(constraints) + 1}. 【注意】{joined_notes}")
    constraint_block = "\n".join(constraints)
    return (
        f"请将以下文本翻译成{language}，并且严格遵循所有约束要求。\n\n【源文】\n{text}\n\n"
        f"【约束要求】\n{constraint_block}\n\n只输出译文，不要有任何额外说明。"
    )


def index_batch_prompt(
    items: Sequence[tuple[str, str]],
    target: str,
    glossary: tuple[GlossaryTerm, ...],
    notes: Sequence[str] = (),
) -> str:
    """Official structured JSON batch prompt for page-level dialogue context.

    Maps each bubble to an immutable sequential key (``"01"``, ``"02"``, ...) so
    Index-Translate 9B sees surrounding page dialogue in reading order without
    merging neighboring bubbles into a single entry.
    """
    language = _TARGETS[target.lower()]
    payload = {key: text for key, text in items}
    serialized = json.dumps(payload, ensure_ascii=False, indent=2)
    combined_folded = "\n".join(text for _, text in items).casefold()
    terms = _matched_glossary_terms(combined_folded, glossary)
    constraints = [
        "1. 【硬性要求】仅翻译JSON的字符串值，严格保留合法JSON语法和所有原始键名，不得增删或合并键。",
        "2. 【硬性要求】每个键只输出对应那一句的译文，严禁把其他键的内容合并或重复写进当前键。",
    ]
    if terms:
        constraints.append(f"{len(constraints) + 1}. 【硬性要求】术语映射：{'，'.join(terms)}")
    cleaned_notes = [note.strip()[:160] for note in notes if note.strip()][:4]
    if cleaned_notes:
        constraints.append(f"{len(constraints) + 1}. 【注意】{'；'.join(cleaned_notes)[:240]}")
    constraint_block = "\n".join(constraints)
    return (
        f"请将以下JSON中的漫画对话逐条翻译成{language}，并且严格遵循所有约束要求。\n\n"
        f"【源文】\n{serialized}\n\n"
        f"【约束要求】\n{constraint_block}\n\n只输出合法JSON，不要有任何额外说明。"
    )


def parse_index_batch_json(
    raw: str, expected_keys: Sequence[str]
) -> dict[str, str]:
    """Parse JSON key->translation output strictly, returning only valid expected keys."""
    cleaned = _THINK_RE.sub("", raw or "").strip()
    if cleaned.startswith("```"):
        lines = cleaned.splitlines()
        if len(lines) >= 2:
            if lines[0].startswith("```"):
                lines = lines[1:]
            if lines and lines[-1].strip().startswith("```"):
                lines = lines[:-1]
            cleaned = "\n".join(lines).strip()
    parsed: object = None
    try:
        parsed = json.loads(cleaned)
    except (ValueError, RecursionError):
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start >= 0 and end > start:
            try:
                parsed = json.loads(cleaned[start : end + 1])
            except (ValueError, RecursionError):
                parsed = None
    if not isinstance(parsed, dict):
        return {}
    result: dict[str, str] = {}
    for key in expected_keys:
        val = parsed.get(key)
        if isinstance(val, str):
            text = _THINK_RE.sub("", val).strip()
            if text:
                result[key] = text
    return result


def is_suspect_batch_translation(
    source: str,
    translated: str,
    peer_sources: Sequence[str],
    peer_translations: Sequence[str],
) -> bool:
    """Detect cross-bubble leakage or runaway expansion in a JSON batch slot."""
    src = _SPACE_RE.sub(" ", source).strip()
    tgt = _SPACE_RE.sub(" ", translated).strip()
    if not tgt:
        return True
    # Suspicious runaway expansion when translating a short bubble in a multi-bubble batch
    if len(tgt) > max(120, len(src) * 6):
        return True
    tgt_folded = tgt.casefold()
    src_folded = src.casefold()
    sentences = _translated_sentences(translated)
    for peer_src, peer_tgt in zip(peer_sources, peer_translations, strict=False):
        if _SPACE_RE.sub(" ", peer_src).strip().casefold() == src_folded:
            continue
        p_clean = _SPACE_RE.sub(" ", peer_tgt).strip()
        p_folded = p_clean.casefold()
        if len(tgt_folded) >= 16 and tgt_folded == p_folded:
            return True
        if len(p_folded) >= 16 and p_folded in tgt_folded and len(tgt_folded) > len(p_folded) + 6:
            return True
        if len(sentences) > 1 and sentences.intersection(_translated_sentences(peer_tgt)):
            return True
    return False


def _translated_sentences(text: str) -> set[str]:
    parts = re.split(r"[.!?。！？\n]+", text.casefold())
    normalized = (" ".join(re.findall(r"\w+", part)) for part in parts)
    return {sentence for sentence in normalized if len(sentence) >= 16}
