import type { AioTextRegion } from '../../../types/dashboard.types';

export interface OcrTriageItem {
  readonly index: number;
  readonly regionId: string;
  readonly recognizedText: string;
  readonly translatedText: string;
  readonly confidence: number;
  readonly bbox: readonly [number, number, number, number];
}

export const filterRegionsByConfidence = (
  regions: readonly AioTextRegion[],
  maxConfidence = 1.0,
): OcrTriageItem[] =>
  regions
    .map((region, idx) => ({
      index: idx + 1,
      regionId: region.id,
      recognizedText: region.recognizedText ?? '',
      translatedText: region.renderText ?? region.translatedText ?? '',
      confidence: region.ocrScore ?? region.score,
      bbox: region.bbox,
    }))
    .filter((item) => item.confidence <= maxConfidence);

export const reorderRegionList = (
  regions: readonly AioTextRegion[],
  fromIndex: number,
  toIndex: number,
): AioTextRegion[] => {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= regions.length ||
    toIndex >= regions.length ||
    fromIndex === toIndex
  ) {
    return [...regions];
  }
  const copy = [...regions];
  const [moved] = copy.splice(fromIndex, 1);
  if (!moved) return copy;
  copy.splice(toIndex, 0, moved);
  return copy;
};
