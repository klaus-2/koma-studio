"""Translation QA — pure detectors, deterministic echo collapse.

Findings are NOTES for the editor ("NT: " prefix per the parsing
convention), never rewrites and never failures — the only rewrite is the
deterministic echo collapse, adopted solely when the candidate re-passes the
same detectors that accused the original. SFX mode skips the heuristic
detectors (2/4/5) and, with them, the echo repair (its acceptance re-checks
detector 4); the empty/residue detectors stay mode-independent.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
import json
import re
from typing import Final
import unicodedata

from core.config import GlossaryTerm

_WS_RUN_RE = re.compile(r"\s+")
_WORD_RE = re.compile(r"[^\W\d_]+", re.UNICODE)
_NON_SPACE_RE = re.compile(r"\S+")
# CJK kana/Han and Hangul runs of 2+ characters (untranslated source residue).
_CJK_HANGUL_RUN_RE = re.compile(
    "[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]{2,}"
)

_CJK_SCRIPT_TAGS = frozenset({"CJK", "HIRAGANA", "KATAKANA", "HANGUL"})

NOTE_ECHO_REPAIRED = "NT: Eco do modelo reparado (colapso de duplicatas)"

# EN contractions — a source repeating "I'm ... I'm" tokenizes below the
# repetition cut, hiding its own repetition behind an honest-looking target.
# Closed table (straight and typographic apostrophes); the four specific
# forms precede the generic n't for their semantic expansion shape.
_EN_CONTRACTIONS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bwon['’]t\b", re.IGNORECASE), "will not"),
    (re.compile(r"\bcan['’]t\b", re.IGNORECASE), "can not"),
    (re.compile(r"\bain['’]t\b", re.IGNORECASE), "is not"),
    (re.compile(r"\bshan['’]t\b", re.IGNORECASE), "shall not"),
    (re.compile(r"n['’]t\b", re.IGNORECASE), " not"),
    (re.compile(r"\blet['’]s\b", re.IGNORECASE), "let us"),
    (re.compile(r"\b(i|you|we|they)['’]re\b", re.IGNORECASE), r"\1 are"),
    (re.compile(r"\b(he|she|it|that|this|what|who|there|here)['’]s\b", re.IGNORECASE), r"\1 is"),
    (re.compile(r"\b(i|you|we|they|he|she|it|that|this|what|who|there|here)['’]ve\b", re.IGNORECASE), r"\1 have"),
    (re.compile(r"\b(i|you|we|they|he|she|it|that|this|what|who|there|here)['’]ll\b", re.IGNORECASE), r"\1 will"),
    (re.compile(r"\b(i|you|we|they|he|she|it|that|this|what|who|there|here)['’]d\b", re.IGNORECASE), r"\1 would"),
    (re.compile(r"\bi['’]m\b", re.IGNORECASE), "i am"),
)

# Function words (EN + PT-BR, stored WITHOUT diacritics) whose repetition in
# the target is honest grammar — "Não, não estou...", "por que ... sabem
# que". Lexical verbs and 'sim' ("Sim, sim." is the echo signature) stay out.
_FUNCTION_WORDS = frozenset(
    {
        # EN
        "a", "an", "the", "and", "or", "but", "if", "of", "to", "in", "on",
        "at", "by", "for", "with", "from", "as", "is", "are", "was", "were",
        "be", "been", "being", "am", "do", "does", "did", "have", "has",
        "had", "will", "would", "can", "could", "shall", "should", "may",
        "might", "must", "not", "no", "it", "its", "this", "that", "these",
        "those", "i", "you", "we", "they", "he", "she", "him", "her", "them",
        "his", "her", "their", "our", "your", "my", "me", "us", "who",
        "what", "which", "there", "here", "when", "then", "than", "so",
        "very", "just", "now",
        # PT-BR (unaccented)
        "o", "a", "os", "as", "um", "uma", "uns", "umas", "de", "do", "da",
        "dos", "das", "em", "no", "na", "nos", "nas", "ao", "aos", "pelo",
        "pela", "que", "nao", "se", "e", "ou", "mas", "para", "por", "com",
        "sem", "sobre", "entre", "como", "quando", "onde", "quem", "qual",
        "ele", "ela", "eles", "elas", "voce", "voces", "eu", "nos", "meu",
        "minha", "seu", "sua", "nosso", "nossa", "este", "esta", "esse",
        "essa", "isso", "isto", "aquilo", "ja", "tambem", "mais", "menos",
        "muito", "muita", "pouco", "pouca", "bem", "mal", "aqui", "ali",
        "la", "hoje", "ainda", "tudo", "toda", "todo", "cada",
    }
)


@dataclass(frozen=True)
class QAOutcome:
    text: str
    flags: frozenset[str]
    notes: tuple[str, ...]
    repaired: bool


def scripts_de(text: str) -> frozenset[str]:
    """Script tags (first word of the Unicode name) of the text's letters."""
    tags: set[str] = set()
    for ch in text:
        if ch.isalpha():
            tags.add(unicodedata.name(ch).split()[0])
    return frozenset(tags)


def _fold_for_identity(text: str) -> str:
    """Comparable identity form: NFKC, casefold, collapsed whitespace."""
    return _WS_RUN_RE.sub(" ", unicodedata.normalize("NFKC", text).casefold()).strip()


def _expand_en_contractions(text: str) -> str:
    for pattern, replacement in _EN_CONTRACTIONS:
        text = pattern.sub(replacement, text)
    return text


def _strip_accents(word: str) -> str:
    return "".join(
        ch
        for ch in unicodedata.normalize("NFKD", word)
        if not unicodedata.combining(ch)
    )


def _repeated_words(text: str, min_length: int) -> set[str]:
    counts = Counter(w.casefold() for w in _WORD_RE.findall(text))
    return {w for w, n in counts.items() if n >= 2 and len(w) >= min_length}


def _echo_signal(source: str, target: str) -> tuple[str, int] | None:
    """The echoed content word and how many times it appears in the target."""
    if not target or source == target:
        return None
    if _repeated_words(_expand_en_contractions(source), 2):
        return None
    counts = Counter(w.casefold() for w in _WORD_RE.findall(target))
    repeated = {w for w, n in counts.items() if n >= 2 and len(w) >= 3}
    content = {w for w in repeated if _strip_accents(w) not in _FUNCTION_WORDS}
    if content:
        word = min(content)
        return word, counts[word]
    # Degenerate echo: the repeated word is the target's only >= 3-letter word
    # ("No." -> "Não. Não.") — reported so the collapse can cure it.
    forms = Counter(
        _strip_accents(w.casefold())
        for w in _WORD_RE.findall(target)
        if len(w) >= 3
    )
    if len(forms) == 1 and next(iter(forms.values())) >= 2:
        word = next(iter(forms))
        return word, forms[word]
    return None


def repeated_word_echo(source: str, target: str) -> str | None:
    """A content word (>= 3 letters) repeated >= 2x in the target while the
    source repeats nothing — the model-echo signature on short UI strings.

    Exemptions: the source's own repetition is checked with EN contractions
    expanded; a repetition made only of EN/PT function words is honest
    grammar; and the degenerate all-echo target (the repeated word is the
    only >= 3-letter word) is still reported so the collapse can cure it.
    """
    signal = _echo_signal(source, target)
    return signal[0] if signal is not None else None


def foreign_residue(target: str, target_language: str) -> str | None:
    """CJK/Hangul run (>= 2 chars) surviving in a non-CJK/Hangul target."""
    prefix = target_language.strip().lower().split("-")[0]
    if prefix in {"ja", "zh", "ko"}:
        return None
    match = _CJK_HANGUL_RUN_RE.search(target)
    return match.group(0) if match else None


def _length_ratio_bounds(
    source: str, target: str
) -> tuple[float, float] | None:
    """Pair-aware bounds: CJK->latin is generous, latin->latin is tight;
    any other script pair is not judged."""
    source_scripts = scripts_de(source)
    target_scripts = scripts_de(target)
    if "LATIN" not in target_scripts:
        return None
    if source_scripts & _CJK_SCRIPT_TAGS:
        return (0.25, 5.0)
    if source_scripts and source_scripts <= {"LATIN"}:
        return (0.58, 3.2)
    return None


def length_ratio_flag(source: str, target: str) -> float | None:
    """Ratio outside the pair bounds, or None (includes the len >= 8 gate)."""
    if len(source) < 8:
        return None
    bounds = _length_ratio_bounds(source, target)
    if bounds is None:
        return None
    ratio = len(target) / len(source)
    minimum, maximum = bounds
    if minimum <= ratio <= maximum:
        return None
    return ratio


def _identical_to_source(
    source: str,
    target: str,
    *,
    target_language: str | None = None,
) -> bool:
    """The target is the source re-encoded in another script (fullwidth vs
    ASCII) — or a verbatim CJK/Hangul echo when translating into a non-CJK/Hangul
    target language — so nothing was translated."""
    if not source or not target:
        return False
    if not any(ch.isalpha() for ch in source):
        return False
    src_scripts = scripts_de(source)
    tgt_scripts = scripts_de(target)
    if src_scripts == tgt_scripts:
        if target_language is not None:
            prefix = target_language.strip().lower().split("-")[0]
            if prefix not in {"ja", "zh", "ko"} and (src_scripts & _CJK_SCRIPT_TAGS):
                return _fold_for_identity(source) == _fold_for_identity(target)
        return False
    return _fold_for_identity(source) == _fold_for_identity(target)


def glossary_missing(
    source: str, target: str, terms: Sequence[GlossaryTerm]
) -> list[str]:
    """Mandatory-term post-check, notes only: a glossary term whose source
    occurs in the source (case-insensitive, word-bounded) but whose expected
    target is absent from the output. Never-translate terms are excluded —
    their presence is proven by masking parity, not by the output text."""
    notes: list[str] = []
    for term in terms:
        if term.never_translate or not term.source or not term.target:
            continue
        source_pattern = re.compile(
            rf"(?<!\w){re.escape(term.source)}(?!\w)", re.IGNORECASE
        )
        target_pattern = re.compile(
            rf"(?<!\w){re.escape(term.target)}(?!\w)", re.IGNORECASE
        )
        if source_pattern.search(source) and not target_pattern.search(target):
            notes.append(
                f"NT: Glossário: termo '{term.source}' ausente"
                f" (esperado '{term.target}')"
            )
    return notes


# --------------------------------------------------------------------- echo


def _keep_xx(tokens: list[str]) -> list[int] | None:
    """R1 — exact X+X: even count, first half == second half in casefold."""
    n = len(tokens)
    if n == 0 or n % 2:
        return None
    half = n // 2
    if all(
        tokens[i].casefold() == tokens[i + half].casefold() for i in range(half)
    ):
        return list(range(half))
    return None


def _keep_collapsed(tokens: list[str]) -> list[int] | None:
    """R2 — one pass collapsing adjacent casefold-equal alpha-only tokens."""
    keep: list[int] = []
    for i, tok in enumerate(tokens):
        if (
            keep
            and any(c.isalpha() for c in tok)
            and tokens[keep[-1]].casefold() == tok.casefold()
        ):
            continue
        keep.append(i)
    return keep if len(keep) < len(tokens) else None


def _render(target: str, spans: Sequence[tuple[int, int]], keep: list[int]) -> str:
    """Rebuild the target keeping `keep` tokens with their ORIGINAL leading
    separators and the target's own lead/trail whitespace."""
    parts = [target[: spans[0][0]], target[spans[keep[0]][0] : spans[keep[0]][1]]]
    for k in keep[1:]:
        parts.append(target[spans[k - 1][1] : spans[k][0]])
        parts.append(target[spans[k][0] : spans[k][1]])
    parts.append(target[spans[-1][1] :])
    return "".join(parts)


def repair_echo(source: str, target: str, target_language: str) -> str | None:
    """Echo-free candidate for (source, target), or None when no repair is
    trustworthy. A word repeated exactly twice can be honest PT-BR emphatic
    reduplication ("Devagar devagar", "Nunca, nunca") — those are flagged,
    never rewritten; only a >= 3x repetition is structural echo and may adopt
    R1 (exact X+X half-split) then R2 (adjacent collapse). The candidate must
    be non-empty, differ from the source, and re-run clean on the
    empty/residue/repetition detectors.

    Under the >= 3x gate an R1 candidate can no longer survive that mandatory
    re-check: a clean half implies every word count of exactly 2 in the
    target, which the gate itself blocks. R2 therefore performs all
    adoptions; R1 is kept as a guarded candidate ordered first, as today."""
    signal = _echo_signal(source, target)
    if signal is None or signal[1] < 3:
        return None
    spans = [m.span() for m in _NON_SPACE_RE.finditer(target)]
    if not spans:
        return None
    tokens = [target[start:end] for start, end in spans]
    for keep in (_keep_xx(tokens), _keep_collapsed(tokens)):
        if keep is None:
            continue
        candidate = _render(target, spans, keep)
        if not candidate.strip() or candidate == source:
            continue
        if repeated_word_echo(source, candidate) is not None:
            continue
        if foreign_residue(candidate, target_language) is not None:
            continue
        return candidate
    return None


# ------------------------------------------------------------------- public


def run_translation_qa(
    source: str,
    target: str,
    *,
    target_language: str,
    translation_mode: str,
    region_role: str | None = None,
    check_structure: bool = False,
) -> QAOutcome:
    """Detectors + deterministic echo collapse for one (source, target) pair.

    The source side of every check is script-derived (not language-code
    derived), so an ``auto`` source language works unchanged."""
    sfx = translation_mode.strip().lower() == "sfx"
    flags: set[str] = set()
    notes: list[str] = []
    repaired = False
    text = target

    if not sfx and repeated_word_echo(source, text) is not None:
        candidate = repair_echo(source, text, target_language)
        if candidate is not None:
            text = candidate
            repaired = True
            notes.append(NOTE_ECHO_REPAIRED)

    if not text.strip() and source.strip():
        flags.add("empty")
        notes.append("NT: Tradução vazia para uma fala de origem não vazia.")

    if not sfx and _identical_to_source(source, text, target_language=target_language):
        flags.add("identical")
        notes.append("NT: Saída igual à origem trocando apenas a escrita (nada foi traduzido).")

    residue = foreign_residue(text, target_language)
    if residue is not None:
        flags.add("foreign_residue")
        notes.append(f"NT: Resíduo do idioma de origem na tradução: '{residue}'.")

    if not sfx:
        echo = None if repaired else repeated_word_echo(source, text)
        if echo is not None:
            flags.add("repeated_word")
            notes.append(f"NT: Possível eco do modelo: '{echo}' repetido.")
        ratio = (
            role_length_ratio_flag(source, text, region_role)
            if region_role is not None
            else length_ratio_flag(source, text)
        )
        if ratio is not None:
            flags.add("length_ratio")
            notes.append(f"NT: Comprimento suspeito ({ratio:.2f}x o original).")

    if check_structure:
        lm = line_count_mismatch(source, text)
        if lm is not None:
            flags.add("LINE_COUNT_MISMATCH")
            notes.append(f"NT: Quebras de linha divergentes ({lm[0]} origem vs {lm[1]} tradução).")
        pm = punctuation_mismatch(source, text)
        if pm is not None:
            flags.add("PUNCTUATION_MISMATCH")
            notes.append(f"NT: Pontuação terminal divergente ({pm}).")

    return QAOutcome(
        text=text,
        flags=frozenset(flags),
        notes=tuple(notes),
        repaired=repaired,
    )


ROLE_LENGTH_PROFILES: Final[dict[str, float]] = {
    "dialogue": 1.7,
    "narration": 2.2,
    "sfx": 1.3,
    "signboard": 1.9,
}

_PUNCT_GROUPS: Final[dict[str, str]] = {
    "?": "?",
    "？": "?",
    "!": "!",
    "！": "!",
    "…": "...",
}


@dataclass(frozen=True, slots=True)
class NameConsistencyFinding:
    source_term: str
    majority_rendering: str
    divergent_id: str
    divergent_text: str


@dataclass(frozen=True, slots=True)
class BilingualSpreadRow:
    id: str
    original: str
    translated: str
    role: str
    flags: tuple[str, ...]


def line_count_mismatch(source: str, target: str) -> tuple[int, int] | None:
    src_lines = [ln for ln in source.splitlines() if ln.strip()]
    tgt_lines = [ln for ln in target.splitlines() if ln.strip()]
    if len(src_lines) >= 3 and len(tgt_lines) >= 1:
        if abs(len(src_lines) - len(tgt_lines)) >= max(2, len(src_lines) // 2 + 1):
            return len(src_lines), len(tgt_lines)
    return None


def punctuation_mismatch(source: str, target: str) -> str | None:
    s = source.strip()
    t = target.strip()
    if not s or not t:
        return None
    s_last = _PUNCT_GROUPS.get(s[-1], "")
    t_last = _PUNCT_GROUPS.get(t[-1], "")
    if s_last in {"?", "!"} and t_last != s_last and s_last not in t:
        return f"expected '{s_last}'"
    return None


def role_length_ratio_flag(source: str, target: str, role: str) -> float | None:
    if len(source) < 6:
        return None
    norm_role = role.strip().lower()
    cap = ROLE_LENGTH_PROFILES.get(norm_role, 2.0)
    ratio = len(target) / float(max(1, len(source)))
    if ratio > cap * 2.0 or ratio < 0.2:
        return ratio
    return None


def audit_chapter_name_consistency(
    items: Sequence[tuple[str, str, str]],
) -> list[NameConsistencyFinding]:
    proper_re = re.compile(r"\b[A-Z][a-z]{2,}\b")
    renderings_by_source: dict[str, list[tuple[str, str]]] = {}
    for rid, src, tgt in items:
        clean_src = src.strip()
        if not clean_src or not tgt.strip():
            continue
        names = proper_re.findall(tgt)
        if not names:
            continue
        renderings_by_source.setdefault(clean_src, []).append((rid, names[0]))

    findings: list[NameConsistencyFinding] = []
    for src_term, entries in renderings_by_source.items():
        if len(entries) < 2:
            continue
        counts = Counter(name for _, name in entries)
        if len(counts) <= 1:
            continue
        majority, _ = counts.most_common(1)[0]
        for rid, name in entries:
            if name != majority:
                findings.append(
                    NameConsistencyFinding(
                        source_term=src_term,
                        majority_rendering=majority,
                        divergent_id=rid,
                        divergent_text=name,
                    )
                )
    return findings


def build_proofreading_prompt(
    items: Sequence[tuple[str, str, str]],
    target_language: str,
) -> str:
    payload = [{"id": rid, "source": src, "draft": tgt} for rid, src, tgt in items]
    return (
        f"Proofread these manga translations into natural {target_language}. Fix awkward phrasing, "
        "inconsistent character names, or punctuation mismatches. Return JSON:\n"
        '{"corrections":[{"id":"<id>","text":"<improved_text>"}]}\n'
        f"Input:\n{json.dumps(payload, ensure_ascii=False)}"
    )


def parse_proofreading_response(raw_json: str) -> dict[str, str]:
    try:
        data = json.loads(raw_json)
    except json.JSONDecodeError:
        return {}
    items = data.get("corrections") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return {}
    out: dict[str, str] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        rid = str(item.get("id") or "").strip()
        text = str(item.get("text") or "").strip()
        if rid and text:
            out[rid] = text
    return out


def build_bilingual_spread_rows(
    items: Sequence[tuple[str, str, str, str, tuple[str, ...]]],
) -> list[BilingualSpreadRow]:
    return [
        BilingualSpreadRow(
            id=rid,
            original=src,
            translated=tgt,
            role=role,
            flags=flags,
        )
        for rid, src, tgt, role, flags in items
    ]
