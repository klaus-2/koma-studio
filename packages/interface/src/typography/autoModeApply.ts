import type { AioTextRegion } from "../types/dashboard.types";
import type { RenderTextStyle } from "./renderStyle";
import {
  createDefaultTypographyShape,
  type TypographyPresetStateV1,
  type TypographyStylePreset,
} from "./types";
import { createTypographyStyleFromPreset, getTypographyPresetById } from "./presets";
import { isRegionFieldLocked } from "../utils/region-lock";
import { resolveRenderTextMode } from "../utils/renderModes";
import { applyRenderDefaultsToRegion } from "../utils/dashboard.region.utils";

export interface ApplyModePresetBindingsInput {
  readonly regions: ReadonlyArray<AioTextRegion>;
  readonly renderDefaultStyle: RenderTextStyle;
  readonly typographyPresetState: TypographyPresetStateV1;
  readonly applyDetectedGradientToStyle: (
    region: AioTextRegion,
    style: RenderTextStyle,
  ) => RenderTextStyle;
  readonly targetLanguage?: string | null;
}

export const hasRegionManualStyleEdits = (region: AioTextRegion): boolean =>
  region.renderStyle !== undefined ||
  region.stylePresetId != null ||
  region.renderTextStyleRanges !== undefined ||
  isRegionFieldLocked(region, "style");

export const resolveBoundTypographyPresetForMode = (
  mode: string,
  state: TypographyPresetStateV1,
): TypographyStylePreset | null => {
  const boundId = state.modeBindings[mode];
  return boundId ? getTypographyPresetById(boundId, state) : null;
};

const applyBubbleBoundsIfEnabled = (
  region: AioTextRegion,
  fitTextToBubble: boolean,
): AioTextRegion => {
  if (!fitTextToBubble || isRegionFieldLocked(region, "geometry")) return region;
  const bubble = region.bubbleBbox;
  if (!bubble) return region;
  const mode = resolveRenderTextMode(region);
  if (mode === "text_free" || mode === "text_narration") return region;
  const bw = bubble[2] - bubble[0];
  const bh = bubble[3] - bubble[1];
  const tw = region.bbox[2] - region.bbox[0];
  const th = region.bbox[3] - region.bbox[1];
  if (bw <= tw && bh <= th) return region;
  return {
    ...region,
    textBbox: region.textBbox ?? ([...region.bbox] as [number, number, number, number]),
    bbox: [...bubble] as [number, number, number, number],
    shape: createDefaultTypographyShape(bw, bh, "rounded", "detected"),
  };
};

export const applyModePresetBindingsToRegions = (
  input: ApplyModePresetBindingsInput,
): AioTextRegion[] => {
  const fitTextToBubble = input.typographyPresetState.fitTextToBubble !== false;
  return input.regions.map((rawRegion) => {
    const manual = hasRegionManualStyleEdits(rawRegion);
    const region = manual ? rawRegion : applyBubbleBoundsIfEnabled(rawRegion, fitTextToBubble);
    const preset = manual
      ? null
      : resolveBoundTypographyPresetForMode(
        resolveRenderTextMode(region),
        input.typographyPresetState,
      );
    const enriched = applyRenderDefaultsToRegion(
      region,
      input.renderDefaultStyle,
      input.applyDetectedGradientToStyle,
      preset,
      input.targetLanguage,
    );
    if (manual) return enriched;
    const style = enriched.renderStyle ?? input.renderDefaultStyle;
    if (preset) {
      enriched.renderStyle = input.applyDetectedGradientToStyle(region, {
        ...createTypographyStyleFromPreset(preset, style),
        hyphenationLanguage: style.hyphenationLanguage,
      });
      enriched.stylePresetId = preset.id;
    }
    const size = input.typographyPresetState.fixedFontSize;
    if (size !== undefined) {
      const baseStyle = enriched.renderStyle ?? style;
      enriched.renderStyle = {
        ...baseStyle,
        autoFontSize: false,
        fontSize: size,
        minFontSize: Math.min(size, baseStyle.minFontSize),
      };
    }
    return enriched;
  });
};
