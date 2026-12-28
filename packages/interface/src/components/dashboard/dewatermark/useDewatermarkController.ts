import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../../i18n';
import type { TranslationVars } from '../../../i18n/messages';
import { useAioPipelineStore } from '../../../pages/dashboard/stores/aio-pipeline-store';
import { useStatusStore } from '../../../pages/dashboard/stores/status-store';
import { useUiShellStore } from '../../../pages/dashboard/stores/ui-shell-store';
import { runWithConcurrency } from '../../../utils/concurrency';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import {
  buildDewatermarkOutputName,
  deduplicateOutputName,
  deleteDewatermarkTemplate,
  estimateDewatermark,
  inpaintDewatermarkBoxes,
  repairDewatermarkWithQwen,
} from './dewatermarkApi';
import { buildDewatermarkZip, composeApplySettings, revokeResultUrls, runDewatermarkBatch } from './dewatermarkBatch';
import { replaceDewatermarkedPages } from './dewatermarkPageInvalidation';
import { composeBoxRepair } from './dewatermarkRepair';
import {
  DEFAULT_RESTORE_SETTINGS,
  MAX_ESTIMATE_PAGES,
  estimateValidationKey,
  mapDetectedBoxes,
  mapSkippedSampleIds,
  pickDefaultSampleIds,
  planEstimateSamples,
} from './dewatermarkSamples';
import type {
  DewatermarkAlignment,
  DewatermarkCompareMode,
  DewatermarkController,
  DewatermarkEstimateResult,
  DewatermarkPageStatus,
  DewatermarkRestoreSettings,
  DewatermarkResultEntry,
  DewatermarkRoi,
  DewatermarkWorkspaceProps,
} from './dewatermarkTypes';
import { DEFAULT_MIN_MATCH_SCORE } from './dewatermarkTypes';
import { useDewatermarkBoxes } from './useDewatermarkBoxes';
import { useDewatermarkPreview } from './useDewatermarkPreview';

export type { DewatermarkController };

const EMPTY_BOXES: readonly DewatermarkRoi[] = [];

const countStatus = (
  results: readonly DewatermarkResultEntry[],
  match: (status: DewatermarkPageStatus) => boolean,
): number => results.reduce((count, entry) => count + (match(entry.status) ? 1 : 0), 0);

export function useDewatermarkController(props: DewatermarkWorkspaceProps): DewatermarkController {
  const {
    images,
    outputType,
    outputQuality,
    processing,
    ensureVerifiedEmailOrNotify,
    registerDownloads,
    recordProcessedPages,
    triggerBlobDownload,
    onSentToWorkspace,
  } = props;

  const { t, translateDynamic } = useI18n();
  const setProcessing = useUiShellStore((s) => s.setProcessing);
  const setProgress = useUiShellStore((s) => s.setProgress);
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);
  const text = useCallback(
    (key: string, vars?: TranslationVars) => translateDynamic(key, vars),
    [translateDynamic],
  );

  const [selectedActiveImageId, setSelectedActiveImageId] = useState<string | null>(null);
  const [customSampleIds, setCustomSampleIds] = useState<string[] | null>(null);
  const [sampleSignature, setSampleSignature] = useState<string | null>(null);
  const [alignment, setAlignment] = useState<DewatermarkAlignment>(props.initialAlignment ?? 'fixed');
  const [searchRadius, setSearchRadius] = useState(64);
  const [minMatchScore, setMinMatchScore] = useState(DEFAULT_MIN_MATCH_SCORE);
  const [maxAlpha, setMaxAlpha] = useState(0.78);
  const [neutralColor, setNeutralColor] = useState(true);
  const [restoreSettings, setRestoreSettingsState] = useState<DewatermarkRestoreSettings>(DEFAULT_RESTORE_SETTINGS);
  const [estimate, setEstimate] = useState<DewatermarkEstimateResult | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateSampleIds, setEstimateSampleIds] = useState<string[]>([]);
  const [skippedSampleIds, setSkippedSampleIds] = useState<string[]>([]);
  const [detectedBoxesByImage, setDetectedBoxesByImage] = useState<Record<string, DewatermarkRoi>>({});
  const [loadedPage, setLoadedPage] = useState<{ file: WatermarkLoadedImage['file']; url: string } | null>(null);
  const [compareMode, setCompareMode] = useState<DewatermarkCompareMode>('split');
  const [compareSplit, setCompareSplit] = useState(50);
  const [results, setResults] = useState<DewatermarkResultEntry[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const nextRepairSeed = useRef(42);
  const resultsRef = useRef<DewatermarkResultEntry[]>([]);
  const templateIdRef = useRef<string | null>(null);
  const boxes = useDewatermarkBoxes(useMemo(() => images.map((img) => img.id), [images]));

  useEffect(() => {
    templateIdRef.current = estimate?.templateId ?? null;
  }, [estimate]);

  useEffect(() => {
    resultsRef.current = results;
  }, [results]);

  const validImageIdSet = useMemo(() => new Set(images.map((img) => img.id)), [images]);
  const imageSignature = useMemo(() => images.map((img) => img.id).join('\n'), [images]);

  const selectedSampleIds = useMemo(() => {
    if (customSampleIds !== null) {
      const kept = customSampleIds.filter((id) => validImageIdSet.has(id));
      if (sampleSignature === imageSignature || kept.length >= 2) return kept;
    }
    return pickDefaultSampleIds(images.map((img) => img.id));
  }, [customSampleIds, imageSignature, images, sampleSignature, validImageIdSet]);

  const selectedSampleIdSet = useMemo(() => new Set(selectedSampleIds), [selectedSampleIds]);

  const activeImage = useMemo(() => {
    if (selectedActiveImageId !== null && validImageIdSet.has(selectedActiveImageId)) {
      return images.find((img) => img.id === selectedActiveImageId) ?? images[0] ?? null;
    }
    return images[0] ?? null;
  }, [images, selectedActiveImageId, validImageIdSet]);

  const activeImageId = activeImage?.id ?? null;
  const activeFile = activeImage?.file;
  const directUrl = activeImage?.url;
  const activeImageUrl = directUrl || (loadedPage && loadedPage.file === activeFile ? loadedPage.url : null);
  const activeBoxes =
    activeImageId === null ? EMPTY_BOXES : (boxes.boxesByImage[activeImageId] ?? EMPTY_BOXES);
  const manualRepair = results.find((entry) => entry.sourceImageId === activeImageId && entry.matchScore === null);
  const previewSettings = useMemo(() => {
    if (!estimate || manualRepair) return null;
    return composeApplySettings(restoreSettings, alignment, searchRadius, minMatchScore, activeBoxes);
  }, [activeBoxes, alignment, estimate, manualRepair, minMatchScore, restoreSettings, searchRadius]);

  const preview = useDewatermarkPreview(
    activeImage,
    estimate?.templateId ?? null,
    previewSettings,
    t('dewatermark.error.previewFailed'),
  );

  useEffect(() => {
    if (!activeFile || directUrl) return;
    let cancelled = false;
    let ownedUrl: string | null = null;
    void activeFile
      .toBlob()
      .then((blob) => {
        if (cancelled) return;
        ownedUrl = URL.createObjectURL(blob);
        setLoadedPage({ file: activeFile, url: ownedUrl });
      })
      .catch(() => {
        if (!cancelled) setErrorMessage(t('dewatermark.error.previewFailed'));
      });
    return () => {
      cancelled = true;
      if (ownedUrl) {
        URL.revokeObjectURL(ownedUrl);
        setLoadedPage(null);
      }
    };
  }, [activeFile, directUrl, t]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      preview.previewAbortRef.current?.abort();
      revokeResultUrls(resultsRef.current);
      if (templateIdRef.current) void deleteDewatermarkTemplate(templateIdRef.current);
    };
  }, [preview.previewAbortRef]);

  const setActiveImageId = useCallback((imageId: string) => {
    setSelectedActiveImageId(imageId);
  }, []);

  const goToAdjacentPage = useCallback(
    (delta: 1 | -1) => {
      if (images.length === 0) return;
      const currentIndex = activeImageId === null ? 0 : images.findIndex((img) => img.id === activeImageId);
      const nextIndex = Math.min(images.length - 1, Math.max(0, (currentIndex < 0 ? 0 : currentIndex) + delta));
      const next = images[nextIndex];
      if (next) setSelectedActiveImageId(next.id);
    },
    [activeImageId, images],
  );

  const toggleSampleId = useCallback(
    (imageId: string) => {
      setSampleSignature(imageSignature);
      setCustomSampleIds((prev) => {
        const kept = prev?.filter((id) => validImageIdSet.has(id)) ?? [];
        const base =
          prev !== null && (sampleSignature === imageSignature || kept.length >= 2) ? kept : selectedSampleIds;
        return base.includes(imageId) ? base.filter((id) => id !== imageId) : [...base, imageId];
      });
    },
    [imageSignature, sampleSignature, selectedSampleIds, validImageIdSet],
  );

  const selectAllSamples = useCallback(() => {
    setSampleSignature(imageSignature);
    setCustomSampleIds(images.slice(0, MAX_ESTIMATE_PAGES).map((item) => item.id));
  }, [imageSignature, images]);

  const setRestoreSettings = useCallback(
    (update: (prev: DewatermarkRestoreSettings) => DewatermarkRestoreSettings) => {
      setRestoreSettingsState(update);
    },
    [],
  );

  const handleEstimate = useCallback(async () => {
    const plan = planEstimateSamples(
      images.map((img) => img.id),
      alignment === 'manual' ? [] : selectedSampleIds,
      boxes.boxesByImage,
    );
    const validationKey = estimateValidationKey(alignment, plan.boxes.length, plan.imageIds.length);
    if (validationKey !== null) {
      setErrorMessage(text(validationKey));
      return;
    }

    abortRef.current?.abort();
    preview.previewAbortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setEstimating(true);
    setErrorMessage(null);
    setStatusMessage(t('dewatermark.status.estimating', { count: plan.imageIds.length }));

    try {
      const previousId = templateIdRef.current;
      const byId = new Map(images.map((img) => [img.id, img]));
      const samples = await runWithConcurrency(plan.imageIds, 2, async (imageId) => {
        controller.signal.throwIfAborted();
        const img = byId.get(imageId);
        if (img === undefined) throw new Error(t('dewatermark.error.estimateFailed'));
        return { blob: await img.file.toBlob(), name: img.file.name };
      });
      if (controller.signal.aborted) return;

      const estimated = await estimateDewatermark(
        samples,
        {
          boxes: plan.boxes,
          alignment,
          searchRadius,
          minMatchScore,
          maxAlpha,
          neutralColor,
        },
        controller.signal,
      );
      if (controller.signal.aborted) {
        void deleteDewatermarkTemplate(estimated.templateId);
        return;
      }

      templateIdRef.current = estimated.templateId;
      if (previousId) void deleteDewatermarkTemplate(previousId);
      preview.clearPreview();
      setEstimate(estimated);
      setEstimateSampleIds(plan.imageIds);
      setSkippedSampleIds(mapSkippedSampleIds(estimated.skippedPages, plan.imageIds));
      setDetectedBoxesByImage(mapDetectedBoxes(estimated, plan.imageIds));
      setStatusMessage(
        t('dewatermark.status.estimated', {
          count: estimated.sampleCount,
          confidence: Math.round(estimated.confidence * 100),
        }),
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : t('dewatermark.error.estimateFailed');
      setErrorMessage(message);
      setStatusMessage(message);
    } finally {
      if (abortRef.current === controller) setEstimating(false);
    }
  }, [
    alignment,
    boxes.boxesByImage,
    images,
    maxAlpha,
    minMatchScore,
    neutralColor,
    preview,
    searchRadius,
    selectedSampleIds,
    setStatusMessage,
    t,
    text,
  ]);

  const registerCleanedPages = useCallback((entries: DewatermarkResultEntry[]) => {
    const cleaned = entries.filter((entry) => entry.status === 'cleaned');
    registerDownloads(
      cleaned.map((entry) => ({ sourceImageId: entry.sourceImageId, fileName: entry.name, blob: entry.blob })),
      'watermark',
      'scope',
    );
    return cleaned;
  }, [registerDownloads]);

  const { clearPageBoxes } = boxes;
  const clearSourceBoxes = useCallback((sourceIds: ReadonlySet<string>) => {
    for (const imageId of sourceIds) clearPageBoxes(imageId);
    setDetectedBoxesByImage((previous) => {
      if (!Object.keys(previous).some((imageId) => sourceIds.has(imageId))) return previous;
      const next = { ...previous };
      for (const imageId of sourceIds) delete next[imageId];
      return next;
    });
  }, [clearPageBoxes]);

  const previousImages = useRef(images);
  useEffect(() => {
    const previous = previousImages.current;
    if (images === previous) return;
    previousImages.current = images;
    const files = new Map(images.map((image) => [image.id, image.file]));
    const changed = new Set(previous.filter((image) => files.get(image.id) !== image.file).map((image) => image.id));
    if (changed.size === 0) return;
    abortRef.current?.abort();
    clearSourceBoxes(changed);
    const stale = resultsRef.current.filter((entry) => changed.has(entry.sourceImageId));
    if (stale.length === 0) return;
    revokeResultUrls(stale);
    const kept = resultsRef.current.filter((entry) => !changed.has(entry.sourceImageId));
    resultsRef.current = kept;
    setResults(kept);
    registerCleanedPages(kept);
  }, [images, clearSourceBoxes, registerCleanedPages]);

  const handleDiscardRepair = useCallback(() => {
    if (processing || estimating || !manualRepair) return;
    const remaining = resultsRef.current.filter((item) => item !== manualRepair);
    revokeResultUrls([manualRepair]);
    resultsRef.current = remaining;
    setResults(remaining);
    registerCleanedPages(remaining);
    setErrorMessage(null);
  }, [estimating, manualRepair, processing, registerCleanedPages]);

  const handleRepairPage = useCallback(async (edit: File | 'cleaner' | 'qwen') => {
    if (alignment !== 'manual' || !activeImage || !activeBoxes.length || processing || estimating) return;
    if (!ensureVerifiedEmailOrNotify()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setProcessing(true);
    setErrorMessage(null);
    try {
      const source = await activeImage.file.toBlob();
      if (controller.signal.aborted) return;
      const page = { blob: source, name: activeImage.file.name };
      let editedPage: Blob;
      if (edit === 'qwen') {
        const seed = nextRepairSeed.current++;
        editedPage = await repairDewatermarkWithQwen(page, activeBoxes, controller.signal, seed);
      } else if (edit === 'cleaner') {
        editedPage = await inpaintDewatermarkBoxes(
          page, activeBoxes, useAioPipelineStore.getState().aioStageSelection.cleanImage, controller.signal,
        );
      } else {
        editedPage = edit;
      }
      if (controller.signal.aborted) return;
      const base = resultsRef.current.find((item) => item.sourceImageId === activeImage.id && item.status === 'cleaned');
      const blob = await composeBoxRepair(base?.blob ?? source, editedPage, activeBoxes);
      if (controller.signal.aborted) return;
      if (!blob) {
        setErrorMessage(t('dewatermark.repair.invalid'));
        return;
      }
      const previous = resultsRef.current;
      const others = previous.filter((item) => item.sourceImageId !== activeImage.id);
      const name = deduplicateOutputName(
        buildDewatermarkOutputName(activeImage.file.name, 'png'),
        new Set(others.map((item) => item.name)),
      );
      const repaired: DewatermarkResultEntry = {
        sourceImageId: activeImage.id,
        name,
        blob,
        previewUrl: URL.createObjectURL(blob),
        status: 'cleaned',
        matches: 0,
        offsetX: 0,
        offsetY: 0,
        matchScore: null,
      };
      const byId = new Map(others.map((item) => [item.sourceImageId, item]));
      byId.set(activeImage.id, repaired);
      const next = images.flatMap((image) => byId.get(image.id) ?? []);
      revokeResultUrls(previous.filter((item) => item.sourceImageId === activeImage.id));
      resultsRef.current = next;
      setResults(next);
      registerCleanedPages(next);
      setCompareMode('split');
      setCompareSplit(50);
      if (typeof edit === 'string') recordProcessedPages(1);
    } catch (err) {
      if (controller.signal.aborted) return;
      setErrorMessage(typeof edit === 'string' && err instanceof Error ? err.message : t('dewatermark.repair.invalid'));
    } finally {
      if (abortRef.current === controller) setProcessing(false);
    }
  }, [activeBoxes, activeImage, alignment, ensureVerifiedEmailOrNotify, estimating, images, processing, recordProcessedPages, registerCleanedPages, setProcessing, t]);

  const handleApplyBatch = useCallback(async () => {
    if (!estimate || images.length === 0 || processing) return;
    if (!ensureVerifiedEmailOrNotify()) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setProcessing(true);
    setProgress(0);
    setErrorMessage(null);

    try {
      const repairs = new Map<string, Blob>();
      for (const entry of resultsRef.current) {
        if (entry.matchScore === null) repairs.set(entry.sourceImageId, entry.blob);
      }
      const outcome = await runDewatermarkBatch(
        images,
        estimate.templateId,
        (page: WatermarkLoadedImage) =>
          composeApplySettings(
            restoreSettings,
            alignment,
            searchRadius,
            minMatchScore,
            boxes.boxesByImage[page.id] ?? [],
          ),
        outputType,
        outputQuality,
        controller.signal,
        (index, total) => {
          setStatusMessage(t('dewatermark.status.applyingPage', { current: index + 1, total }));
          setProgress(Math.round(((index + 1) / total) * 100));
        },
        repairs,
      );
      if (outcome === null) return;
      if (controller.signal.aborted) {
        revokeResultUrls(outcome.entries);
        return;
      }
      revokeResultUrls(resultsRef.current);
      resultsRef.current = outcome.entries;
      setResults(outcome.entries);
      const cleaned = registerCleanedPages(outcome.entries);
      const processed = cleaned.filter((entry) => entry.matchScore !== null).length;
      if (processed > 0) recordProcessedPages(processed);
      if (outcome.failedCount > 0) {
        const message = text('dewatermark.error.pagesFailed', { count: outcome.failedCount });
        setErrorMessage(message);
        setStatusMessage(message);
      } else {
        setStatusMessage(t('dewatermark.status.batchComplete', { count: cleaned.length }));
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? err.message : t('dewatermark.error.batchFailed');
        setErrorMessage(message);
        setStatusMessage(message);
      }
    } finally {
      if (abortRef.current === controller) {
        setProcessing(false);
        setProgress(0);
      }
    }
  }, [
    alignment,
    boxes.boxesByImage,
    ensureVerifiedEmailOrNotify,
    estimate,
    images,
    minMatchScore,
    outputQuality,
    outputType,
    processing,
    recordProcessedPages,
    registerCleanedPages,
    restoreSettings,
    searchRadius,
    setProcessing,
    setProgress,
    setStatusMessage,
    t,
    text,
  ]);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
    preview.previewAbortRef.current?.abort();
    setEstimating(false);
    setProcessing(false);
    setProgress(0);
    setStatusMessage(t('watermark.status.cancelRequested'));
  }, [preview.previewAbortRef, setProcessing, setProgress, setStatusMessage, t]);

  const handleResetTemplate = useCallback(() => {
    abortRef.current?.abort();
    preview.previewAbortRef.current?.abort();
    setEstimating(false);
    setProcessing(false);
    setProgress(0);
    const currentId = templateIdRef.current;
    templateIdRef.current = null;
    if (currentId) void deleteDewatermarkTemplate(currentId);
    setEstimate(null);
    setEstimateSampleIds([]);
    setSkippedSampleIds([]);
    setDetectedBoxesByImage({});
    preview.clearPreview();
    revokeResultUrls(resultsRef.current);
    resultsRef.current = [];
    setResults([]);
    setErrorMessage(null);
  }, [preview, setProcessing, setProgress]);

  const handleDownloadZip = useCallback(async () => {
    if (results.length === 0 || images.length === 0) return;
    try {
      const archive = await buildDewatermarkZip(images, results);
      triggerBlobDownload(archive, 'dewatermarked-chapter.zip');
    } catch (err) {
      const message = err instanceof Error ? err.message : t('dewatermark.error.batchFailed');
      setErrorMessage(message);
      setStatusMessage(message);
    }
  }, [images, results, setStatusMessage, t, triggerBlobDownload]);

  const handleSendToWorkspace = useCallback(() => {
    if (processing || estimating) return;
    const transferredIds = replaceDewatermarkedPages(results);
    if (transferredIds.size === 0) return;
    clearSourceBoxes(transferredIds);
    resultsRef.current = [];
    setResults([]);
    setStatusMessage(t('dewatermark.status.sentToWorkspace', { count: transferredIds.size }));
    onSentToWorkspace?.(transferredIds.size);
  }, [clearSourceBoxes, estimating, onSentToWorkspace, processing, results, setStatusMessage, t]);

  const statusByImageId = useMemo(() => {
    const next: Record<string, DewatermarkPageStatus> = {};
    for (const entry of results) next[entry.sourceImageId] = entry.status;
    return next;
  }, [results]);

  return {
    activeImage,
    activeImageId,
    activeImageUrl,
    setActiveImageId,
    goToAdjacentPage,
    selectedSampleIds,
    selectedSampleIdSet,
    toggleSampleId,
    selectAllSamples,
    boxesByImage: boxes.boxesByImage,
    totalBoxCount: boxes.totalBoxCount,
    boxedPageCount: boxes.boxedPageCount,
    addBox: boxes.addBox,
    removeBox: boxes.removeBox,
    undoLastBox: boxes.undoLastBox,
    clearPageBoxes: boxes.clearPageBoxes,
    clearAllBoxes: boxes.clearAllBoxes,
    alignment,
    setAlignment,
    searchRadius,
    setSearchRadius,
    minMatchScore,
    setMinMatchScore,
    maxAlpha,
    setMaxAlpha,
    neutralColor,
    setNeutralColor,
    restoreSettings,
    setRestoreSettings,
    estimate,
    estimating,
    estimateSampleIds,
    skippedSampleIds,
    detectedBoxesByImage,
    previewBusy: preview.previewBusy,
    previewUrl: manualRepair?.previewUrl ?? preview.previewUrl,
    previewImageId: manualRepair?.sourceImageId ?? preview.previewImageId,
    previewStatus: manualRepair?.status ?? preview.previewStatus,
    compareMode,
    setCompareMode,
    compareSplit,
    setCompareSplit,
    results,
    statusByImageId,
    needsReviewCount: countStatus(results, (status) => status !== 'cleaned'),
    cleanedCount: countStatus(results, (status) => status === 'cleaned'),
    errorMessage: errorMessage ?? preview.error,
    handleEstimate,
    handleRepairPage,
    handleDiscardRepair,
    handleApplyBatch,
    handleCancel,
    handleResetTemplate,
    handleDownloadZip,
    handleSendToWorkspace,
  };
}
