from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final

GLOSSARY_MINING_CATEGORIES: Final[tuple[str, ...]] = (
    "Person",
    "Location",
    "Org",
    "Item",
    "Skill",
    "Creature",
)

_FURIGANA_PAREN_RE: Final[re.Pattern[str]] = re.compile(
    r"[\(\（\《\【][ぁ-んァ-ヶー・\s]{1,24}[\)\）\》\】]"
)
_NEW_TERMS_HEADER_RE: Final[re.Pattern[str]] = re.compile(
    r"^\s*(?:NEW\s+TERMS|GLOSSARY\s+MINED)\s*:\s*$",
    re.IGNORECASE,
)


@dataclass(frozen=True, slots=True)
class MinedGlossaryCandidate:
    category: str
    source: str
    target: str
    aliases: tuple[str, ...] = ()
    note: str = ""


def strip_furigana(text: str) -> str:
    cleaned = _FURIGANA_PAREN_RE.sub("", text)
    return re.sub(r"\s+", " ", cleaned).strip()


def build_glossary_mining_prompt() -> str:
    cats = ", ".join(GLOSSARY_MINING_CATEGORIES)
    return (
        "After translating, if new recurring proper nouns or domain terms appear, append a "
        "section starting with `NEW TERMS:` where each line has:\n"
        f"<Category ({cats})> | <Source> | <Target> | <Comma-separated aliases or -> | <Short note or ->"
    )


def _normalize_category(raw: str) -> str:
    low = raw.strip().lower()
    for cat in GLOSSARY_MINING_CATEGORIES:
        if cat.lower() == low:
            return cat
    return "Person"


def _source_exists_in_page(source: str, page_texts: Sequence[str]) -> bool:
    if not source:
        return False
    return any(source in page_text for page_text in page_texts)


def mine_glossary_candidates(
    raw_output: str,
    page_source_texts: Sequence[str],
    *,
    existing_sources: Sequence[str] = (),
) -> list[MinedGlossaryCandidate]:
    if not raw_output or not page_source_texts:
        return []

    seen: set[str] = {strip_furigana(s).casefold() for s in existing_sources if s.strip()}
    raw_entries: list[tuple[str, str, str, tuple[str, ...], str]] = []

    try:
        parsed = json.loads(raw_output)
        if isinstance(parsed, dict) and isinstance(parsed.get("new_terms"), list):
            for item in parsed["new_terms"]:
                if not isinstance(item, dict):
                    continue
                cat = _normalize_category(str(item.get("category") or "Person"))
                src = strip_furigana(str(item.get("source") or ""))
                tgt = str(item.get("target") or "").strip()
                raw_aliases = item.get("aliases")
                aliases = (
                    tuple(strip_furigana(str(a)) for a in raw_aliases if str(a).strip())
                    if isinstance(raw_aliases, list)
                    else ()
                )
                note = str(item.get("note") or "").strip()
                raw_entries.append((cat, src, tgt, aliases, note))
    except (json.JSONDecodeError, TypeError, ValueError):
        pass

    if not raw_entries:
        in_block = False
        for line in raw_output.splitlines():
            if _NEW_TERMS_HEADER_RE.match(line):
                in_block = True
                continue
            if not in_block:
                continue
            stripped = line.strip().lstrip("-*•").strip()
            if not stripped:
                continue
            if "|" not in stripped:
                break
            parts = [p.strip() for p in stripped.split("|")]
            if len(parts) < 3:
                continue
            cat = _normalize_category(parts[0])
            src = strip_furigana(parts[1])
            tgt = parts[2]
            aliases_raw = parts[3] if len(parts) >= 4 else ""
            aliases = tuple(
                strip_furigana(a)
                for a in aliases_raw.split(",")
                if a.strip() and a.strip() != "-"
            )
            note = parts[4] if len(parts) >= 5 and parts[4] != "-" else ""
            raw_entries.append((cat, src, tgt, aliases, note))

    candidates: list[MinedGlossaryCandidate] = []
    for cat, src, tgt, aliases, note in raw_entries:
        if not src or not tgt:
            continue
        key = src.casefold()
        if key in seen:
            continue
        if not _source_exists_in_page(src, page_source_texts):
            continue
        seen.add(key)
        candidates.append(
            MinedGlossaryCandidate(
                category=cat,
                source=src,
                target=tgt,
                aliases=aliases,
                note=note,
            )
        )
    return candidates
