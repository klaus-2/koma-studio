export type {
  RenderTextAlign,
  RenderTextDirection,
  RenderTextOrientation,
  RenderTextPathMode,
  RenderTextStyle,
  RenderTextStyleRange,
} from "../typography/renderStyle";
export type {
  RenderTextLayout,
  RenderTextLinePlacement,
  RenderTextPlacementSegment,
} from "./renderText.types";
export type { ResolvedCanvasTextDirection } from "./renderText.direction";
export {
  hasRtlScript,
  normalizeTextDirection,
  resolveTextDirection,
} from "./renderText.direction";
export { computeRenderTextLayout } from "./renderText.measure";
export { drawRenderedTextInRegion } from "./renderText.draw";
