import type {
  DewatermarkAlignment,
  DewatermarkEstimateResult,
  DewatermarkRestoreSettings,
  DewatermarkRoi,
  DewatermarkSampleBox,
} from './dewatermarkTypes';

export const MAX_ESTIMATE_PAGES = 32;
const MAX_AUTO_SAMPLE_PAGES = 20;

export const DEFAULT_RESTORE_SETTINGS: DewatermarkRestoreSettings = {
  strength: 1,
  alphaThreshold: 0.03,
  dehalo: 0.25,
  fillOpaque: true,
  offsetX: 0,
  offsetY: 0,
};

export const pickDefaultSampleIds = (imageIds: readonly string[]): string[] => {
  if (imageIds.length <= MAX_AUTO_SAMPLE_PAGES) return [...imageIds];
  const picked: string[] = [];
  const seen = new Set<string>();
  const step = (imageIds.length - 1) / (MAX_AUTO_SAMPLE_PAGES - 1);
  for (let idx = 0; idx < MAX_AUTO_SAMPLE_PAGES; idx += 1) {
    const id = imageIds[Math.round(idx * step)];
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      picked.push(id);
    }
  }
  return picked;
};

export interface EstimateSamplePlan {
  imageIds: string[];
  boxes: DewatermarkSampleBox[];
  droppedCount: number;
}

const boxesOf = (
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>,
  imageId: string,
): readonly DewatermarkRoi[] => boxesByImage[imageId] ?? [];

const pushUnique = (ordered: string[], seen: Set<string>, imageId: string, known: ReadonlySet<string>): void => {
  if (!known.has(imageId) || seen.has(imageId)) return;
  seen.add(imageId);
  ordered.push(imageId);
};

export const planEstimateSamples = (
  chapterIds: readonly string[],
  selectedSampleIds: readonly string[],
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>,
): EstimateSamplePlan => {
  const known = new Set(chapterIds);
  const selected = new Set(selectedSampleIds);
  const boxedIds = chapterIds.filter((imageId) => boxesOf(boxesByImage, imageId).length > 0);
  const selectedIds = chapterIds.filter((imageId) => selected.has(imageId));
  const referenceId = boxedIds[0] ?? selectedIds[0];
  if (referenceId === undefined) {
    return { imageIds: [], boxes: [], droppedCount: 0 };
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  pushUnique(ordered, seen, referenceId, known);
  for (const imageId of boxedIds) pushUnique(ordered, seen, imageId, known);
  for (const imageId of selectedIds) pushUnique(ordered, seen, imageId, known);

  const imageIds = ordered.slice(0, MAX_ESTIMATE_PAGES);
  const boxes: DewatermarkSampleBox[] = [];
  imageIds.forEach((imageId, pageIndex) => {
    for (const box of boxesOf(boxesByImage, imageId)) {
      boxes.push({ pageIndex, x: box.x, y: box.y, width: box.width, height: box.height });
    }
  });
  return { imageIds, boxes, droppedCount: ordered.length - imageIds.length };
};

export const estimateValidationKey = (
  alignment: DewatermarkAlignment,
  totalBoxCount: number,
  samplePageCount: number,
): string | null => {
  if (alignment === 'manual') {
    return samplePageCount > 0 && totalBoxCount >= 2 ? null : 'dewatermark.error.manualNeedsBoxes';
  }
  if ((alignment === 'vertical' || alignment === 'anywhere') && totalBoxCount < 1) {
    return 'dewatermark.error.boxRequired';
  }
  if (samplePageCount < 2) return 'dewatermark.error.minSamples';
  return null;
};

export const mapSkippedSampleIds = (
  skippedPages: readonly number[],
  sampleIds: readonly string[],
): string[] => {
  const ids: string[] = [];
  for (const pageIndex of skippedPages) {
    const imageId = sampleIds[pageIndex];
    if (imageId !== undefined) ids.push(imageId);
  }
  return ids;
};

export const mapDetectedBoxes = (
  estimate: DewatermarkEstimateResult,
  sampleIds: readonly string[],
): Record<string, DewatermarkRoi> => {
  const detected: Record<string, DewatermarkRoi> = {};
  for (const offset of estimate.offsets) {
    const imageId = sampleIds[offset.pageIndex];
    if (imageId === undefined) continue;
    detected[imageId] = {
      x: estimate.bbox.x + offset.dx,
      y: estimate.bbox.y + offset.dy,
      width: estimate.bbox.width,
      height: estimate.bbox.height,
    };
  }
  return detected;
};
