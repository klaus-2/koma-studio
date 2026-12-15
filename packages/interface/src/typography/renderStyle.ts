import type {
  NativeTextEffectPresetId,
  RenderTextEffectBaseSnapshot,
} from "./textEffects.types";

export type RenderTextAlign = "left" | "center" | "right";
export type RenderTextDirection = "auto" | "ltr" | "rtl";
export type RenderTextOrientation = "horizontal" | "vertical";
export type RenderTextPathMode = "normal" | "circular" | "bezier";
export type RenderTextWrapStrategy = "greedy" | "diamond_dp";
export type RenderTextStrokeAlignment = "center" | "inside" | "outside";
export type RenderTextBoutenStyle = "none" | "dot" | "circle" | "sesame";
export type RenderTextWarpMode = "none" | "bend" | "wave";
export type RenderTextGlowMode = "none" | "inner" | "outer";

export interface RenderTextShadowLayer {
  fillCssValue: string;
  opacity: number;
  blur: number;
  offsetX: number;
  offsetY: number;
}

export interface RenderTextStyle {
  fontFamily: string;
  fontSize: number;
  minFontSize: number;
  autoFontSize: boolean;
  lineSpacing: number;
  textOrientation: RenderTextOrientation;
  textPathMode: RenderTextPathMode;
  circularRadiusScale: number;
  circularStartAngle: number;
  circularLetterSpacing: number;
  rotation: number;
  skewX: number;
  skewY: number;
  alignment: RenderTextAlign;
  textDirection?: RenderTextDirection;
  bold: boolean;
  italic: boolean;
  uppercase: boolean;
  underline: boolean;
  opacity: number;
  shadowEnabled: boolean;
  shadowColor: string;
  shadowFillCssValue?: string;
  shadowGradientEnabled: boolean;
  shadowGradientStartColor: string;
  shadowGradientEndColor: string;
  shadowGradientAngle: number;
  shadowOpacity: number;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  shadowLayers?: RenderTextShadowLayer[];
  color: string;
  fillCssValue?: string;
  gradientEnabled: boolean;
  gradientStartColor: string;
  gradientEndColor: string;
  gradientAngle: number;
  detectGradient: boolean;
  hyphenationEnabled: boolean;
  hyphenationLanguage?: string;
  outlineColor: string;
  outlineOpacity: number;
  outlineWidth: number;
  textEffectPreset: NativeTextEffectPresetId;
  textEffectIntensity: number;
  textEffectBaseSnapshot?: RenderTextEffectBaseSnapshot | null;
  wrapStrategy?: RenderTextWrapStrategy;
  strokeAlignment?: RenderTextStrokeAlignment;
  autoLightTextStroke?: boolean;
  concentricFillHoles?: boolean;
  opticalPunctuationAlign?: boolean;
  rubyEnabled?: boolean;
  tateChuYokoEnabled?: boolean;
  boutenStyle?: RenderTextBoutenStyle;
  kinsokuEnabled?: boolean;
  bezierPathPoints?: ReadonlyArray<readonly [number, number]>;
  perspectiveQuad?: readonly [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
  ];
  warpMode?: RenderTextWarpMode;
  warpAmount?: number;
  warpFrequency?: number;
  innerShadowEnabled?: boolean;
  innerShadowColor?: string;
  innerShadowBlur?: number;
  innerShadowOffsetX?: number;
  innerShadowOffsetY?: number;
  glowMode?: RenderTextGlowMode;
  glowColor?: string;
  glowBlur?: number;
  glowOpacity?: number;
  blendMode?: GlobalCompositeOperation;
  alphaMaskDataUrl?: string;
  inkBrushEnabled?: boolean;
  inkBrushRoughness?: number;
  inkBrushSeed?: number;
}

export interface RenderTextStyleRange {
  start: number;
  end: number;
  style: Partial<RenderTextStyle>;
}
