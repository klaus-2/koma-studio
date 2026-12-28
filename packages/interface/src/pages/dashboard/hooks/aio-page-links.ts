import type { TranslateFn } from '@/i18n';
import type { LoadedImage } from '@/types/dashboard.types';
import { revokeLoadedImageUrls } from '@/utils/imagePerformance';
import { releaseManualEditBlobUrls } from '@/utils/managedBlobUrl';
import { createAioManualProgressForIndex } from '../helpers';
import { buildLinkedImage, collectPageSources, linkRange, PageLinkSizeError } from '../lib/aio-page-links';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';
import { useExportStore } from '../stores/export-store';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useManualToolsStore } from '../stores/manual-tools-store';
import { useRegionEditorStore } from '../stores/region-editor-store';
import { useStatusStore } from '../stores/status-store';
import { useUiShellStore } from '../stores/ui-shell-store';

export function hasPageResults(images: readonly LoadedImage[]): boolean {
  const { aioDetectionsByImage } = useRegionEditorStore.getState();
  const { aioManualImageEditsByImage } = useManualToolsStore.getState();
  const { downloadItems } = useExportStore.getState();
  const {
    aioPipelineSnapshots,
    aioImageSnapshotIndexById,
    aioAutoProcessedImageById,
    aioAiBakedImageIds,
    aioManualProgressByImage,
  } = useAioPipelineStore.getState();
  const ids = new Set(images.map((image) => image.id));
  return images.some(({ id }) => {
    const progress = aioManualProgressByImage[id];
    const hasManualProgress = Boolean(
      progress &&
      (progress.currentIndex > 0 ||
        progress.unlockedMaxIndex > 0 ||
        Object.values(progress.statusByStage).some((status) => status === 'done' || status === 'skipped')),
    );
    const isPendingManualPlaceholder =
      Boolean(progress) && !hasManualProgress && !aioAutoProcessedImageById[id];
    const hasSnapshotIndex =
      (aioImageSnapshotIndexById[id] ?? -1) >= 0 && !isPendingManualPlaceholder;
    return Boolean(
      aioDetectionsByImage[id]?.length ||
      aioManualImageEditsByImage[id] ||
      aioAutoProcessedImageById[id] ||
      aioAiBakedImageIds[id] ||
      hasSnapshotIndex ||
      hasManualProgress,
    );
  })
    || downloadItems.some((item) => item.scope === 'aio' && ids.has(item.sourceImageId))
    || aioPipelineSnapshots.some((snapshot) =>
      images.some(({ id }) => snapshot.detectionsByImage[id]?.length)
      || snapshot.aioDownloads.some((entry) => ids.has(entry.sourceImageId)));
}

function replacePageResults(images: readonly LoadedImage[], replacements: readonly LoadedImage[]): void {
  const ids = new Set(images.map((image) => image.id));
  const omit = <T>(record: Record<string, T>): Record<string, T> => {
    const next = { ...record };
    for (const id of ids) delete next[id];
    return next;
  };
  const editor = useRegionEditorStore.getState();
  editor.setAioDetectionsByImage(omit);
  editor.setAioSelectedRegionByImage(omit);
  const manual = useManualToolsStore.getState();
  for (const id of ids) releaseManualEditBlobUrls(manual.aioManualImageEditsByImage[id]);
  manual.setAioManualImageEditsByImage(omit);
  manual.setAioManualHealingBusyByImage(omit);
  const pipeline = useAioPipelineStore.getState();
  const indices = omit(pipeline.aioImageSnapshotIndexById);
  const progress = omit(pipeline.aioManualProgressByImage);
  for (const { id } of replacements) {
    indices[id] = -1;
    progress[id] = createAioManualProgressForIndex(0);
  }
  pipeline.setAioImageSnapshotIndexById(indices);
  pipeline.setAioAutoProcessedImageById(omit);
  pipeline.setAioManualProgressByImage(progress);
  pipeline.setAioAiBakedImageIds(omit);
  pipeline.setAioPipelineSnapshots((snapshots) => snapshots.map((snapshot) => ({
    ...snapshot,
    detectionsByImage: omit(snapshot.detectionsByImage),
    selectedRegionByImage: omit(snapshot.selectedRegionByImage),
    aioDownloads: snapshot.aioDownloads.filter((item) => !ids.has(item.sourceImageId)),
  })));
  useExportStore.getState().setDownloadItems((items) => items.filter((item) => {
    if (item.scope !== 'aio' || !ids.has(item.sourceImageId)) return true;
    if (item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
    return false;
  }));
}

export async function changePageLinks(
  range: readonly LoadedImage[],
  t: TranslateFn,
  splitAt?: number,
): Promise<void> {
  const first = range[0];
  const last = range.at(-1);
  const shell = useUiShellStore.getState();
  const store = useImageCollectionStore.getState();
  if (!first || !last || shell.mode !== 'aio' || shell.processing || store.isExtractingUploads ||
      useExportStore.getState().aioExporting || useAioPipelineStore.getState().aioAbortController) return;
  if (splitAt === undefined && range.length < 2) return;
  if (splitAt !== undefined && (range.length !== 1 || !first.linkedPages || splitAt < 0 || splitAt >= first.linkedPages.length)) return;
  const index = store.images.findIndex((image) => image.id === first.id);
  const { aioDetectionsByImage } = useRegionEditorStore.getState();
  const { aioManualImageEditsByImage } = useManualToolsStore.getState();
  const snapshots = useAioPipelineStore.getState().aioPipelineSnapshots;
  const currentRangeMatches = (images: LoadedImage[]): boolean => {
    if (images[index]?.id !== first.id || useExportStore.getState().aioExporting) return false;
    const visible = splitAt === undefined ? linkRange(images, first.id, last.id) : [images[index]];
    const editor = useRegionEditorStore.getState();
    const manual = useManualToolsStore.getState();
    if (snapshots !== useAioPipelineStore.getState().aioPipelineSnapshots || visible.length !== range.length) return false;
    return range.every((image, offset) => {
      const current = visible[offset];
      const { id } = image;
      return current?.id === id && current.file === image.file && current.rotation === image.rotation &&
        current.chapterId === image.chapterId && current.chapterLabel === image.chapterLabel && current.filters === image.filters &&
        editor.aioDetectionsByImage[id] === aioDetectionsByImage[id] && !manual.aioManualHealingBusyByImage[id] &&
        manual.aioManualImageEditsByImage[id] === aioManualImageEditsByImage[id];
    });
  };
  if (!currentRangeMatches(store.images)) return;
  const status = useStatusStore.getState();
  shell.setProcessing(true);
  let replacements: LoadedImage[] = [];
  try {
    const pages = await collectPageSources(range);
    let groups = [pages];
    if (splitAt === 0) groups = pages.map((page) => [page]);
    else if (splitAt !== undefined) groups = [pages.slice(0, splitAt), pages.slice(splitAt)];
    replacements = await Promise.all(groups.map((group) => buildLinkedImage(group, first)));
    const current = useImageCollectionStore.getState().images;
    if (useUiShellStore.getState().mode !== 'aio' || !currentRangeMatches(current)) return;
    const ids = new Set(range.map((image) => image.id));
    const removed = current.filter((image) => ids.has(image.id));
    const next = current.filter((image) => !ids.has(image.id));
    next.splice(index, 0, ...replacements);
    for (const image of replacements) {
      if (image.file.kind === 'direct') image.url = URL.createObjectURL(image.file.resident);
    }
    useImageCollectionStore.setState({ images: next, activeId: replacements[0]?.id ?? null });
    replacePageResults(removed, replacements);
    revokeLoadedImageUrls(removed, next);
    status.setTonedStatus(t(splitAt === undefined ? 'dashboard.sidebar.pagesLinked' : 'dashboard.sidebar.pagesUnlinked', { count: pages.length }), 'success');
  } catch (error) {
    const replacementSet = new Set(replacements);
    if (!useImageCollectionStore.getState().images.some((image) => replacementSet.has(image))) {
      revokeLoadedImageUrls(replacements);
    }
    console.error('AIO page link failed', error);
    status.setTonedStatus(t(error instanceof PageLinkSizeError ? 'dashboard.sidebar.linkLimit' : 'dashboard.sidebar.linkFailed'), 'error');
  } finally {
    shell.setProcessing(false);
  }
}
