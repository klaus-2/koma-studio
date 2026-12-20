import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { zipSync } from 'fflate';

import { useI18n } from '../../../i18n';
import { useImageCollectionStore } from '../../../pages/dashboard/stores/image-collection-store';
import { useStatusStore } from '../../../pages/dashboard/stores/status-store';
import { useUiShellStore } from '../../../pages/dashboard/stores/ui-shell-store';
import { revokeLoadedImageUrls } from '../../../utils/imagePerformance';
import { createDirectPageFile } from '../../../utils/page-source';
import {
  applyDewatermark,
  buildDewatermarkOutputName,
  deduplicateOutputName,
  deleteDewatermarkTemplate,
  estimateDewatermark,
} from './dewatermarkApi';
import type {
  DewatermarkAlignment,
  DewatermarkApplySettings,
  DewatermarkCompareMode,
  DewatermarkEstimateResult,
  DewatermarkResultEntry,
  DewatermarkRoi,
  DewatermarkWorkspaceProps,
} from './dewatermarkTypes';

const MAX_AUTO_SAMPLE_PAGES = 20;

const pickDefaultSampleIds = (imageIds: readonly string[]): string[] => {
  if (imageIds.length <= MAX_AUTO_SAMPLE_PAGES) {
    return [...imageIds];
  }
  const picked: string[] = [];
  const step = (imageIds.length - 1) / (MAX_AUTO_SAMPLE_PAGES - 1);
  for (let idx = 0; idx < MAX_AUTO_SAMPLE_PAGES; idx += 1) {
    const id = imageIds[Math.round(idx * step)];
    if (id !== undefined && !picked.includes(id)) {
      picked.push(id);
    }
  }
  return picked;
};

const revokeEntryUrls = (entries: readonly DewatermarkResultEntry[]): void => {
  for (const entry of entries) {
    if (entry.previewUrl) {
      URL.revokeObjectURL(entry.previewUrl);
    }
  }
};

const DEFAULT_APPLY_SETTINGS: DewatermarkApplySettings = {
  strength: 1.0,
  alphaThreshold: 0.03,
  dehalo: 0.25,
  autoAlign: false,
  searchRadius: 64,
  offsetX: 0,
  offsetY: 0,
};

export function useDewatermarkController(props: DewatermarkWorkspaceProps) {
  const {
    images,
    outputType,
    outputQuality,
    processing,
    ensureVerifiedEmailOrNotify,
    registerDownloads,
    recordProcessedPages,
    triggerBlobDownload,
  } = props;

  const { t } = useI18n();
  const setProcessing = useUiShellStore((s) => s.setProcessing);
  const setProgress = useUiShellStore((s) => s.setProgress);
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);

  const [activeImageId, setActiveImageId] = useState<string | null>(images[0]?.id ?? null);
  const [selectedSampleIds, setSelectedSampleIds] = useState<string[]>(() =>
    pickDefaultSampleIds(images.map((item) => item.id)),
  );
  const [roi, setRoi] = useState<DewatermarkRoi | null>(null);
  const [alignment, setAlignment] = useState<DewatermarkAlignment>('fixed');
  const [searchRadius, setSearchRadius] = useState<number>(64);
  const [maxAlpha, setMaxAlpha] = useState<number>(0.78);
  const [neutralColor, setNeutralColor] = useState<boolean>(true);
  const [applySettings, setApplySettings] = useState<DewatermarkApplySettings>(DEFAULT_APPLY_SETTINGS);
  const [estimate, setEstimate] = useState<DewatermarkEstimateResult | null>(null);
  const [estimating, setEstimating] = useState<boolean>(false);
  const [previewBusy, setPreviewBusy] = useState<boolean>(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const [activeImageUrl, setActiveImageUrl] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<DewatermarkCompareMode>('split');
  const [compareSplit, setCompareSplit] = useState<number>(50);
  const [results, setResults] = useState<DewatermarkResultEntry[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const previewImageIdRef = useRef<string | null>(null);
  const resultsRef = useRef<DewatermarkResultEntry[]>([]);
  const templateIdRef = useRef<string | null>(null);

  useEffect(() => {
    templateIdRef.current = estimate?.templateId ?? null;
  }, [estimate]);

  useEffect(() => {
    resultsRef.current = results;
  }, [results]);

  useEffect(() => {
    const validIds = new Set(images.map((img) => img.id));
    setSelectedSampleIds((prev) => {
      const kept = prev.filter((id) => validIds.has(id));
      if (kept.length >= 2) return kept;
      return pickDefaultSampleIds(images.map((img) => img.id));
    });
    setActiveImageId((prev) => (prev !== null && validIds.has(prev) ? prev : (images[0]?.id ?? null)));
  }, [images]);

  const activeImage = useMemo(
    () => images.find((img) => img.id === activeImageId) ?? images[0] ?? null,
    [activeImageId, images],
  );

  const updatePreviewUrl = useCallback((nextUrl: string | null, nextImageId: string | null) => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
    }
    previewUrlRef.current = nextUrl;
    previewImageIdRef.current = nextImageId;
    setPreviewUrl(nextUrl);
    setPreviewImageId(nextImageId);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let ownedUrl: string | null = null;
    if (!activeImage) {
      setActiveImageUrl(null);
      return;
    }
    if (activeImage.url) {
      setActiveImageUrl(activeImage.url);
      return;
    }
    void activeImage.file
      .toBlob()
      .then((blob) => {
        if (cancelled) return;
        ownedUrl = URL.createObjectURL(blob);
        setActiveImageUrl(ownedUrl);
      })
      .catch(() => {
        if (!cancelled) {
          setActiveImageUrl(null);
        }
      });
    return () => {
      cancelled = true;
      if (ownedUrl) {
        URL.revokeObjectURL(ownedUrl);
      }
    };
  }, [activeImage]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      previewAbortRef.current?.abort();
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
      revokeEntryUrls(resultsRef.current);
      if (templateIdRef.current) {
        void deleteDewatermarkTemplate(templateIdRef.current);
      }
    };
  }, []);

  const runPreview = useCallback(
    async (
      targetImage: typeof activeImage,
      templateId: string,
      settings: DewatermarkApplySettings,
    ) => {
      if (!targetImage) return;
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      setPreviewBusy(true);
      try {
        const blob = await targetImage.file.toBlob();
        if (controller.signal.aborted) return;
        const applied = await applyDewatermark(
          { blob, name: targetImage.file.name },
          templateId,
          settings,
          'png',
          95,
          controller.signal,
        );
        if (controller.signal.aborted || templateIdRef.current !== templateId) return;
        updatePreviewUrl(URL.createObjectURL(applied.blob), targetImage.id);
        setErrorMessage(null);
      } catch (err) {
        if (controller.signal.aborted || templateIdRef.current !== templateId) return;
        setErrorMessage(err instanceof Error ? err.message : t('dewatermark.error.previewFailed'));
      } finally {
        if (previewAbortRef.current === controller) {
          setPreviewBusy(false);
        }
      }
    },
    [t, updatePreviewUrl],
  );

  useEffect(() => {
    if (!estimate || !activeImage) {
      updatePreviewUrl(null, null);
      return;
    }
    if (previewImageIdRef.current !== activeImage.id) {
      updatePreviewUrl(null, null);
    }
    const timer = window.setTimeout(() => {
      void runPreview(activeImage, estimate.templateId, applySettings);
    }, 220);
    return () => {
      window.clearTimeout(timer);
      previewAbortRef.current?.abort();
    };
  }, [activeImage, applySettings, estimate, runPreview, updatePreviewUrl]);

  const toggleSampleId = useCallback((imageId: string) => {
    setSelectedSampleIds((prev) =>
      prev.includes(imageId) ? prev.filter((id) => id !== imageId) : [...prev, imageId],
    );
  }, []);

  const selectAllSamples = useCallback(() => {
    setSelectedSampleIds(pickDefaultSampleIds(images.map((item) => item.id)));
  }, [images]);

  const handleEstimate = useCallback(async () => {
    const selectedImages = images.filter((img) => selectedSampleIds.includes(img.id));
    if (selectedImages.length < 2) {
      setErrorMessage(t('dewatermark.error.minSamples'));
      return;
    }

    abortRef.current?.abort();
    previewAbortRef.current?.abort();
    setPreviewBusy(false);
    const controller = new AbortController();
    abortRef.current = controller;
    setEstimating(true);
    setErrorMessage(null);
    setStatusMessage(t('dewatermark.status.estimating', { count: selectedImages.length }));

    try {
      const previousId = templateIdRef.current;
      const samples = await Promise.all(
        selectedImages.map(async (img) => ({
          blob: await img.file.toBlob(),
          name: img.file.name,
        })),
      );
      if (controller.signal.aborted) return;

      const estimated = await estimateDewatermark(
        samples,
        {
          roi,
          alignment,
          searchRadius,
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
      if (previousId) {
        void deleteDewatermarkTemplate(previousId);
      }
      updatePreviewUrl(null, null);
      setEstimate(estimated);
      setRoi(estimated.bbox);
      setApplySettings((prev) => ({
        ...prev,
        autoAlign: alignment === 'auto_shift',
        searchRadius,
      }));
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
      if (abortRef.current === controller) {
        setEstimating(false);
      }
    }
  }, [
    alignment,
    images,
    maxAlpha,
    neutralColor,
    roi,
    searchRadius,
    selectedSampleIds,
    setStatusMessage,
    t,
    updatePreviewUrl,
  ]);

  const handleApplyBatch = useCallback(async () => {
    if (!estimate || images.length === 0 || processing) return;
    if (!ensureVerifiedEmailOrNotify()) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setProcessing(true);
    setProgress(0);
    setErrorMessage(null);

    const nextEntries: DewatermarkResultEntry[] = [];
    const usedNames = new Set<string>();
    try {
      for (let idx = 0; idx < images.length; idx += 1) {
        if (controller.signal.aborted) break;
        const page = images[idx];
        if (!page) continue;
        setStatusMessage(
          t('dewatermark.status.applyingPage', { current: idx + 1, total: images.length }),
        );
        const blob = await page.file.toBlob();
        if (controller.signal.aborted) break;
        const applied = await applyDewatermark(
          { blob, name: page.file.name },
          estimate.templateId,
          applySettings,
          outputType,
          outputQuality,
          controller.signal,
        );
        if (controller.signal.aborted) break;

        const outputName = deduplicateOutputName(
          buildDewatermarkOutputName(page.file.name, outputType),
          usedNames,
        );
        nextEntries.push({
          sourceImageId: page.id,
          name: outputName,
          blob: applied.blob,
          previewUrl: URL.createObjectURL(applied.blob),
          offsetX: applied.offsetX,
          offsetY: applied.offsetY,
          matchScore: applied.matchScore,
        });
        setProgress(Math.round(((idx + 1) / images.length) * 100));
      }

      if (controller.signal.aborted) {
        revokeEntryUrls(nextEntries);
        return;
      }

      if (nextEntries.length > 0) {
        setResults((prev) => {
          revokeEntryUrls(prev);
          return nextEntries;
        });
        registerDownloads(
          nextEntries.map((entry) => ({
            sourceImageId: entry.sourceImageId,
            fileName: entry.name,
            blob: entry.blob,
          })),
          'watermark',
        );
        recordProcessedPages(nextEntries.length);
        setStatusMessage(
          t('dewatermark.status.batchComplete', { count: nextEntries.length }),
        );
      }
    } catch (err) {
      revokeEntryUrls(nextEntries);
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
    applySettings,
    ensureVerifiedEmailOrNotify,
    estimate,
    images,
    outputQuality,
    outputType,
    processing,
    recordProcessedPages,
    registerDownloads,
    setProcessing,
    setProgress,
    setStatusMessage,
    t,
  ]);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
    previewAbortRef.current?.abort();
    setEstimating(false);
    setPreviewBusy(false);
    setProcessing(false);
    setProgress(0);
    setStatusMessage(t('watermark.status.cancelRequested'));
  }, [setProcessing, setProgress, setStatusMessage, t]);

  const handleResetTemplate = useCallback(() => {
    previewAbortRef.current?.abort();
    setPreviewBusy(false);
    const currentId = templateIdRef.current;
    templateIdRef.current = null;
    if (currentId) {
      void deleteDewatermarkTemplate(currentId);
    }
    setEstimate(null);
    setRoi(null);
    updatePreviewUrl(null, null);
    setErrorMessage(null);
  }, [updatePreviewUrl]);

  const handleDownloadZip = useCallback(async () => {
    if (results.length === 0) return;
    try {
      const files: Record<string, Uint8Array> = {};
      const usedNames = new Set<string>();
      for (const entry of results) {
        const uniqueName = deduplicateOutputName(entry.name, usedNames);
        files[uniqueName] = new Uint8Array(await entry.blob.arrayBuffer());
      }
      const zipped = zipSync(files, { level: 0 });
      const bytes = new Uint8Array(zipped.byteLength);
      bytes.set(zipped);
      triggerBlobDownload(new Blob([bytes], { type: 'application/zip' }), 'dewatermarked-chapter.zip');
    } catch (err) {
      const message = err instanceof Error ? err.message : t('dewatermark.error.batchFailed');
      setErrorMessage(message);
      setStatusMessage(message);
    }
  }, [results, setStatusMessage, t, triggerBlobDownload]);

  const handleSendToWorkspace = useCallback(() => {
    if (results.length === 0) return;
    const resultMap = new Map(results.map((entry) => [entry.sourceImageId, entry]));
    const currentImages = useImageCollectionStore.getState().images;
    let replacedCount = 0;
    const updatedImages = currentImages.map((img) => {
      const cleaned = resultMap.get(img.id);
      if (!cleaned) return img;
      replacedCount += 1;
      const cleanedFile = new File([cleaned.blob], cleaned.name, {
        type: cleaned.blob.type || 'image/png',
        lastModified: Date.now(),
      });
      const nextUrl = URL.createObjectURL(cleaned.blob);
      return {
        ...img,
        file: createDirectPageFile(cleanedFile),
        url: nextUrl,
        thumbnailUrl: nextUrl,
      };
    });
    if (replacedCount === 0) return;
    useImageCollectionStore.getState().setImages(updatedImages);
    revokeLoadedImageUrls(currentImages, updatedImages);
    handleResetTemplate();
    setStatusMessage(t('dewatermark.status.sentToWorkspace', { count: replacedCount }));
  }, [handleResetTemplate, results, setStatusMessage, t]);

  return {
    activeImage,
    activeImageId,
    activeImageUrl,
    setActiveImageId,
    selectedSampleIds,
    toggleSampleId,
    selectAllSamples,
    roi,
    setRoi,
    alignment,
    setAlignment,
    searchRadius,
    setSearchRadius,
    maxAlpha,
    setMaxAlpha,
    neutralColor,
    setNeutralColor,
    applySettings,
    setApplySettings,
    estimate,
    estimating,
    previewBusy,
    previewUrl,
    previewImageId,
    compareMode,
    setCompareMode,
    compareSplit,
    setCompareSplit,
    results,
    errorMessage,
    handleEstimate,
    handleApplyBatch,
    handleCancel,
    handleResetTemplate,
    handleDownloadZip,
    handleSendToWorkspace,
  };
}

export type DewatermarkController = ReturnType<typeof useDewatermarkController>;
