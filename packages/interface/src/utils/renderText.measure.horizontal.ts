import type {
  RenderTextStyle,
  RenderTextStyleRange,
} from "@/typography/renderStyle";
import type { TypographyShape } from "@/typography/types";
import type {
  RenderTextLayout,
  RenderTextLinePlacement,
  StyledGlyph,
} from "@/utils/renderText.types";
import {
  buildStyledGlyphLines,
  measureStyledGlyph,
  withCanvasState,
} from "@/utils/renderText.core";
import {
  applyCanvasTextDirection,
  resolveTextDirection,
  type ResolvedCanvasTextDirection,
} from "@/utils/renderText.direction";
import { getWordBreakOffsets } from "@/utils/renderText.hyphenation";
import { isBreakableWhitespace } from "@/utils/renderText.unicode";
import {
  createMeasuredLayout,
  createMeasurementBox,
  measureGlyphLine,
} from "@/utils/renderText.measure.shared";

interface StyledWord {
  readonly glyphs: readonly StyledGlyph[];
  readonly separator: StyledGlyph | undefined;
}

const tokenizeParagraph = (
  glyphs: readonly StyledGlyph[],
): StyledWord[] => {
  const words: StyledWord[] = [];
  let word: StyledGlyph[] = [];
  let separator: StyledGlyph | undefined;
  let pendingSeparator: StyledGlyph | undefined;

  for (const glyph of glyphs) {
    if (isBreakableWhitespace(glyph.text)) {
      if (word.length > 0) {
        words.push({ glyphs: word, separator });
        word = [];
      }
      pendingSeparator ??= glyph;
      continue;
    }

    if (word.length === 0) {
      separator = pendingSeparator;
      pendingSeparator = undefined;
    }

    word.push(glyph);
  }

  if (word.length > 0) words.push({ glyphs: word, separator });
  return words;
};

export const wrapLinesDiamondDP = (
  wordWidths: readonly number[],
  spaceWidth: number,
  lineTargetWidths: readonly number[],
  maxLines = wordWidths.length,
): number[][] => {
  const n = wordWidths.length;
  if (n === 0) return [];
  const capLines = Math.max(1, Math.min(n, maxLines));

  const prefix = Array.from<number>({ length: n + 1 }).fill(0);
  for (let i = 0; i < n; i += 1) {
    prefix[i + 1] = (prefix[i] ?? 0) + (wordWidths[i] ?? 0);
  }

  const lineWidth = (start: number, end: number): number => {
    const count = end - start;
    if (count <= 0) return 0;
    return (prefix[end] ?? 0) - (prefix[start] ?? 0) + Math.max(0, count - 1) * spaceWidth;
  };

  const targetForLine = (lineIdx: number): number => {
    if (lineTargetWidths.length === 0) return 1000;
    const clamped = Math.max(0, Math.min(lineTargetWidths.length - 1, lineIdx));
    return Math.max(1, lineTargetWidths[clamped] ?? 1);
  };

  const dp: Array<Array<{ cost: number; prev: number }>> = Array.from(
    { length: capLines + 1 },
    () => Array.from({ length: n + 1 }, () => ({ cost: Infinity, prev: -1 })),
  );
  const dpRow0 = dp[0];
  if (dpRow0) {
    dpRow0[0] = { cost: 0, prev: -1 };
  }

  for (let l = 1; l <= capLines; l += 1) {
    const target = targetForLine(l - 1);
    const currentRow = dp[l];
    if (!currentRow) continue;
    for (let end = l; end <= n; end += 1) {
      let bestCost = Infinity;
      let bestPrev = -1;
      for (let start = l - 1; start < end; start += 1) {
        const prevCost = dp[l - 1]?.[start]?.cost ?? Infinity;
        if (!Number.isFinite(prevCost)) continue;
        const w = lineWidth(start, end);
        if (w > target * 1.001 && end - start > 1) continue;
        const rel = (w - target) / target;
        const overflowPenalty = w > target ? 50 + rel * rel * 100 : 0;
        const orphanPenalty =
          end === n && end - start === 1 && n > 1 && w < target * 0.35 ? 1.5 : 0;
        const cost = prevCost + rel * rel + overflowPenalty + orphanPenalty;
        if (cost < bestCost) {
          bestCost = cost;
          bestPrev = start;
        }
      }
      if (bestPrev >= 0) {
        currentRow[end] = { cost: bestCost, prev: bestPrev };
      }
    }
  }

  let bestLines = -1;
  let bestTotal = Infinity;
  for (let l = 1; l <= capLines; l += 1) {
    const c = dp[l]?.[n]?.cost ?? Infinity;
    if (c < bestTotal) {
      bestTotal = c;
      bestLines = l;
    }
  }
  if (bestLines < 0) return [];

  const groups: number[][] = [];
  let cur = n;
  for (let l = bestLines; l >= 1; l -= 1) {
    const prev = dp[l]?.[cur]?.prev ?? -1;
    if (prev < 0) break;
    const indices: number[] = [];
    for (let idx = prev; idx < cur; idx += 1) {
      indices.push(idx);
    }
    groups.push(indices);
    cur = prev;
  }
  groups.reverse();
  return groups;
};

export const computePageMedianFontSize = (
  fontSizes: readonly number[],
  fallback = 16,
): number => {
  const valid = fontSizes.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (valid.length === 0) return fallback;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return valid[mid] ?? fallback;
  return ((valid[mid - 1] ?? fallback) + (valid[mid] ?? fallback)) / 2;
};

export const estimateOcrProjectionLineSpacing = (
  lineBoxes: ReadonlyArray<readonly [number, number, number, number]>,
  fallback = 1.2,
): number => {
  if (lineBoxes.length < 2) return fallback;
  const sorted = [...lineBoxes].sort((a, b) => (a[1] + a[3]) / 2 - (b[1] + b[3]) / 2);
  const ratios: number[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (!prev || !curr) continue;
    const prevH = Math.max(1, prev[3] - prev[1]);
    const currH = Math.max(1, curr[3] - curr[1]);
    const avgH = (prevH + currH) / 2;
    const step = (curr[1] + curr[3]) / 2 - (prev[1] + prev[3]) / 2;
    if (step > 0) {
      ratios.push(Math.max(0.85, Math.min(2.5, step / avgH)));
    }
  }
  if (ratios.length === 0) return fallback;
  const sum = ratios.reduce((acc, v) => acc + v, 0);
  return Number((sum / ratios.length).toFixed(3));
};

export const measureHorizontalText = (
  ctx: CanvasRenderingContext2D,
  text: string,
  roiWidth: number,
  roiHeight: number,
  style: RenderTextStyle,
  fontSize: number,
  shape?: TypographyShape,
  ranges?: readonly RenderTextStyleRange[],
  enforceBounds = true,
): RenderTextLayout | null =>
  withCanvasState(ctx, () => {
    const box = createMeasurementBox(
      ctx,
      text,
      roiWidth,
      roiHeight,
      style,
      fontSize,
      shape,
    );

    if (enforceBounds && (box.width <= 0 || box.height <= 0)) return null;

    let activeDirection: ResolvedCanvasTextDirection = resolveTextDirection(
      text,
      style.textDirection,
    );
    applyCanvasTextDirection(ctx, activeDirection);

    const paragraphs = buildStyledGlyphLines(
      ctx,
      text,
      style,
      fontSize,
      ranges,
    );
    const placements: RenderTextLinePlacement[] = [];
    let cursorY = 0;
    let maximumWidth = 0;

    const fits = (glyphs: readonly StyledGlyph[]): boolean => {
      const measured = measureGlyphLine(
        ctx,
        glyphs,
        box.fallbackLineHeight,
      );

      return (
        measured.measuredWidth <=
          box.widthAt(cursorY, measured.lineHeight) &&
        (!enforceBounds || cursorY + measured.lineHeight <= box.height)
      );
    };

    const pushLine = (glyphs: readonly StyledGlyph[]): boolean => {
      const measured = measureGlyphLine(
        ctx,
        glyphs,
        box.fallbackLineHeight,
      );
      const availableWidth = box.widthAt(cursorY, measured.lineHeight);

      if (
        enforceBounds &&
        (measured.measuredWidth > availableWidth ||
          cursorY + measured.lineHeight > box.height)
      ) {
        return false;
      }

      placements.push({
        ...measured,
        x: box.x + Math.max(0, (box.width - availableWidth) / 2),
        // Relative to the content area: the renderer's drawTop already adds
        // the ROI offset and centers the whole block vertically.
        y: box.paddingTop + cursorY,
        availableWidth,
        direction: activeDirection,
      });

      cursorY += measured.lineHeight;
      maximumWidth = Math.max(maximumWidth, measured.measuredWidth);
      return true;
    };

    const splitWord = (
      leading: readonly StyledGlyph[],
      word: readonly StyledGlyph[],
    ): Readonly<{
      head: StyledGlyph[];
      tail: StyledGlyph[];
    }> | null => {
      const token = word.map((glyph) => glyph.text).join("");
      const boundaryIndexes = new Map<number, number>();
      let offset = 0;

      word.forEach((glyph, index) => {
        offset += glyph.text.length;
        boundaryIndexes.set(offset, index + 1);
      });

      for (const boundary of getWordBreakOffsets(
        token,
        style.hyphenationLanguage,
      )) {
        const index = boundaryIndexes.get(boundary);
        if (index === undefined || index >= word.length) continue;

        const lastGlyph = word[index - 1];
        if (!lastGlyph) continue;

        const hyphen = measureStyledGlyph(ctx, "-", lastGlyph.style);
        const head = [...leading, ...word.slice(0, index), hyphen];

        if (fits(head)) {
          return { head, tail: word.slice(index) };
        }
      }

      return null;
    };

    for (const paragraph of paragraphs) {
      const paragraphText = paragraph.map((glyph) => glyph.text).join("");
      activeDirection = resolveTextDirection(paragraphText, style.textDirection);
      applyCanvasTextDirection(ctx, activeDirection);

      const words = tokenizeParagraph(paragraph);
      let line: StyledGlyph[] = [];

      if (words.length === 0) {
        if (!pushLine([])) return null;
        continue;
      }

      const useDiamondDp =
        (style.wrapStrategy === "diamond_dp" ||
          (style.wrapStrategy !== "greedy" && box.shape?.kind === "rounded")) &&
        style.hyphenationEnabled !== true &&
        words.length > 1;

      if (useDiamondDp) {
        const wordWidths = words.map((w) =>
          measureGlyphLine(ctx, w.glyphs, box.fallbackLineHeight).measuredWidth,
        );
        const spaceStyle = words[0]?.glyphs[0]?.style ?? style;
        const spaceGlyph = measureStyledGlyph(ctx, " ", spaceStyle);
        const spaceWidth = spaceGlyph.measuredWidth;
        const maxLinesAllowed = Math.max(
          1,
          Math.floor(box.height / Math.max(1, box.fallbackLineHeight)),
        );
        const targetWidths = Array.from({ length: Math.min(words.length, maxLinesAllowed) }, (_, i) =>
          box.widthAt(cursorY + i * box.fallbackLineHeight, box.fallbackLineHeight),
        );
        const dpLines = wrapLinesDiamondDP(wordWidths, spaceWidth, targetWidths, maxLinesAllowed);
        if (dpLines.length > 0) {
          const snapshotCount = placements.length;
          const snapshotCursorY = cursorY;
          const snapshotMaxWidth = maximumWidth;
          let dpOk = true;
          for (const group of dpLines) {
            const lineGlyphs: StyledGlyph[] = [];
            for (let wi = 0; wi < group.length; wi += 1) {
              const wordIndex = group[wi];
              const wordObj = wordIndex !== undefined ? words[wordIndex] : undefined;
              if (!wordObj) continue;
              if (wi > 0) {
                const sepStyle = wordObj.separator?.style ?? wordObj.glyphs[0]?.style ?? style;
                lineGlyphs.push(measureStyledGlyph(ctx, " ", sepStyle));
              }
              lineGlyphs.push(...wordObj.glyphs);
            }
            if (!pushLine(lineGlyphs)) {
              dpOk = false;
              break;
            }
          }
          if (dpOk) {
            continue;
          }
          placements.length = snapshotCount;
          cursorY = snapshotCursorY;
          maximumWidth = snapshotMaxWidth;
        }
      }

      for (const word of words) {
        let pending = word.glyphs;
        let separator = word.separator;

        while (pending.length > 0) {
          const gap =
            line.length > 0 && separator
              ? [measureStyledGlyph(ctx, " ", separator.style)]
              : [];
          const leading = [...line, ...gap];
          const candidate = [...leading, ...pending];

          if (fits(candidate)) {
            line = candidate;
            break;
          }

          const split =
            style.hyphenationEnabled === true
              ? splitWord(leading, pending)
              : null;

          if (split) {
            if (!pushLine(split.head)) return null;
            line = [];
            pending = split.tail;
            separator = undefined;
            continue;
          }

          if (line.length > 0) {
            if (!pushLine(line)) return null;
            line = [];
            separator = undefined;
            continue;
          }

          if (enforceBounds) return null;
          if (!pushLine(pending)) return null;
          pending = [];
        }
      }

      if (line.length > 0 && !pushLine(line)) return null;
    }

    return createMeasuredLayout(
      placements,
      fontSize,
      maximumWidth + box.paddingX,
      cursorY + box.paddingY,
      box,
    );
  });
