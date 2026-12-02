"""Never-translate masking — prose-run split for local engines.

The protected terms are the glossary's ``never_translate`` sources. The text is split into steps — protected term occurrences, literal
free runs (no alnum content) and translatable runs carrying their original
pre/post whitespace — so the model only ever sees pure prose runs, never
sentinels or tokens. Reassembly restores the terms verbatim with the exact
original whitespace (parity).
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
import re
from typing import Literal


@dataclass(frozen=True, slots=True)
class MaskStep:
    kind: Literal["term", "literal", "run"]
    text: str
    pre: str = ""
    post: str = ""


@dataclass(frozen=True, slots=True)
class MaskedSegment:
    steps: tuple[MaskStep, ...]
    run_texts: tuple[str, ...]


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


def build_term_pattern(
    terms: Sequence[str],
    *,
    regex_patterns: Sequence[str] = (),
) -> re.Pattern[str]:
    """Case-insensitive word-boundary alternation, longest term first."""
    fragments: list[str] = []
    literal_terms = sorted(
        (term.strip() for term in terms if term.strip()),
        key=len,
        reverse=True,
    )
    for term in literal_terms:
        if len(term) >= 3 and term.startswith("/") and term.endswith("/"):
            compiled = _compile_regex_fragment(term)
            if compiled is not None:
                fragments.append(compiled)
            continue
        fragments.append(rf"(?<!\w){re.escape(term)}(?!\w)")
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
    """Register a free chunk: no alnum content becomes a literal; otherwise
    the stripped core becomes a (deduplicated) translatable run that carries
    the chunk's original pre/post whitespace."""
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
) -> MaskedSegment:
    """Split ``text`` around the never-translate term occurrences."""
    steps: list[MaskStep] = []
    run_texts: list[str] = []
    run_pos: dict[str, int] = {}
    if any(term.strip() for term in terms) or any(pat.strip() for pat in regex_patterns):
        pattern = build_term_pattern(terms, regex_patterns=regex_patterns)
        pos = 0
        for match in pattern.finditer(text):
            if match.start() > pos:
                _add_plain(text[pos : match.start()], steps, run_pos, run_texts)
            steps.append(MaskStep(kind="term", text=match.group(0)))
            pos = match.end()
        if pos < len(text):
            _add_plain(text[pos:], steps, run_pos, run_texts)
    else:
        _add_plain(text, steps, run_pos, run_texts)
    return MaskedSegment(steps=tuple(steps), run_texts=tuple(run_texts))


def reassemble_masked(
    steps: Sequence[MaskStep], run_translations: Sequence[str]
) -> str:
    """Restore literals and protected terms verbatim; runs receive their
    translations in first-occurrence order, wrapped in the original
    whitespace."""
    parts: list[str] = []
    run_index = 0
    translation_by_core: dict[str, str] = {}
    for step in steps:
        if step.kind != "run":
            parts.append(step.text)
            continue
        if step.text not in translation_by_core:
            translation_by_core[step.text] = run_translations[run_index]
            run_index += 1
        parts.append(f"{step.pre}{translation_by_core[step.text]}{step.post}")
    return "".join(parts)
