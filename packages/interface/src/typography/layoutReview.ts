import type { AioTextRegion } from "../types/dashboard.types";
import type { RenderTextStyle } from "./renderStyle";
import {
  deriveOverflowIssues,
  type RegionIssue,
  type RegionTextMeasure,
} from "../utils/region-review";

export type RGBTriple = readonly [number, number, number];

export interface LayoutAutoFixProposal {
  readonly regionId: string;
  readonly kind: "missing_glyph" | "low_contrast" | "overflow";
  readonly description: string;
  readonly patchStyle: Partial<RenderTextStyle>;
}

export interface LayoutReviewOptions {
  readonly measure?: RegionTextMeasure;
  readonly supportedCodePoints?: ReadonlySet<number>;
  readonly measureGlyphWidth?: (ch: string) => number;
  readonly fallbackFontFamily?: string;
  readonly defaultBgRgb?: RGBTriple;
}

export interface LayoutReviewResult {
  readonly issues: RegionIssue[];
  readonly proposals: LayoutAutoFixProposal[];
}

export interface ReferenceStyleObservation {
  readonly fgRgb: RGBTriple;
  readonly outlineRgb?: RGBTriple;
  readonly outlineWidth?: number;
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly uppercase?: boolean;
  readonly alignment?: "left" | "center" | "right";
  readonly textOrientation?: "horizontal" | "vertical";
}

const srgbChannelToLinear = (value: number): number => {
  const c = Math.max(0, Math.min(255, value)) / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

export const relativeLuminance = (rgb: RGBTriple): number =>
  0.2126 * srgbChannelToLinear(rgb[0]) +
  0.7152 * srgbChannelToLinear(rgb[1]) +
  0.0722 * srgbChannelToLinear(rgb[2]);

export const contrastRatio = (fgRgb: RGBTriple, bgRgb: RGBTriple): number => {
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
};

const parseCssColorToRgb = (cssColor: string | undefined): RGBTriple | null => {
  if (!cssColor) return null;
  const trimmed = cssColor.trim();
  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(trimmed);
  if (hex6?.[1]) {
    return [
      Number.parseInt(hex6[1].slice(0, 2), 16),
      Number.parseInt(hex6[1].slice(2, 4), 16),
      Number.parseInt(hex6[1].slice(4, 6), 16),
    ];
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (hex3?.[1]) {
    const ch = Array.from(hex3[1]);
    return [
      Number.parseInt((ch[0] ?? "0") + (ch[0] ?? "0"), 16),
      Number.parseInt((ch[1] ?? "0") + (ch[1] ?? "0"), 16),
      Number.parseInt((ch[2] ?? "0") + (ch[2] ?? "0"), 16),
    ];
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(trimmed);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
};

const rgbToHex = (rgb: RGBTriple): string =>
  `#${rgb
    .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0"))
    .join("")}`;

export const detectMissingGlyphs = (
  text: string,
  supportedCodePoints?: ReadonlySet<number>,
  measureGlyphWidth?: (ch: string) => number,
): string[] => {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (seen.has(ch)) continue;
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (ch === "\uFFFD" || ch === "\u25A1") {
      seen.add(ch);
      missing.push(ch);
      continue;
    }
    if (supportedCodePoints && !supportedCodePoints.has(cp)) {
      seen.add(ch);
      missing.push(ch);
      continue;
    }
    if (measureGlyphWidth && measureGlyphWidth(ch) <= 0) {
      seen.add(ch);
      missing.push(ch);
    }
  }
  return missing;
};

export const reviewRegionLayout = (
  imageId: string,
  regions: AioTextRegion[],
  options: LayoutReviewOptions = {},
): LayoutReviewResult => {
  const issues: RegionIssue[] = [];
  const proposals: LayoutAutoFixProposal[] = [];

  if (options.measure) {
    const overflowIssues = deriveOverflowIssues(imageId, regions, options.measure);
    issues.push(...overflowIssues);
    for (const issue of overflowIssues) {
      const region = regions.find((r) => r.id === issue.regionId);
      const currentSize = region?.renderStyle?.fontSize ?? 16;
      const minSize = region?.renderStyle?.minFontSize ?? 8;
      const nextSize = Math.max(minSize, Math.round(currentSize * 0.85));
      proposals.push({
        regionId: issue.regionId,
        kind: "overflow",
        description: `Reduce font size to ${nextSize}px`,
        patchStyle: { fontSize: nextSize, wrapStrategy: "diamond_dp" },
      });
    }
  }

  for (const region of regions) {
    const text = region.renderText ?? region.translatedText ?? "";
    if (!text.trim()) continue;

    if (options.supportedCodePoints || options.measureGlyphWidth) {
      const missing = detectMissingGlyphs(
        text,
        options.supportedCodePoints,
        options.measureGlyphWidth,
      );
      if (missing.length > 0) {
        issues.push({
          kind: "missing_glyph",
          imageId,
          regionId: region.id,
          detail: `Missing glyphs: ${missing.slice(0, 6).join(" ")}`,
        });
        proposals.push({
          regionId: region.id,
          kind: "missing_glyph",
          description: "Switch to fallback Unicode font",
          patchStyle: { fontFamily: options.fallbackFontFamily ?? "Noto Sans" },
        });
      }
    }

    const fgRgb =
      parseCssColorToRgb(region.renderStyle?.color) ??
      region.detectedForegroundRgb ??
      ([20, 20, 20] as const);
    const bgRgb = options.defaultBgRgb ?? ([255, 255, 255] as const);
    const ratio = contrastRatio(fgRgb, bgRgb);
    const fontSize = region.renderStyle?.fontSize ?? 16;
    const minRatio = fontSize >= 24 ? 3.0 : 4.5;
    const hasOutline = (region.renderStyle?.outlineWidth ?? 0) >= 1;
    if (ratio < minRatio && !hasOutline) {
      const fgLum = relativeLuminance(fgRgb);
      const outlineColor = fgLum > 0.5 ? "#111111" : "#ffffff";
      issues.push({
        kind: "low_contrast",
        imageId,
        regionId: region.id,
        detail: `Contrast ${ratio.toFixed(2)}:1 below ${minRatio}:1`,
      });
      proposals.push({
        regionId: region.id,
        kind: "low_contrast",
        description: `Add ${outlineColor} outline for contrast`,
        patchStyle: {
          outlineColor,
          outlineWidth: Math.max(2, Math.round(fontSize * 0.16)),
          outlineOpacity: 1,
          concentricFillHoles: true,
        },
      });
    }
  }

  return { issues, proposals };
};

export const applyLayoutAutoFixes = (
  regions: readonly AioTextRegion[],
  proposals: readonly LayoutAutoFixProposal[],
): AioTextRegion[] => {
  const byRegion = new Map<string, Partial<RenderTextStyle>>();
  for (const proposal of proposals) {
    const existing = byRegion.get(proposal.regionId) ?? {};
    byRegion.set(proposal.regionId, { ...existing, ...proposal.patchStyle });
  }
  return regions.map((region) => {
    const patch = byRegion.get(region.id);
    if (!patch || !region.renderStyle) return region;
    return {
      ...region,
      renderStyle: {
        ...region.renderStyle,
        ...patch,
      },
    };
  });
};

export const buildReferenceStyleRecipe = (
  sample: ReferenceStyleObservation,
): Partial<RenderTextStyle> => {
  const recipe: Partial<RenderTextStyle> = {
    color: rgbToHex(sample.fgRgb),
    concentricFillHoles: true,
    opticalPunctuationAlign: true,
  };
  if (sample.outlineRgb) {
    recipe.outlineColor = rgbToHex(sample.outlineRgb);
    recipe.outlineWidth = Math.max(1, sample.outlineWidth ?? 2);
    recipe.outlineOpacity = 1;
  }
  if (sample.fontFamily) recipe.fontFamily = sample.fontFamily;
  if (sample.fontSize !== undefined && sample.fontSize > 0) recipe.fontSize = sample.fontSize;
  if (sample.bold !== undefined) recipe.bold = sample.bold;
  if (sample.italic !== undefined) recipe.italic = sample.italic;
  if (sample.uppercase !== undefined) recipe.uppercase = sample.uppercase;
  if (sample.alignment) recipe.alignment = sample.alignment;
  if (sample.textOrientation) recipe.textOrientation = sample.textOrientation;
  return recipe;
};
