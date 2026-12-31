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
  locateDewatermarkAreas,
  repairDewatermarkWithQwen,
} from './dewatermarkApi';
import { buildDewatermarkZip, composeApplySettings, revokeResultUrls, runDewatermarkBatch } from './dewatermarkBatch';
import { replaceDewatermarkedPages } from './dewatermarkPageInvalidation';
import { composeBoxRepair } from './dewatermarkRepair';
import {
  DEFAULT_RESTORE_SETTINGS,
  SMALL_CHAPTER_SIZE,
  estimateValidationKey,
  mapDetectedBoxes,
  mapSkippedSampleIds,
  planEstimateSamples,
} from './dewatermarkSamples';
import { applyIdRange, idsInPageRange, idsWithBoxes, toggleIdInList } from './dewatermarkSelection';
import type {
  DewatermarkAlignment,
  DewatermarkCompareMode,
  DewatermarkController,
  DewatermarkStripSelection,
  DewatermarkEstimateResult,
  DewatermarkPageEdit,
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
const EMPTY_IDS: readonly string[] = [];

function snapshotEdit({ blob, repairSource, repairedBoxes, protectedBoxes, savedBase }: DewatermarkPageEdit): DewatermarkPageEdit {
  return { blob, repairSource, repairedBoxes, protectedBoxes, savedBase };
}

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
  const [customQwenIds, setCustomQwenIds] = useState<string[]>([]);
  const [stripSelection, setStripSelectionState] = useState<DewatermarkStripSelection>('samples');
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
  const pageIds = useMemo(() => images.map((img) => img.id), [images]);
  const boxes = useDewatermarkBoxes(pageIds);
  const protection = useDewatermarkBoxes(pageIds);
  const { boxesByImage: protectedByImage, clearPageBoxes: clearProtection } = protection;
  const [protecting, setProtecting] = useState(false);
  const toggleProtection = useCallback(() => {
    setProtecting((value) => !value);
    setCompareMode('original');
  }, []);

  useEffect(() => {
    templateIdRef.current = estimate?.templateId ?? null;
  }, [estimate]);

  useEffect(() => {
    resultsRef.current = results;
  }, [results]);

  const validImageIdSet = useMemo(() => new Set(pageIds), [pageIds]);
  const selectedSampleIds = useMemo(() => {
    if (customSampleIds !== null) return customSampleIds.filter((id) => validImageIdSet.has(id));
    return pageIds.length <= SMALL_CHAPTER_SIZE ? pageIds : [];
  }, [customSampleIds, pageIds, validImageIdSet]);

  const selectedSampleIdSet = useMemo(() => new Set(selectedSampleIds), [selectedSampleIds]);
  const qwenIncludedIds = useMemo(
    () => idsWithBoxes(customQwenIds.filter((imageId) => validImageIdSet.has(imageId)), boxes.boxesByImage),
    [boxes.boxesByImage, customQwenIds, validImageIdSet],
  );
  const qwenIncludedIdSet = useMemo(() => new Set(qwenIncludedIds), [qwenIncludedIds]);
  const defaultSampleIds = pageIds.length <= SMALL_CHAPTER_SIZE ? pageIds : EMPTY_IDS;
  const activeStripSelection: DewatermarkStripSelection = alignment === 'manual' ? 'qwen' : stripSelection;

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

  const toggleSampleId = useCallback((imageId: string) => {
    if (!validImageIdSet.has(imageId)) return;
    setCustomSampleIds((current) => toggleIdInList(current ?? [...defaultSampleIds], imageId));
  }, [defaultSampleIds, validImageIdSet]);

  const setSamplesIncluded = useCallback((imageIds: readonly string[], included: boolean) => {
    const allowed = imageIds.filter((imageId) => validImageIdSet.has(imageId));
    if (allowed.length === 0) return;
    setCustomSampleIds((current) => applyIdRange(current ?? [...defaultSampleIds], allowed, included));
  }, [defaultSampleIds, validImageIdSet]);

  const selectSampleRange = useCallback((fromId: string, toId: string, included: boolean) => {
    setSamplesIncluded(idsInPageRange(pageIds, fromId, toId), included);
  }, [pageIds, setSamplesIncluded]);

  const selectAllSamples = useCallback(() => {
    setCustomSampleIds(pageIds);
  }, [pageIds]);
  const clearSamples = useCallback(() => {
    setCustomSampleIds([]);
  }, []);
  const toggleQwenIncluded = useCallback((imageId: string) => {
    if (!validImageIdSet.has(imageId) || !(boxes.boxesByImage[imageId]?.length)) return;
    setCustomQwenIds((current) => toggleIdInList(idsWithBoxes(current, boxes.boxesByImage), imageId));
  }, [boxes.boxesByImage, validImageIdSet]);
  const selectQwenRange = useCallback((fromId: string, toId: string, included: boolean) => {
    const rangeIds = idsInPageRange(pageIds, fromId, toId).filter((imageId) => (
      included ? Boolean(boxes.boxesByImage[imageId]?.length) : validImageIdSet.has(imageId)
    ));
    if (rangeIds.length === 0) return;
    setCustomQwenIds((current) => applyIdRange(idsWithBoxes(current, boxes.boxesByImage), rangeIds, included));
  }, [boxes.boxesByImage, pageIds, validImageIdSet]);
  const includeAllBoxedPages = useCallback(() => {
    setCustomQwenIds(idsWithBoxes(pageIds, boxes.boxesByImage));
  }, [boxes.boxesByImage, pageIds]);
  const clearQwenIncluded = useCallback(() => {
    setCustomQwenIds([]);
  }, []);
  const setStripSelection = useCallback((selection: DewatermarkStripSelection) => {
    setStripSelectionState(selection);
  }, []);
  const { addBox: addWatermarkBox, removeBox: removeWatermarkBox, undoLastBox: undoWatermarkBox } = boxes;
  const addBox = useCallback((imageId: string, box: DewatermarkRoi) => {
    if (!validImageIdSet.has(imageId)) return;
    addWatermarkBox(imageId, box);
    setCustomSampleIds((current) => {
      const base = current ?? [...defaultSampleIds];
      return base.includes(imageId) ? base : [...base, imageId];
    });
    setCustomQwenIds((current) => (current.includes(imageId) ? current : [...current, imageId]));
  }, [addWatermarkBox, defaultSampleIds, validImageIdSet]);
  const removeBox = useCallback((imageId: string, index: number) => {
    const currentBoxes = boxes.boxesByImage[imageId] ?? EMPTY_BOXES;
    removeWatermarkBox(imageId, index);
    if (currentBoxes.length <= 1) {
      setCustomQwenIds((current) => current.filter((id) => id !== imageId));
    }
  }, [boxes.boxesByImage, removeWatermarkBox]);
  const undoLastBox = useCallback((imageId: string) => {
    const currentBoxes = boxes.boxesByImage[imageId] ?? EMPTY_BOXES;
    undoWatermarkBox(imageId);
    if (currentBoxes.length <= 1) {
      setCustomQwenIds((current) => current.filter((id) => id !== imageId));
    }
  }, [boxes.boxesByImage, undoWatermarkBox]);
  const { clearPageBoxes: clearWatermarkBoxes, clearAllBoxes: clearAllWatermarkBoxes } = boxes;
  const { clearPageBoxes: clearPageProtection, clearAllBoxes: clearAllProtection } = protection;
  const clearPageRepairBoxes = useCallback((imageId: string) => {
    clearWatermarkBoxes(imageId);
    clearPageProtection(imageId);
    setCustomQwenIds((current) => current.filter((id) => id !== imageId));
  }, [clearPageProtection, clearWatermarkBoxes]);
  const clearAllRepairBoxes = useCallback(() => {
    clearAllWatermarkBoxes();
    clearAllProtection();
    setCustomQwenIds([]);
  }, [clearAllProtection, clearAllWatermarkBoxes]);

  const setRestoreSettings = useCallback(
    (update: (prev: DewatermarkRestoreSettings) => DewatermarkRestoreSettings) => {
      setRestoreSettingsState(update);
    },
    [],
  );

  const handleEstimate = useCallback(async () => {
    const plan = planEstimateSamples(
      pageIds,
      alignment === 'manual' ? Object.keys(boxes.boxesByImage) : selectedSampleIds,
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
        return { blob: await img.file.toBlob(), name: img.file.name, pixels: img.width * img.height };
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
    pageIds,
    preview,
    searchRadius,
    selectedSampleIds,
    setStatusMessage,
    t,
    text,
  ]);

  const registerCleanedPages = useCallback((entries: DewatermarkResultEntry[]) => {
    const cleaned = entries.filter((entry) => entry.status === 'cleaned' && !entry.previousResult);
    registerDownloads(
      cleaned.map((entry) => ({ sourceImageId: entry.sourceImageId, fileName: entry.name, blob: entry.blob })),
      'watermark',
      'scope',
    );
    return cleaned;
  }, [registerDownloads]);

  const { clearPageBoxes } = boxes;
  const clearSourceBoxes = useCallback((sourceIds: ReadonlySet<string>) => {
    for (const imageId of sourceIds) {
      clearPageBoxes(imageId);
      clearProtection(imageId);
    }
    setDetectedBoxesByImage((previous) => {
      if (!Object.keys(previous).some((imageId) => sourceIds.has(imageId))) return previous;
      const next = { ...previous };
      for (const imageId of sourceIds) delete next[imageId];
      return next;
    });
  }, [clearPageBoxes, clearProtection]);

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
    setCustomQwenIds((current) => current.filter((imageId) => !changed.has(imageId)));
    const stale = resultsRef.current.filter((entry) => changed.has(entry.sourceImageId));
    if (stale.length === 0) return;
    revokeResultUrls(stale);
    const kept = resultsRef.current.filter((entry) => !changed.has(entry.sourceImageId));
    resultsRef.current = kept;
    setResults(kept);
    registerCleanedPages(kept);
  }, [images, clearSourceBoxes, registerCleanedPages]);

  const reviewPending = results.some((entry) => entry.previousResult);
  const updateRepair = useCallback((imageId: string, action: 'confirm' | 'discard' | 'failed') => {
    const selected = resultsRef.current.find((entry) => entry.sourceImageId === imageId && entry.status === 'cleaned');
    if (!selected) return;
    const next = action === 'discard'
      ? resultsRef.current.filter((entry) => entry !== selected)
      : resultsRef.current.map((entry) => entry === selected ? { ...entry, previousResult: action === 'failed' } : entry);
    if (action === 'discard') revokeResultUrls([selected]);
    resultsRef.current = next;
    setResults(next);
    registerCleanedPages(next);
    if (action !== 'failed') setErrorMessage(null);
  }, [registerCleanedPages]);

  const resolvePrevious = useCallback((imageId: string, keep: boolean) => {
    if (processing || estimating) return;
    updateRepair(imageId, keep ? 'confirm' : 'discard');
  }, [estimating, processing, updateRepair]);

  const handleDiscardRepair = useCallback(() => {
    if (!manualRepair || processing || estimating) return;
    resolvePrevious(manualRepair.sourceImageId, false);
    setCompareMode('original');
  }, [estimating, manualRepair, processing, resolvePrevious]);

  const { boxesByImage, addMatches } = boxes;
  const handleLocateAreas = useCallback(async () => {
    if (!estimate || processing || estimating || alignment === 'manual') return;
    if (!ensureVerifiedEmailOrNotify()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setEstimating(true);
    setProgress(0);
    setErrorMessage(null);
    try {
      const matches = new Map<string, DewatermarkRoi[]>();
      const settings = composeApplySettings(DEFAULT_RESTORE_SETTINGS, alignment, searchRadius, minMatchScore, []);
      await runWithConcurrency(images, 1, async (image, index) => {
        controller.signal.throwIfAborted();
        setStatusMessage(t('dewatermark.repair.searching', { current: index + 1, total: images.length }));
        const blob = await image.file.toBlob();
        controller.signal.throwIfAborted();
        const found = await locateDewatermarkAreas({ blob, name: image.file.name }, estimate.templateId, settings, controller.signal);
        controller.signal.throwIfAborted();
        if (found.length) matches.set(image.id, found);
        setProgress(Math.round(((index + 1) / images.length) * 100));
      });
      if (controller.signal.aborted) return;
      addMatches(matches);
      setStatusMessage(t('dewatermark.repair.found', { count: matches.size }));
    } catch (error) {
      if (!controller.signal.aborted) setErrorMessage(error instanceof Error ? error.message : t('dewatermark.error.estimateFailed'));
    } finally {
      if (abortRef.current === controller) {
        setEstimating(false);
        setProgress(0);
      }
    }
  }, [addMatches, alignment, ensureVerifiedEmailOrNotify, estimate, estimating, images, minMatchScore, processing, searchRadius, setProgress, setStatusMessage, t]);

  const qwenTargets = useMemo(() => {
    const completed = new Map(results.filter((item) => item.repairSource === 'qwen')
      .map((item) => [item.sourceImageId, item]));
    return images.filter(({ id }) => {
      if (!qwenIncludedIdSet.has(id)) return false;
      const prior = completed.get(id);
      return Boolean(boxesByImage[id]?.length) && (boxesByImage[id] !== prior?.repairedBoxes || protectedByImage[id] !== prior?.protectedBoxes);
    });
  }, [boxesByImage, images, protectedByImage, qwenIncludedIdSet, results]);

  const qwenSuggestedPages = useMemo(
    () => images.filter(({ id }) => Boolean(boxesByImage[id]?.length) && !qwenIncludedIdSet.has(id)).length,
    [boxesByImage, images, qwenIncludedIdSet],
  );

  const storeRepair = useCallback((image: WatermarkLoadedImage, edit: DewatermarkPageEdit, undo?: DewatermarkPageEdit) => {
    const previous = resultsRef.current;
    const others = previous.filter((item) => item.sourceImageId !== image.id);
    const name = deduplicateOutputName(
      buildDewatermarkOutputName(image.file.name, 'png'),
      new Set(others.map((item) => item.name)),
    );
    const repaired: DewatermarkResultEntry = {
      sourceImageId: image.id,
      ...edit,
      undo,
      name,
      previewUrl: URL.createObjectURL(edit.blob),
      status: 'cleaned',
      matches: 0,
      offsetX: 0,
      offsetY: 0,
      matchScore: null,
    };
    const byId = new Map(others.map((item) => [item.sourceImageId, item]));
    byId.set(image.id, repaired);
    const next = images.flatMap((item) => byId.get(item.id) ?? []);
    revokeResultUrls(previous.filter((item) => item.sourceImageId === image.id));
    resultsRef.current = next;
    setResults(next);
    registerCleanedPages(next);
    setCompareMode('split');
    setCompareSplit(50);
    setErrorMessage(null);
  }, [images, registerCleanedPages]);

  const handleSaveResult = useCallback(() => {
    if (!activeImage || processing || estimating || manualRepair?.previousResult) return;
    const blob = manualRepair?.blob ?? (preview.previewStatus === 'cleaned' ? preview.previewBlob : null);
    if (!blob || manualRepair?.savedBase === blob) return;
    const edit = manualRepair ? snapshotEdit(manualRepair) : { blob };
    storeRepair(activeImage, { ...edit, savedBase: blob }, manualRepair?.undo);
    setStatusMessage(t('dewatermark.repair.saved'));
  }, [activeImage, estimating, manualRepair, preview.previewBlob, preview.previewStatus, processing, setStatusMessage, storeRepair, t]);

  const handleUndoRepair = useCallback(() => {
    if (!activeImage || processing || estimating || !manualRepair?.undo || manualRepair.previousResult) return;
    storeRepair(activeImage, manualRepair.undo);
    setStatusMessage(t('dewatermark.repair.undone'));
  }, [activeImage, estimating, manualRepair, processing, setStatusMessage, storeRepair, t]);

  const handleRepairPage = useCallback(async (edit: File | 'cleaner' | 'qwen', batch = false) => {
    if (processing || estimating || reviewPending || (edit !== 'qwen' && alignment !== 'manual')) return;
    if (batch && edit !== 'qwen') return;
    const targets = batch ? qwenTargets : activeImage && activeBoxes.length ? [activeImage] : [];
    if (!targets.length || !ensureVerifiedEmailOrNotify()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;
    setProcessing(true);
    setProgress(0);
    setErrorMessage(null);
    setProtecting(false);
    let currentId: string | null = null;
    try {
      await runWithConcurrency(targets, 1, async (image, index) => {
        signal.throwIfAborted();
        currentId = image.id;
        const selected = boxesByImage[image.id] ?? [];
        if (batch) setSelectedActiveImageId(image.id);
        if (edit === 'qwen') setStatusMessage(t('dewatermark.repair.progress', { current: index + 1, total: targets.length }));
        const base = resultsRef.current.find((item) => item.sourceImageId === image.id && item.status === 'cleaned');
        if (base?.previousResult) throw new Error(t('dewatermark.repair.previous'));
        const original = base ? null : await image.file.toBlob();
        const source = edit === 'qwen'
          ? (base?.blob ?? original)
          : (base?.savedBase ?? original ?? await image.file.toBlob());
        if (!source) throw new Error(t('dewatermark.repair.invalid'));
        signal.throwIfAborted();
        const page = { blob: source, name: image.file.name };
        let repaired = base?.blob ?? source;
        const groups = edit === 'qwen' ? selected.map((box) => [box]) : [selected];
        await runWithConcurrency(groups, 1, async (group) => {
          signal.throwIfAborted();
          const editedPage = edit === 'qwen'
            ? await repairDewatermarkWithQwen(page, group, signal, nextRepairSeed.current++)
            : edit === 'cleaner'
              ? await inpaintDewatermarkBoxes(page, group, useAioPipelineStore.getState().aioStageSelection.cleanImage, signal)
              : edit;
          signal.throwIfAborted();
          const exclusions = edit === 'qwen' ? protectedByImage[image.id] : undefined;
          const blob = exclusions?.length
            ? await composeBoxRepair(repaired, editedPage, group, { source, boxes: exclusions })
            : await composeBoxRepair(repaired, editedPage, group);
          if (!blob) throw new Error(t('dewatermark.repair.invalid'));
          repaired = blob;
        });
        signal.throwIfAborted();
        storeRepair(image, {
          blob: repaired,
          savedBase: base?.savedBase,
          repairSource: typeof edit === 'string' ? edit : 'import',
          repairedBoxes: boxesByImage[image.id],
          protectedBoxes: protectedByImage[image.id],
        }, base?.matchScore === null ? snapshotEdit(base) : undefined);
        if (typeof edit === 'string') recordProcessedPages(1);
        setProgress(Math.round(((index + 1) / targets.length) * 100));
      });
      if (!signal.aborted) setStatusMessage(t('dewatermark.status.batchComplete', { count: targets.length }));
    } catch (err) {
      if (signal.aborted) return;
      if (currentId) updateRepair(currentId, 'failed');
      const message = typeof edit === 'string' && err instanceof Error ? err.message : t('dewatermark.repair.invalid');
      setErrorMessage(message);
      setStatusMessage(message);
    } finally {
      if (abortRef.current === controller) {
        setProcessing(false);
        setProgress(0);
      }
    }
  }, [activeBoxes, activeImage, alignment, boxesByImage, ensureVerifiedEmailOrNotify, estimating, processing, protectedByImage, qwenTargets, recordProcessedPages, reviewPending, setProcessing, setProgress, setStatusMessage, storeRepair, t, updateRepair]);

  const handleApplyBatch = useCallback(async () => {
    if (!estimate || images.length === 0 || processing || reviewPending) return;
    if (!ensureVerifiedEmailOrNotify()) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setProcessing(true);
    setProgress(0);
    setErrorMessage(null);

    try {
      const repairs = new Map<string, DewatermarkResultEntry>();
      for (const entry of resultsRef.current) {
        if (entry.matchScore === null) repairs.set(entry.sourceImageId, entry);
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
    reviewPending,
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
    const kept = resultsRef.current.filter((entry) => entry.matchScore === null);
    revokeResultUrls(resultsRef.current.filter((entry) => entry.matchScore !== null));
    resultsRef.current = kept;
    setResults(kept);
    registerCleanedPages(kept);
    setErrorMessage(null);
  }, [preview, registerCleanedPages, setProcessing, setProgress]);

  const handleDownloadZip = useCallback(async () => {
    if (results.length === 0 || images.length === 0 || processing || reviewPending) return;
    try {
      const archive = await buildDewatermarkZip(images, results);
      triggerBlobDownload(archive, 'dewatermarked-chapter.zip');
    } catch (err) {
      const message = err instanceof Error ? err.message : t('dewatermark.error.batchFailed');
      setErrorMessage(message);
      setStatusMessage(message);
    }
  }, [images, processing, results, reviewPending, setStatusMessage, t, triggerBlobDownload]);

  const handleSendToWorkspace = useCallback(() => {
    if (processing || estimating || reviewPending) return;
    const transferredIds = replaceDewatermarkedPages(results);
    if (transferredIds.size === 0) return;
    clearSourceBoxes(transferredIds);
    resultsRef.current = [];
    setResults([]);
    setStatusMessage(t('dewatermark.status.sentToWorkspace', { count: transferredIds.size }));
    onSentToWorkspace?.(transferredIds.size);
  }, [clearSourceBoxes, estimating, onSentToWorkspace, processing, results, reviewPending, setStatusMessage, t]);

  const statusByImageId = useMemo(() => {
    const next: Record<string, DewatermarkPageStatus> = {};
    for (const entry of results) {
      if (!entry.previousResult) next[entry.sourceImageId] = entry.status;
    }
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
    selectSampleRange,
    selectAllSamples,
    clearSamples,
    qwenIncludedIds,
    qwenIncludedIdSet,
    toggleQwenIncluded,
    selectQwenRange,
    includeAllBoxedPages,
    clearQwenIncluded,
    qwenSuggestedPages,
    stripSelection: activeStripSelection,
    setStripSelection,
    boxesByImage: boxes.boxesByImage,
    protection,
    protecting,
    toggleProtection,
    totalBoxCount: boxes.totalBoxCount,
    boxedPageCount: boxes.boxedPageCount,
    addBox,
    removeBox,
    undoLastBox,
    clearPageBoxes: clearPageRepairBoxes,
    clearAllBoxes: clearAllRepairBoxes,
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
    cleanedCount: results.filter((entry) => entry.status === 'cleaned' && !entry.previousResult).length,
    reviewPending,
    resolvePrevious,
    errorMessage: errorMessage ?? preview.error,
    handleEstimate,
    handleRepairPage,
    handleLocateAreas,
    qwenPendingPages: qwenTargets.length,
    handleSaveResult,
    handleUndoRepair,
    handleDiscardRepair,
    handleApplyBatch,
    handleCancel,
    handleResetTemplate,
    handleDownloadZip,
    handleSendToWorkspace,
  };
}
