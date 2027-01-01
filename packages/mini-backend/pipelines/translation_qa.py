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
_CJK_HANGUL_RUN_RE = re.compile(
    "[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]{2,}"
)

_CJK_SCRIPT_TAGS = frozenset({"CJK", "HIRAGANA", "KATAKANA", "HANGUL"})

NOTE_ECHO_REPAIRED = "Model echo repaired (duplicate collapse)"

_QA_MESSAGES: Final[dict[str, dict[str, str]]] = {
    "en": {
        "echo_repaired": "Model echo repaired (duplicate collapse).",
        "empty": "Empty translation for non-empty source text.",
        "identical": "Output matches the source text (nothing translated).",
        "foreign_residue": "Source-language residue left in translation: '{residue}'.",
        "repeated_word": "Possible model echo: '{echo}' repeated.",
        "length_ratio": "Suspicious length ({ratio:.2f}x original).",
        "line_count": "Line break mismatch ({src} source vs {tgt} translation).",
        "punctuation": "Terminal punctuation mismatch ({pm}).",
        "glossary_missing": "Glossary: term '{source}' missing (expected '{target}').",
    },
    "pt": {
        "echo_repaired": "Eco do modelo reparado (colapso de duplicatas).",
        "empty": "Tradução vazia para uma fala de origem não vazia.",
        "identical": "Saída igual à origem trocando apenas a escrita (nada foi traduzido).",
        "foreign_residue": "Resíduo do idioma de origem na tradução: '{residue}'.",
        "repeated_word": "Possível eco do modelo: '{echo}' repetido.",
        "length_ratio": "Comprimento suspeito ({ratio:.2f}x o original).",
        "line_count": "Quebras de linha divergentes ({src} origem vs {tgt} tradução).",
        "punctuation": "Pontuação terminal divergente ({pm}).",
        "glossary_missing": "Glossário: termo '{source}' ausente (esperado '{target}').",
    },
    "es": {
        "echo_repaired": "Eco del modelo reparado (colapso de duplicados).",
        "empty": "Traducción vacía para un texto de origen no vacío.",
        "identical": "La salida coincide con el origen (no se tradujo).",
        "foreign_residue": "Residuo del idioma de origen en la traducción: '{residue}'.",
        "repeated_word": "Posible eco del modelo: '{echo}' repetido.",
        "length_ratio": "Longitud sospechosa ({ratio:.2f}x del original).",
        "line_count": "Saltos de línea divergentes ({src} origen vs {tgt} traducción).",
        "punctuation": "Puntuación final divergente ({pm}).",
        "glossary_missing": "Glosario: término '{source}' ausente (esperado '{target}').",
    },
    "fr": {
        "echo_repaired": "Écho du modèle corrigé (doublons supprimés).",
        "empty": "Traduction vide pour un texte source non vide.",
        "identical": "Sortie identique à la source (rien n'a été traduit).",
        "foreign_residue": "Résidu de la langue source dans la traduction : '{residue}'.",
        "repeated_word": "Écho possible du modèle : '{echo}' répété.",
        "length_ratio": "Longueur suspecte ({ratio:.2f}x l'original).",
        "line_count": "Sauts de ligne divergents ({src} source vs {tgt} traduction).",
        "punctuation": "Ponctuation finale divergente ({pm}).",
        "glossary_missing": "Glossaire : terme '{source}' manquant (attendu '{target}').",
    },
    "de": {
        "echo_repaired": "Modell-Echo behoben (Duplikate entfernt).",
        "empty": "Leere Übersetzung für nicht leeren Quelltext.",
        "identical": "Ausgabe entspricht dem Quelltext (nicht übersetzt).",
        "foreign_residue": "Rest der Ausgangssprache in der Übersetzung: '{residue}'.",
        "repeated_word": "Mögliches Modell-Echo: '{echo}' wiederholt.",
        "length_ratio": "Verdächtige Länge ({ratio:.2f}x des Originals).",
        "line_count": "Zeilenumbruch-Abweichung ({src} Quelle vs. {tgt} Übersetzung).",
        "punctuation": "Abweichende Satzendzeichen ({pm}).",
        "glossary_missing": "Glossar: Begriff '{source}' fehlt (erwartet '{target}').",
    },
    "it": {
        "echo_repaired": "Eco del modello corretto (duplicati rimossi).",
        "empty": "Traduzione vuota per un testo di origine non vuoto.",
        "identical": "Output uguale all'origine (nessuna traduzione).",
        "foreign_residue": "Residuo della lingua di origine nella traduzione: '{residue}'.",
        "repeated_word": "Possibile eco del modello: '{echo}' ripetuto.",
        "length_ratio": "Lunghezza sospetta ({ratio:.2f}x l'originale).",
        "line_count": "Interruzioni di riga divergenti ({src} origine vs {tgt} traduzione).",
        "punctuation": "Punteggiatura finale divergente ({pm}).",
        "glossary_missing": "Glossario: termine '{source}' mancante (atteso '{target}').",
    },
    "ja": {
        "echo_repaired": "モデルの反復出力を修復しました。",
        "empty": "原文が空ではないのに翻訳結果が空です。",
        "identical": "出力が原文と同じです（翻訳されていません）。",
        "foreign_residue": "翻訳に原文言語の文字列が残っています: '{residue}'。",
        "repeated_word": "モデルの反復出力の可能性: '{echo}'。",
        "length_ratio": "翻訳の長さが不自然です（原文の{ratio:.2f}倍）。",
        "line_count": "改行数が一致しません（原文{src} vs 翻訳{tgt}）。",
        "punctuation": "文末の句読点が一致しません（{pm}）。",
        "glossary_missing": "用語集: '{source}' が未適用です（期待値 '{target}'）。",
    },
    "ko": {
        "echo_repaired": "모델 반복 출력이 복구되었습니다.",
        "empty": "원문이 비어 있지 않지만 번역이 비어 있습니다.",
        "identical": "출력이 원문과 동일합니다(번역되지 않음).",
        "foreign_residue": "번역에 원문 언어가 남아 있습니다: '{residue}'.",
        "repeated_word": "모델 반복 의심: '{echo}' 반복됨.",
        "length_ratio": "번역 길이가 비정상적입니다(원문의 {ratio:.2f}배).",
        "line_count": "줄바꿈 불일치(원문 {src} vs 번역 {tgt}).",
        "punctuation": "문장 부호 불일치({pm}).",
        "glossary_missing": "용어집: '{source}' 누락(기대값 '{target}').",
    },
    "zh": {
        "echo_repaired": "已修复模型重复输出。",
        "empty": "原文非空但译文为空。",
        "identical": "输出与原文相同（未翻译）。",
        "foreign_residue": "译文中残留源语言字符：'{residue}'。",
        "repeated_word": "疑似模型重复输出：'{echo}' 重复。",
        "length_ratio": "译文长度异常（原文的 {ratio:.2f} 倍）。",
        "line_count": "换行数量不一致（原文 {src} vs 译文 {tgt}）。",
        "punctuation": "句末标点不一致（{pm}）。",
        "glossary_missing": "术语表：缺少术语 '{source}'（应为 '{target}'）。",
    },
    "ru": {
        "echo_repaired": "Повтор модели исправлен.",
        "empty": "Пустой перевод для непустого исходного текста.",
        "identical": "Вывод совпадает с оригиналом (перевод не выполнен).",
        "foreign_residue": "Остаток исходного языка в переводе: '{residue}'.",
        "repeated_word": "Возможный повтор модели: '{echo}'.",
        "length_ratio": "Подозрительная длина ({ratio:.2f}x оригинала).",
        "line_count": "Несовпадение переносов строк ({src} оригинал vs {tgt} перевод).",
        "punctuation": "Несовпадение конечной пунктуации ({pm}).",
        "glossary_missing": "Глоссарий: термин '{source}' отсутствует (ожидалось '{target}').",
    },
}


def _qa_msg(target_language: str, key: str, **kwargs: object) -> str:
    prefix = (target_language or "en").strip().lower().split("-")[0]
    table = _QA_MESSAGES.get(prefix, _QA_MESSAGES["en"])
    return table[key].format(**kwargs)


_LEGACY_QA_NOTE_RE = re.compile(
    r"^(?:NT\s*:\s*)?(?:"
    r"Comprimento suspeito\s*\(|"
    r"Poss[íi]vel eco do modelo:|"
    r"Eco do modelo reparado|"
    r"Gloss[áa]rio:\s*termo\s+'|"
    r"Res[íi]duo do idioma de origem na tradu[çc][ãa]o:|"
    r"Tradu[çc][ãa]o vazia para uma fala|"
    r"Sa[íi]da igual [àa] origem|"
    r"Quebras de linha divergentes\s*\(|"
    r"Pontua[çc][ãa]o terminal divergente\s*\("
    r")",
    re.IGNORECASE,
)


def is_qa_diagnostic_note(note: str) -> bool:
    """Detect legacy QA warnings previously persisted inside translation_notes."""
    return bool(_LEGACY_QA_NOTE_RE.match((note or "").strip()))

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

_FUNCTION_WORDS = frozenset(
    {
        "a", "an", "the", "and", "or", "but", "if", "of", "to", "in", "on",
        "at", "by", "for", "with", "from", "as", "is", "are", "was", "were",
        "be", "been", "being", "am", "do", "does", "did", "have", "has",
        "had", "will", "would", "can", "could", "shall", "should", "may",
        "might", "must", "not", "no", "it", "its", "this", "that", "these",
        "those", "i", "you", "we", "they", "he", "she", "him", "her", "them",
        "his", "her", "their", "our", "your", "my", "me", "us", "who",
        "what", "which", "there", "here", "when", "then", "than", "so",
        "very", "just", "now",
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
    tags: set[str] = set()
    for ch in text:
        if ch.isalpha():
            tags.add(unicodedata.name(ch).split()[0])
    return frozenset(tags)


def _fold_for_identity(text: str) -> str:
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
    signal = _echo_signal(source, target)
    return signal[0] if signal is not None else None


def foreign_residue(target: str, target_language: str) -> str | None:
    prefix = target_language.strip().lower().split("-")[0]
    if prefix in {"ja", "zh", "ko"}:
        return None
    match = _CJK_HANGUL_RUN_RE.search(target)
    return match.group(0) if match else None


def _length_ratio_bounds(
    source: str, target: str
) -> tuple[float, float] | None:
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
    source: str,
    target: str,
    terms: Sequence[GlossaryTerm],
    *,
    target_language: str = "en",
) -> list[str]:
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
                _qa_msg(
                    target_language,
                    "glossary_missing",
                    source=term.source,
                    target=term.target,
                )
            )
    return notes


def _keep_xx(tokens: list[str]) -> list[int] | None:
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
    parts = [target[: spans[0][0]], target[spans[keep[0]][0] : spans[keep[0]][1]]]
    for k in keep[1:]:
        parts.append(target[spans[k - 1][1] : spans[k][0]])
        parts.append(target[spans[k][0] : spans[k][1]])
    parts.append(target[spans[-1][1] :])
    return "".join(parts)


def repair_echo(source: str, target: str, target_language: str) -> str | None:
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


def run_translation_qa(
    source: str,
    target: str,
    *,
    target_language: str,
    translation_mode: str,
    region_role: str | None = None,
    check_structure: bool = False,
    allow_echo_repair: bool = True,
) -> QAOutcome:
    sfx = translation_mode.strip().lower() == "sfx"
    flags: set[str] = set()
    notes: list[str] = []
    repaired = False
    text = target

    if allow_echo_repair and not sfx and repeated_word_echo(source, text) is not None:
        candidate = repair_echo(source, text, target_language)
        if candidate is not None:
            text = candidate
            repaired = True
            notes.append(_qa_msg(target_language, "echo_repaired"))

    if not text.strip() and source.strip():
        flags.add("empty")
        notes.append(_qa_msg(target_language, "empty"))

    if not sfx and _identical_to_source(source, text, target_language=target_language):
        flags.add("identical")
        notes.append(_qa_msg(target_language, "identical"))

    residue = foreign_residue(text, target_language)
    if residue is not None:
        flags.add("foreign_residue")
        notes.append(_qa_msg(target_language, "foreign_residue", residue=residue))

    if not sfx:
        echo = None if repaired else repeated_word_echo(source, text)
        if echo is not None:
            flags.add("repeated_word")
            notes.append(_qa_msg(target_language, "repeated_word", echo=echo))
        ratio = (
            role_length_ratio_flag(source, text, region_role)
            if region_role is not None
            else length_ratio_flag(source, text)
        )
        if ratio is not None:
            flags.add("length_ratio")
            notes.append(_qa_msg(target_language, "length_ratio", ratio=ratio))

    if check_structure:
        lm = line_count_mismatch(source, text)
        if lm is not None:
            flags.add("LINE_COUNT_MISMATCH")
            notes.append(_qa_msg(target_language, "line_count", src=lm[0], tgt=lm[1]))
        pm = punctuation_mismatch(source, text)
        if pm is not None:
            flags.add("PUNCTUATION_MISMATCH")
            notes.append(_qa_msg(target_language, "punctuation", pm=pm))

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
