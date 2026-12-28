import { useAioPipelineStore } from '../../../pages/dashboard/stores/aio-pipeline-store';
import { useCleanerStore } from '../../../pages/dashboard/stores/cleaner-store';
import { useExportStore } from '../../../pages/dashboard/stores/export-store';
import { useImageCollectionStore } from '../../../pages/dashboard/stores/image-collection-store';
import { useManualToolsStore } from '../../../pages/dashboard/stores/manual-tools-store';
import { useRegionEditorStore } from '../../../pages/dashboard/stores/region-editor-store';
import { useTranslatorStore } from '../../../pages/dashboard/stores/translator-store';
import { useTypographerStore } from '../../../pages/dashboard/stores/typographer-store';
import type { LoadedImage } from '../../../types/dashboard.types';
import { revokeLoadedImageUrls } from '../../../utils/imagePerformance';
import { releaseManagedBlobUrls, releaseManualEditBlobUrls } from '../../../utils/managedBlobUrl';
import { createDirectPageFile } from '../../../utils/page-source';
import { revokeResultUrls } from './dewatermarkBatch';
import type { DewatermarkResultEntry } from './dewatermarkTypes';
import type { TypographySession } from '../../../typography/types';

const dropImageKeys = <T,>(record: Record<string, T>, imageIds: ReadonlySet<string>): Record<string, T> => {
  const next = { ...record };
  for (const imageId of imageIds) {
    delete next[imageId];
  }
  return next;
};

const invalidatePipelinePageState = (imageIds: ReadonlySet<string>): void => {
  const cleaner = useCleanerStore.getState();
  const translator = useTranslatorStore.getState();
  const regions = useRegionEditorStore.getState();
  const manualTools = useManualToolsStore.getState();
  releaseManagedBlobUrls([...imageIds].map((imageId) => cleaner.cleanerProcessedBaseByImage[imageId]));
  releaseManagedBlobUrls([...imageIds].map((imageId) => translator.translatorProcessedBaseByImage[imageId]));
  for (const imageId of imageIds) {
    releaseManualEditBlobUrls(cleaner.cleanerManualImageEditsByImage[imageId]);
    releaseManualEditBlobUrls(manualTools.aioManualImageEditsByImage[imageId]);
  }
  cleaner.setCleanerDetectionsByImage((prev) => dropImageKeys(prev, imageIds));
  cleaner.setCleanerSelectedRegionByImage((prev) => dropImageKeys(prev, imageIds));
  cleaner.setCleanerProcessedBaseByImage((prev) => dropImageKeys(prev, imageIds));
  cleaner.setCleanerRunMetaByImage((prev) => dropImageKeys(prev, imageIds));
  cleaner.setCleanerManualImageEditsByImage((prev) => dropImageKeys(prev, imageIds));
  cleaner.setCleanerHealingBusyByImage((prev) => dropImageKeys(prev, imageIds));
  translator.setTranslatorDetectionsByImage((prev) => dropImageKeys(prev, imageIds));
  translator.setTranslatorSelectedRegionByImage((prev) => dropImageKeys(prev, imageIds));
  translator.setTranslatorRunMetaByImage((prev) => dropImageKeys(prev, imageIds));
  translator.setTranslatorProcessedBaseByImage((prev) => dropImageKeys(prev, imageIds));
  regions.setAioDetectionsByImage((prev) => dropImageKeys(prev, imageIds));
  regions.setAioSelectedRegionByImage((prev) => dropImageKeys(prev, imageIds));
  manualTools.setAioManualImageEditsByImage((prev) => dropImageKeys(prev, imageIds));
};

const invalidateTypographerSessions = (imageIds: ReadonlySet<string>): void => {
  const store = useTypographerStore.getState();
  store.setTypographerSessionsByImage((prev) => {
    const next: Record<string, TypographySession> = {};
    let changed = false;
    for (const [imageId, session] of Object.entries(prev)) {
      if (imageIds.has(imageId)) changed = true;
      else next[imageId] = session;
    }
    return changed ? next : prev;
  });
  store.setTypographerMultiSelectedByImage((prev) => {
    const next = dropImageKeys(prev, imageIds);
    return Object.keys(next).length === Object.keys(prev).length ? prev : next;
  });
};

const invalidateExportDownloadItems = (imageIds: ReadonlySet<string>): void => {
  useExportStore.getState().setDownloadItems((prev) => {
    let changed = false;
    const next = prev.filter((item) => {
      if (
        item.scope !== 'watermark' &&
        item.sourceImageId !== undefined &&
        imageIds.has(item.sourceImageId)
      ) {
        changed = true;
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
        return false;
      }
      return true;
    });
    return changed ? next : prev;
  });
};

export const invalidateReplacedPageState = (imageIds: ReadonlySet<string>): void => {
  if (imageIds.size === 0) return;
  invalidatePipelinePageState(imageIds);
  useAioPipelineStore.getState().invalidateAioPipelineImages(imageIds);
  invalidateTypographerSessions(imageIds);
  invalidateExportDownloadItems(imageIds);
};

export const replaceDewatermarkedPages = (
  results: readonly DewatermarkResultEntry[],
  executionImages?: LoadedImage[],
): Set<string> => {
  const replacements = new Map(results.filter((entry) => entry.status === 'cleaned')
    .map((entry) => [entry.sourceImageId, entry]));
  const current = useImageCollectionStore.getState().images;
  const transferred = new Set<string>();
  const updated = current.map((image) => {
    const entry = replacements.get(image.id);
    if (!entry) return image;
    transferred.add(image.id);
    const file = new File([entry.blob], entry.name, { type: entry.blob.type || 'image/png' });
    return {
      ...image,
      file: createDirectPageFile(file),
      url: entry.previewUrl,
      thumbnailUrl: entry.previewUrl,
      previewUrl: entry.previewUrl,
    };
  });
  if (transferred.size === 0) return transferred;
  if (executionImages) {
    updated.forEach((image, index) => { executionImages[index] = image; });
  }
  useImageCollectionStore.getState().setImages(updated);
  revokeLoadedImageUrls(current, updated);
  invalidateReplacedPageState(transferred);
  revokeResultUrls(results.filter((entry) => !transferred.has(entry.sourceImageId)));
  return transferred;
};
