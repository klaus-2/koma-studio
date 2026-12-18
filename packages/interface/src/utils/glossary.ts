import { isRecord } from "./guards";

export interface GlossaryTerm {
  source: string;
  target: string;
  never_translate: boolean;
  enforce?: boolean;
  is_regex?: boolean;
  aliases?: string[];
  note?: string;
  category?: string;
}

export const GLOSSARY_MAX_TERMS = 200;
const GLOSSARY_SOURCE_MAX_CHARS = 120;
const GLOSSARY_TARGET_MAX_CHARS = 240;

export const clampGlossary = (terms: unknown): GlossaryTerm[] => {
  if (!Array.isArray(terms)) {
    return [];
  }
  const entries: unknown[] = terms;
  const seen = new Set<string>();
  const result: GlossaryTerm[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const source = String(entry.source ?? "")
      .trim()
      .slice(0, GLOSSARY_SOURCE_MAX_CHARS);
    const target = String(entry.target ?? "")
      .trim()
      .slice(0, GLOSSARY_TARGET_MAX_CHARS);
    if (!source || !target || seen.has(source)) continue;
    seen.add(source);
    const neverTranslate = entry.never_translate === true;
    const enforce = entry.enforce === true && !neverTranslate;
    const aliases = Array.isArray(entry.aliases)
      ? entry.aliases.map((item) => String(item ?? "").trim()).filter(Boolean)
      : undefined;
    const note = typeof entry.note === "string" && entry.note.trim() ? entry.note.trim() : undefined;
    const category =
      typeof entry.category === "string" && entry.category.trim() ? entry.category.trim() : undefined;
    result.push({
      source,
      target,
      never_translate: neverTranslate,
      ...(enforce ? { enforce: true } : {}),
      ...(entry.is_regex === true ? { is_regex: true } : {}),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(note ? { note } : {}),
      ...(category ? { category } : {}),
    });
    if (result.length >= GLOSSARY_MAX_TERMS) break;
  }
  return result;
};

export const mergeWorkGlossary = (
  globalTerms: GlossaryTerm[],
  workTerms: GlossaryTerm[],
  clamp: number,
): GlossaryTerm[] => {
  const normalize = (term: GlossaryTerm): GlossaryTerm => {
    const neverTranslate = term.never_translate === true;
    return {
      source: term.source.trim().slice(0, GLOSSARY_SOURCE_MAX_CHARS),
      target: term.target.trim().slice(0, GLOSSARY_TARGET_MAX_CHARS),
      never_translate: neverTranslate,
      ...(term.enforce === true && !neverTranslate ? { enforce: true } : {}),
    };
  };
  const merged: GlossaryTerm[] = [];
  const seen = new Set<string>();
  for (const term of [...workTerms, ...globalTerms]) {
    const normalized = normalize(term);
    if (!normalized.source || !normalized.target) continue;
    const key = normalized.source.normalize("NFKC");
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(normalized);
  }
  return merged.slice(0, Math.max(0, clamp));
};
