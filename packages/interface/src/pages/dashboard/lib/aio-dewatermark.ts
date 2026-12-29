import { deleteDewatermarkTemplate, estimateDewatermark, NoRepeatingWatermarkError } from '@/components/dashboard/dewatermark/dewatermarkApi';
import { composeApplySettings, revokeResultUrls, runDewatermarkBatch } from '@/components/dashboard/dewatermark/dewatermarkBatch';
import { replaceDewatermarkedPages } from '@/components/dashboard/dewatermark/dewatermarkPageInvalidation';
import { DEFAULT_RESTORE_SETTINGS, pickDefaultSampleIds } from '@/components/dashboard/dewatermark/dewatermarkSamples';
import { DEFAULT_MIN_MATCH_SCORE, type DewatermarkResultEntry } from '@/components/dashboard/dewatermark/dewatermarkTypes';
import type { TranslateFn } from '@/i18n';
import type { LoadedImage } from '@/types/dashboard.types';
import { runWithConcurrency } from '@/utils/concurrency';
import { isSameImageCollection } from '../hooks/aio-pipeline.batch-helpers';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useStatusStore } from '../stores/status-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { groupImagesIntoAioChapters } from './aio-chapters';
import { createAioAbortError, throwIfAioAborted } from './run-aio-batch';

const selectSamples = (images: readonly LoadedImage[]): LoadedImage[] => {
  const ids = new Set(pickDefaultSampleIds(images.map((image) => image.id)));
  let budget = 64_000_000;
  return images.filter((image) => {
    const pixels = image.width * image.height;
    if (!ids.has(image.id) || pixels > budget) return false;
    budget -= pixels;
    return true;
  });
};

async function cleanChapter(
  pages: LoadedImage[],
  signal: AbortSignal,
  translate: TranslateFn,
): Promise<DewatermarkResultEntry[]> {
  throwIfAioAborted(signal);
  const selected = selectSamples(pages);
  if (selected.length < 2) throw new NoRepeatingWatermarkError();
  const status = useStatusStore.getState();
  status.setStatusMessage(translate('dewatermark.status.estimating', { count: selected.length }));
  const samples = await runWithConcurrency(selected, 2, async (page) => {
    throwIfAioAborted(signal);
    return { blob: await page.file.toBlob(), name: page.file.name };
  });
  throwIfAioAborted(signal);
  const estimate = await estimateDewatermark(samples, {
    boxes: [], alignment: 'auto', searchRadius: 64, minMatchScore: DEFAULT_MIN_MATCH_SCORE,
    maxAlpha: 0.78, neutralColor: true,
  }, signal);
  try {
    const { bbox, referenceWidth, referenceHeight, sampleCount } = estimate;
    if (bbox.width * bbox.height > referenceWidth * referenceHeight * 0.25 ||
        sampleCount * 2 < selected.length || estimate.confidence < 0.35) {
      throw new NoRepeatingWatermarkError();
    }
    const settings = composeApplySettings(DEFAULT_RESTORE_SETTINGS, 'anywhere', 64, DEFAULT_MIN_MATCH_SCORE, []);
    const outcome = await runDewatermarkBatch(pages, estimate.templateId, () => settings, 'image/png', 1,
      signal, (index, total) => {
        status.setStatusMessage(translate('dewatermark.status.applyingPage', { current: index + 1, total }));
      });
    if (!outcome) throw createAioAbortError();
    if (outcome.failedCount > 0 || outcome.entries.filter((entry) => entry.status === 'cleaned').length < 2) {
      revokeResultUrls(outcome.entries);
      if (outcome.failedCount > 0) throw new Error(translate('dewatermark.error.batchFailed'));
      throw new NoRepeatingWatermarkError();
    }
    return outcome.entries;
  } finally {
    void deleteDewatermarkTemplate(estimate.templateId);
  }
}

export async function prepareAioDewatermark(
  executionImages: LoadedImage[],
  signal: AbortSignal,
  translate: TranslateFn,
): Promise<boolean> {
  const shell = useUiShellStore.getState();
  const entries: DewatermarkResultEntry[] = [];
  const checkSession = (): void => {
    throwIfAioAborted(signal);
    if (!isSameImageCollection(useImageCollectionStore.getState().images, executionImages)) {
      throw createAioAbortError();
    }
  };
  shell.setProcessing(true);
  try {
    checkSession();
    await runWithConcurrency(groupImagesIntoAioChapters(executionImages), 1, async (chapter) => {
      entries.push(...await cleanChapter(chapter.images, signal, translate));
    });
    checkSession();
    replaceDewatermarkedPages(entries, executionImages);
    shell.setDewatermarkBeforeAio(false);
    return true;
  } catch (error) {
    revokeResultUrls(entries);
    checkSession();
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    const uncertain = error instanceof NoRepeatingWatermarkError;
    useStatusStore.getState().setTonedStatus(
      translate(uncertain ? 'dewatermark.entry.review' : 'dewatermark.error.batchFailed'),
      uncertain ? 'warning' : 'error',
    );
    return false;
  }
}
