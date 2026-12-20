from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import re
import unicodedata
from typing import Literal


@dataclass(frozen=True, slots=True)
class MaskStep:
    kind: Literal["term", "literal", "run"]
    text: str
    pre: str = ""
    post: str = ""
    replacement: str | None = None


@dataclass(frozen=True, slots=True)
class MaskedSegment:
    steps: tuple[MaskStep, ...]
    run_texts: tuple[str, ...]


_KOREAN_SUFFIX = re.compile(
    r"(?:으로부터|에게서|한테서|이라고|이라는|입니다|이에요|예요|에서|에게|한테|까지|부터|처럼|보다|으로|께서|[은는이가을를의에께도만와과로라야아])"
    r"(?:도|만|는|은)?(?!\w)"
)


def _compile_regex_fragment(raw: str) -> str | None:
    pattern = raw.strip()
    if len(pattern) >= 2 and pattern.startswith("/") and pattern.endswith("/"):
        pattern = pattern[1:-1]
    if not pattern:
        return None
    try:
        re.compile(pattern, re.IGNORECASE)
        return f"(?:{pattern})"
    except re.error:
        return None


def _is_cjk_char(char: str) -> bool:
    code = ord(char)
    return (
        0x3040 <= code <= 0x30FF
        or 0x3400 <= code <= 0x4DBF
        or 0x4E00 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0xFF66 <= code <= 0xFF9F
    )


def _literal_term_fragment(term: str) -> str:
    escaped = r"\s+".join(re.escape(word) for word in term.split())
    if any("가" <= char <= "힣" for char in term):
        return rf"(?<!\w){escaped}(?=$|\W|{_KOREAN_SUFFIX.pattern})"
    left = "" if _is_cjk_char(term[0]) else r"(?<!\w)"
    right = "" if _is_cjk_char(term[-1]) else r"(?!\w)"
    return f"{left}{escaped}{right}"


def build_term_pattern(
    terms: Sequence[str],
    *,
    regex_patterns: Sequence[str] = (),
    literal_sources: frozenset[str] = frozenset(),
) -> re.Pattern[str]:
    fragments: list[str] = []
    literal_terms = sorted(
        (term.strip() for term in terms if term.strip()),
        key=len,
        reverse=True,
    )
    for term in literal_terms:
        if term not in literal_sources and len(term) >= 3 and term.startswith("/") and term.endswith("/"):
            compiled = _compile_regex_fragment(term)
            if compiled is not None:
                fragments.append(compiled)
            continue
        fragments.append(_literal_term_fragment(term))
    for raw_pat in regex_patterns:
        compiled = _compile_regex_fragment(raw_pat)
        if compiled is not None:
            fragments.append(compiled)
    if not fragments:
        return re.compile(r"(?!x)x")
    return re.compile("(" + "|".join(fragments) + ")", re.IGNORECASE)


def _add_plain(
    chunk: str,
    steps: list[MaskStep],
    run_pos: dict[str, int],
    run_texts: list[str],
) -> None:
    core = chunk.strip()
    if not core or not any(ch.isalnum() for ch in core):
        steps.append(MaskStep(kind="literal", text=chunk))
        return
    pre = chunk[: len(chunk) - len(chunk.lstrip())]
    post = chunk[len(chunk.rstrip()) :]
    if core not in run_pos:
        run_pos[core] = len(run_texts)
        run_texts.append(core)
    steps.append(MaskStep(kind="run", text=core, pre=pre, post=post))


def plan_masked_segment(
    text: str,
    terms: Sequence[str],
    *,
    regex_patterns: Sequence[str] = (),
    replacements: Mapping[str, str] | None = None,
) -> MaskedSegment:
    steps: list[MaskStep] = []
    run_texts: list[str] = []
    run_pos: dict[str, int] = {}
    if replacements:
        text = unicodedata.normalize("NFC", text)
    replacement_by_fold = {
        source.casefold(): target
        for source, target in (replacements or {}).items()
    }
    if any(term.strip() for term in terms) or any(pat.strip() for pat in regex_patterns):
        pattern = build_term_pattern(
            terms, regex_patterns=regex_patterns, literal_sources=frozenset(replacements or ())
        )
        pos = 0
        for match in pattern.finditer(text):
            if match.start() < pos:
                continue
            if match.start() > pos:
                _add_plain(text[pos : match.start()], steps, run_pos, run_texts)
            pos = match.end()
            matched = match.group(0)
            replacement = replacement_by_fold.get(" ".join(matched.split()).casefold())
            if matched and "가" <= matched[-1] <= "힣":
                suffix = _KOREAN_SUFFIX.match(text, pos)
                if suffix:
                    pos = suffix.end()
            steps.append(MaskStep(kind="term", text=text[match.start():pos], replacement=replacement))
        if pos < len(text):
            _add_plain(text[pos:], steps, run_pos, run_texts)
    else:
        _add_plain(text, steps, run_pos, run_texts)
    return MaskedSegment(steps=tuple(steps), run_texts=tuple(run_texts))


def reassemble_masked(
    steps: Sequence[MaskStep], run_translations: Sequence[str]
) -> str:
    parts: list[str] = []
    run_index = 0
    translation_by_core: dict[str, str] = {}
    for step in steps:
        if step.kind == "term":
            parts.append(step.replacement if step.replacement is not None else step.text)
            continue
        if step.kind != "run":
            parts.append(step.text)
            continue
        if step.text not in translation_by_core:
            translation_by_core[step.text] = run_translations[run_index]
            run_index += 1
        parts.append(f"{step.pre}{translation_by_core[step.text]}{step.post}")
    return "".join(parts)
