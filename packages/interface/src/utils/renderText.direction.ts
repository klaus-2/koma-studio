import type { RenderTextDirection } from "../typography/renderStyle";

export type ResolvedCanvasTextDirection = "ltr" | "rtl";

const RTL_SCRIPT_PATTERN =
  /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u07FF\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/u;

const LETTER_PATTERN = /\p{L}/u;
const DIGIT_PATTERN = /\p{Nd}/u;

const STRONG_LTR_PATTERN =
  /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Devanagari}]/u;

const isStrongRtlChar = (char: string): boolean =>
  RTL_SCRIPT_PATTERN.test(char) && LETTER_PATTERN.test(char);

const isLtrRunChar = (char: string): boolean =>
  STRONG_LTR_PATTERN.test(char) || DIGIT_PATTERN.test(char);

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
    if (isStrongRtlChar(char)) {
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
  let hasDigits = false;
  for (const char of text) {
    if (isStrongRtlChar(char)) {
      hasStrongRtl = true;
    } else if (STRONG_LTR_PATTERN.test(char)) {
      hasStrongLtr = true;
    } else if (DIGIT_PATTERN.test(char)) {
      hasDigits = true;
    }
    if (hasStrongRtl && (hasStrongLtr || hasDigits)) {
      return true;
    }
  }
  return (
    (resolvedDirection === "rtl" && (hasStrongLtr || hasDigits))
    || (resolvedDirection === "ltr" && hasStrongRtl)
  );
};

export interface DirectedTextRun {
  readonly text: string;
  readonly direction: ResolvedCanvasTextDirection;
}

export const splitTextByBidiRuns = (
  text: string,
  baseDirection: ResolvedCanvasTextDirection,
): DirectedTextRun[] => {
  if (!text) return [];
  const runs: DirectedTextRun[] = [];
  let activeDirection: ResolvedCanvasTextDirection | null = null;
  let activeText = "";
  let pendingNeutral = "";

  for (const char of text) {
    const charDirection: ResolvedCanvasTextDirection | null =
      isStrongRtlChar(char)
        ? "rtl"
        : isLtrRunChar(char)
          ? "ltr"
          : null;

    if (charDirection === null) {
      pendingNeutral += char;
      continue;
    }

    if (activeDirection === null) {
      activeDirection = charDirection;
      activeText = pendingNeutral + char;
      pendingNeutral = "";
      continue;
    }

    if (charDirection === activeDirection) {
      activeText += pendingNeutral + char;
      pendingNeutral = "";
      continue;
    }

    runs.push({ text: activeText + pendingNeutral, direction: activeDirection });
    activeDirection = charDirection;
    activeText = char;
    pendingNeutral = "";
  }

  if (activeDirection !== null) {
    runs.push({ text: activeText + pendingNeutral, direction: activeDirection });
  } else if (pendingNeutral) {
    runs.push({ text: pendingNeutral, direction: baseDirection });
  }

  return runs;
};

export const orderRtlStyledSegments = <T extends { readonly text: string }>(
  segments: readonly T[],
): T[] => {
  const classify = (segment: T): "ltr" | "rtl" | "neutral" => {
    let hasLtr = false;
    for (const char of segment.text) {
      if (isStrongRtlChar(char)) return "rtl";
      if (isLtrRunChar(char)) hasLtr = true;
    }
    if (hasLtr) return "ltr";
    return "neutral";
  };

  const ordered: T[] = [];
  let index = 0;
  while (index < segments.length) {
    const current = segments[index];
    if (!current || classify(current) !== "ltr") {
      if (current) ordered.push(current);
      index += 1;
      continue;
    }
    let end = index + 1;
    let lastLtrEnd = end;
    while (end < segments.length) {
      const candidate = segments[end];
      if (!candidate) break;
      const kind = classify(candidate);
      if (kind === "rtl") break;
      end += 1;
      if (kind === "ltr") {
        lastLtrEnd = end;
      }
    }
    for (let cursor = lastLtrEnd - 1; cursor >= index; cursor -= 1) {
      const item = segments[cursor];
      if (item) ordered.push(item);
    }
    index = lastLtrEnd;
  }
  return ordered;
};
