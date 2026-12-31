import type { DewatermarkRoi } from './dewatermarkTypes';

export const idsInPageRange = (
  pageIds: readonly string[],
  fromId: string,
  toId: string,
): string[] => {
  const fromIndex = pageIds.indexOf(fromId);
  const toIndex = pageIds.indexOf(toId);
  if (fromIndex < 0 || toIndex < 0) return [];
  const start = Math.min(fromIndex, toIndex);
  const end = Math.max(fromIndex, toIndex);
  return pageIds.slice(start, end + 1);
};

export const applyIdRange = (
  currentIds: readonly string[],
  rangeIds: readonly string[],
  included: boolean,
): string[] => {
  if (included) {
    const next = [...currentIds];
    const seen = new Set(currentIds);
    for (const imageId of rangeIds) {
      if (seen.has(imageId)) continue;
      seen.add(imageId);
      next.push(imageId);
    }
    return next;
  }
  const removed = new Set(rangeIds);
  return currentIds.filter((imageId) => !removed.has(imageId));
};

export const toggleIdInList = (currentIds: readonly string[], imageId: string): string[] =>
  currentIds.includes(imageId)
    ? currentIds.filter((id) => id !== imageId)
    : [...currentIds, imageId];

export const idsWithBoxes = (
  imageIds: readonly string[],
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[] | undefined>>,
): string[] => imageIds.filter((imageId) => (boxesByImage[imageId]?.length ?? 0) > 0);


export function isLargeFill(
  page: { width: number; height: number },
  boxes: readonly DewatermarkRoi[] = [],
): boolean {
  const area = boxes.reduce((total, box) => total + box.width * box.height, 0);
  return area >= Math.min(page.width * page.height * 0.1, 32_768);
}
