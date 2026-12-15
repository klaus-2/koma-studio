import type { RenderTextDirection } from "../typography/renderStyle";

export type ResolvedCanvasTextDirection = "ltr" | "rtl";

const RTL_SCRIPT_PATTERN =
  /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u07FF\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/u;

const LETTER_PATTERN = /\p{L}/u;

const STRONG_LTR_PATTERN =
  /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Devanagari}]/u;

export const normalizeTextDirection = (
  value: unknown,
): RenderTextDirection => {
  if (value === "rtl" || value === "ltr") {
    return value;
  }
  return "auto";
};

export const hasRtlScript = (text: string): boolean =>
  text.length > 0 && RTL_SCRIPT_PATTERN.test(text);

export const detectStrongTextDirection = (
  text: string,
): ResolvedCanvasTextDirection => {
  for (const char of text) {
    if (RTL_SCRIPT_PATTERN.test(char) && LETTER_PATTERN.test(char)) {
      return "rtl";
    }
    if (STRONG_LTR_PATTERN.test(char)) {
      return "ltr";
    }
  }
  return "ltr";
};

export const resolveTextDirection = (
  text: string,
  preferred?: RenderTextDirection,
): ResolvedCanvasTextDirection => {
  if (preferred === "rtl") return "rtl";
  if (preferred === "ltr") return "ltr";
  return detectStrongTextDirection(text);
};

export const applyCanvasTextDirection = (
  ctx: CanvasRenderingContext2D,
  direction: ResolvedCanvasTextDirection,
): void => {
  if ("direction" in ctx) {
    ctx.direction = direction;
  }
};

export const hasMixedOrConflictingDirection = (
  text: string,
  resolvedDirection: ResolvedCanvasTextDirection,
): boolean => {
  let hasStrongRtl = false;
  let hasStrongLtr = false;
  for (const char of text) {
    if (RTL_SCRIPT_PATTERN.test(char) && LETTER_PATTERN.test(char)) {
      hasStrongRtl = true;
    } else if (STRONG_LTR_PATTERN.test(char)) {
      hasStrongLtr = true;
    }
    if (hasStrongRtl && hasStrongLtr) {
      return true;
    }
  }
  return (
    (resolvedDirection === "rtl" && hasStrongLtr)
    || (resolvedDirection === "ltr" && hasStrongRtl)
  );
};

const isStrongLtrSegment = (text: string): boolean => {
  for (const char of text) {
    if (RTL_SCRIPT_PATTERN.test(char) && LETTER_PATTERN.test(char)) {
      return false;
    }
    if (STRONG_LTR_PATTERN.test(char)) {
      return true;
    }
  }
  return false;
};

export const orderRtlStyledSegments = <T extends { readonly text: string }>(
  segments: readonly T[],
): T[] => {
  const ordered: T[] = [];
  let index = 0;
  while (index < segments.length) {
    const current = segments[index];
    if (!current || !isStrongLtrSegment(current.text)) {
      if (current) ordered.push(current);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < segments.length) {
      const candidate = segments[end];
      if (!candidate || !isStrongLtrSegment(candidate.text)) break;
      end += 1;
    }
    for (let cursor = end - 1; cursor >= index; cursor -= 1) {
      const item = segments[cursor];
      if (item) ordered.push(item);
    }
    index = end;
  }
  return ordered;
};
