import type { AioTextRegion } from '../../../types/dashboard.types';
import type { RenderTextStyleRange } from '../../../typography/renderStyle';

export interface SearchReplaceOptions {
  readonly query: string;
  readonly replacement: string;
  readonly useRegex: boolean;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly preserveCase: boolean;
}

export interface SearchMatchEntry {
  readonly matchId: string;
  readonly imageId: string;
  readonly regionId: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly matchCount: number;
}

export interface GlobalReplacePage {
  readonly imageId: string;
  readonly regions: readonly AioTextRegion[];
}

export interface GlobalReplaceUndoSnapshot {
  readonly pages: ReadonlyArray<GlobalReplacePage>;
}

const escapeRegex = (raw: string): string =>
  raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const preserveCaseReplace = (
  matched: string,
  replacement: string,
): string => {
  if (!matched || !replacement) return replacement;
  const letters = matched.replace(/[^a-zA-ZÀ-ÿ]/g, '');
  if (letters.length === 0) return replacement;

  if (letters === letters.toUpperCase() && letters !== letters.toLowerCase()) {
    return replacement.toUpperCase();
  }
  if (letters === letters.toLowerCase() && letters !== letters.toUpperCase()) {
    return replacement.toLowerCase();
  }
  const first = letters[0] ?? '';
  const rest = letters.slice(1);
  if (
    first === first.toUpperCase() &&
    rest === rest.toLowerCase()
  ) {
    return (
      replacement.charAt(0).toUpperCase() + replacement.slice(1).toLowerCase()
    );
  }
  return replacement;
};

const compileSearchRegex = (options: SearchReplaceOptions): RegExp | null => {
  if (!options.query) return null;
  let pattern = options.useRegex ? options.query : escapeRegex(options.query);
  if (options.wholeWord) {
    pattern = `\\b(?:${pattern})\\b`;
  }
  const flags = options.caseSensitive ? 'g' : 'gi';
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
};

export const adjustStyleRangesForReplacement = (
  ranges: readonly RenderTextStyleRange[] | undefined,
  editStart: number,
  removedLen: number,
  insertedLen: number,
): RenderTextStyleRange[] | undefined => {
  if (!ranges || ranges.length === 0) return ranges ? [] : undefined;
  const delta = insertedLen - removedLen;
  const editEnd = editStart + removedLen;
  const adjusted: RenderTextStyleRange[] = [];

  for (const range of ranges) {
    if (range.end <= editStart) {
      adjusted.push(range);
      continue;
    }
    if (range.start >= editEnd) {
      adjusted.push({
        ...range,
        start: range.start + delta,
        end: range.end + delta,
      });
      continue;
    }
    const nextStart = range.start <= editStart ? range.start : editStart + insertedLen;
    const nextEnd = Math.max(nextStart, range.end + delta);
    if (nextEnd > nextStart) {
      adjusted.push({ ...range, start: nextStart, end: nextEnd });
    }
  }
  return adjusted;
};

export const replaceTextWithRanges = (
  text: string,
  ranges: readonly RenderTextStyleRange[] | undefined,
  options: SearchReplaceOptions,
): {
  readonly text: string;
  readonly ranges: RenderTextStyleRange[] | undefined;
  readonly matchCount: number;
} => {
  const regex = compileSearchRegex(options);
  if (!regex || !text) {
    return {
      text,
      ranges: ranges ? [...ranges] : undefined,
      matchCount: 0,
    };
  }

  let currentText = '';
  let lastIndex = 0;
  let matchCount = 0;
  let runningRanges = ranges ? [...ranges] : undefined;
  let cumulativeDelta = 0;

  for (const match of text.matchAll(regex)) {
    const idx = match.index ?? 0;
    const fullMatch = match[0] ?? '';
    if (fullMatch.length === 0) continue;

    let expanded = options.replacement.replace(
      /\$(\$|&|\d+)/g,
      (_tok, group: string) => {
        if (group === '$') return '$';
        if (group === '&') return fullMatch;
        const n = Number.parseInt(group, 10);
        return match[n] ?? '';
      },
    );
    if (options.preserveCase) {
      expanded = preserveCaseReplace(fullMatch, expanded);
    }

    currentText += text.slice(lastIndex, idx) + expanded;
    if (runningRanges && runningRanges.length > 0) {
      runningRanges = adjustStyleRangesForReplacement(
        runningRanges,
        idx + cumulativeDelta,
        fullMatch.length,
        expanded.length,
      );
    }
    cumulativeDelta += expanded.length - fullMatch.length;
    lastIndex = idx + fullMatch.length;
    matchCount += 1;
  }

  if (matchCount === 0) {
    return {
      text,
      ranges: ranges ? [...ranges] : undefined,
      matchCount: 0,
    };
  }

  currentText += text.slice(lastIndex);
  return { text: currentText, ranges: runningRanges, matchCount };
};

export const findGlobalMatches = (
  pages: readonly GlobalReplacePage[],
  options: SearchReplaceOptions,
): SearchMatchEntry[] => {
  const entries: SearchMatchEntry[] = [];
  for (const page of pages) {
    for (const region of page.regions) {
      const source = region.renderText ?? region.translatedText ?? '';
      const replaced = replaceTextWithRanges(source, region.renderTextStyleRanges, options);
      if (replaced.matchCount > 0) {
        entries.push({
          matchId: `${page.imageId}::${region.id}`,
          imageId: page.imageId,
          regionId: region.id,
          beforeText: source,
          afterText: replaced.text,
          matchCount: replaced.matchCount,
        });
      }
    }
  }
  return entries;
};

export const applyGlobalReplacements = (
  pages: readonly GlobalReplacePage[],
  options: SearchReplaceOptions,
  selectedMatchIds?: ReadonlySet<string>,
): {
  readonly updatedPages: GlobalReplacePage[];
  readonly undoSnapshot: GlobalReplaceUndoSnapshot;
  readonly replacedRegions: number;
} => {
  const undoSnapshot: GlobalReplaceUndoSnapshot = {
    pages: pages.map((p) => ({
      imageId: p.imageId,
      regions: p.regions.map((r) => ({ ...r })),
    })),
  };

  let replacedRegions = 0;
  const updatedPages = pages.map((page) => ({
    imageId: page.imageId,
    regions: page.regions.map((region) => {
      const key = `${page.imageId}::${region.id}`;
      if (selectedMatchIds && !selectedMatchIds.has(key)) {
        return region;
      }
      const source = region.renderText ?? region.translatedText ?? '';
      const result = replaceTextWithRanges(source, region.renderTextStyleRanges, options);
      if (result.matchCount === 0) return region;
      replacedRegions += 1;
      return {
        ...region,
        translatedText: result.text,
        renderText: result.text,
        renderTextStyleRanges: result.ranges ?? region.renderTextStyleRanges,
      };
    }),
  }));

  return { updatedPages, undoSnapshot, replacedRegions };
};
