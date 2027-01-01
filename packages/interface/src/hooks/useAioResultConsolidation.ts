import { useCallback } from 'react';

import { useI18n } from '../i18n';
import { AIO_STAGE_LABEL_KEYS } from '../constants/dashboard.constants';
import {
  buildAioSelectionMapFromDetections,
  buildDefaultRegionRenderText,
  cloneAioDetectionsMap,
  cloneAioDownloadEntries,
  cloneAioRegions,
  cloneRenderStyle,
} from '../utils/dashboard.utils';
import type {
  AioBatchImageResult,
  AioDownloadEntry,
  AioPipelineSnapshot,
  AioPipelineSnapshotKey,
  AioTextRegion,
} from '../types/dashboard.types';
import { useRegionEditorStore } from '../pages/dashboard/stores/region-editor-store';
import { carryOverLockedRegions } from '../utils/region-lock-carryover';

interface UseAioResultConsolidationArgs {
  aioSteps: {
    recognizeText: boolean;
    getTranslations: boolean;
    segmentText: boolean;
    cleanImage: boolean;
    render: boolean;
  };
  buildAioImageSnapshotIndexMap: (index: number) => Record<string, number>;
  setAioAutoProcessedImageById: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setAioDetectionsByImage: (value: Record<string, AioTextRegion[]>) => void;
  setAioSelectedRegionByImage: (value: Record<string, string | null>) => void;
  setAioPipelineSnapshots: (value: AioPipelineSnapshot[]) => void;
  setAioPipelineSnapshotIndex: (value: number) => void;
  setAioImageSnapshotIndexById: (value: Record<string, number>) => void;
  setAioAutoHistoryAvailable: (value: boolean) => void;
  setAioDownloadItems: (entries: AioDownloadEntry[]) => void;
}

export function useAioResultConsolidation({
  aioSteps,
  buildAioImageSnapshotIndexMap,
  setAioAutoProcessedImageById,
  setAioDetectionsByImage,
  setAioSelectedRegionByImage,
  setAioPipelineSnapshots,
  setAioPipelineSnapshotIndex,
  setAioImageSnapshotIndexById,
  setAioAutoHistoryAvailable,
  setAioDownloadItems,
}: UseAioResultConsolidationArgs) {
  const { t } = useI18n();

  return useCallback(
    (
      imageResults: AioBatchImageResult[],
      options?: {
        skipImageIds?: ReadonlySet<string>;
        writeSnapshots?: boolean;
      },
    ) => {
    const skipImageIds = options?.skipImageIds ?? null;
    const writeSnapshots = options?.writeSnapshots ?? true;
    let totalDetections = 0;
    const detectStageDetections: Record<string, AioTextRegion[]> = {};
    const ocrStageDetections: Record<string, AioTextRegion[]> = {};
    const translationStageDetections: Record<string, AioTextRegion[]> = {};
    const segmentStageDetections: Record<string, AioTextRegion[]> = {};
    const cleanStageDetections: Record<string, AioTextRegion[]> = {};
    const renderStageDetections: Record<string, AioTextRegion[]> = {};
    let totalRecognized = 0;
    let totalTranslated = 0;
    let totalSegmented = 0;
    let totalCleaned = 0;
    let totalRendered = 0;
    const cleanedOutputs: AioDownloadEntry[] = [];

    type StageBucketKey = 'detect' | 'ocr' | 'translate' | 'segment' | 'clean' | 'render';
    const finalStageKey: StageBucketKey = aioSteps.render
      ? 'render'
      : aioSteps.cleanImage
        ? 'clean'
        : aioSteps.segmentText
          ? 'segment'
          : aioSteps.getTranslations
            ? 'translate'
            : aioSteps.recognizeText
              ? 'ocr'
              : 'detect';

    imageResults.forEach((result) => {
      const skipped = skipImageIds?.has(result.imageId) ?? false;
      // Batch detect carries locked regions over from the previous snapshot
      // (fresh backend ids differ each run, so matching is spatial).
      const previousRegions =
        useRegionEditorStore.getState().aioDetectionsByImage[result.imageId] ?? [];
      const needStage = (key: StageBucketKey): boolean =>
        writeSnapshots || finalStageKey === key;
      if (needStage('detect')) {
        detectStageDetections[result.imageId] = skipped
          ? previousRegions
          : carryOverLockedRegions(previousRegions, result.detectDetections);
      }
      if (needStage('ocr')) {
        ocrStageDetections[result.imageId] = skipped ? previousRegions : result.ocrDetections;
      }
      if (needStage('translate')) {
        translationStageDetections[result.imageId] = skipped ? previousRegions : result.translationDetections;
      }
      if (needStage('segment')) {
        segmentStageDetections[result.imageId] = skipped ? previousRegions : result.segmentDetections;
      }
      if (needStage('clean')) {
        cleanStageDetections[result.imageId] = skipped ? previousRegions : result.cleanDetections;
      }
      if (needStage('render')) {
        renderStageDetections[result.imageId] = skipped ? previousRegions : result.renderDetections;
      }

      if (aioSteps.recognizeText) {
        totalRecognized += result.ocrDetections.filter((region) => (region.recognizedText ?? '').trim().length > 0).length;
      }
      if (aioSteps.getTranslations) {
        totalTranslated += result.translationDetections.filter((region) => (region.translatedText ?? '').trim().length > 0).length;
      }
      if (aioSteps.segmentText) {
        totalSegmented += result.segmentDetections.filter((region) => {
          const totalBoxes = (region.mergedSegmentBoxes?.length ?? 0) + (region.segmentBoxes?.length ?? 0);
          return totalBoxes > 0;
        }).length;
      }
      if (result.cleanedDownload) {
        cleanedOutputs.push(result.cleanedDownload);
        totalCleaned += 1;
      }
      if (aioSteps.render) {
        totalRendered += result.renderDetections.filter((region) => buildDefaultRegionRenderText(region).trim().length > 0).length;
      }
    });

    const autoProcessedByImage: Record<string, boolean> = {};
    imageResults.forEach((result) => {
      if (result.countAsProcessed ?? true) {
        autoProcessedByImage[result.imageId] = true;
      }
    });
    if (Object.keys(autoProcessedByImage).length > 0) {
      setAioAutoProcessedImageById((prev) => ({ ...prev, ...autoProcessedByImage }));
    }

    const cleanedDownloads = cloneAioDownloadEntries(cleanedOutputs);
    const processedPagesCount = imageResults.filter(
      (result) => result.countAsProcessed ?? true,
    ).length;
    const executionNotices = Array.from(
      new Set(
        imageResults.flatMap((result) => result.executionNotices ?? []),
      ),
    );

    const timelineDraft: Array<{
      key: AioPipelineSnapshotKey;
      label: string;
      detections: Record<string, AioTextRegion[]>;
      aioDownloads: AioDownloadEntry[];
    }> = [
      { key: 'detectText', label: t(AIO_STAGE_LABEL_KEYS.detectText), detections: detectStageDetections, aioDownloads: [] },
    ];
    if (aioSteps.recognizeText) {
      timelineDraft.push({
        key: 'recognizeText',
        label: t(AIO_STAGE_LABEL_KEYS.recognizeText),
        detections: ocrStageDetections,
        aioDownloads: [],
      });
    }
    if (aioSteps.getTranslations) {
      timelineDraft.push({
        key: 'getTranslations',
        label: t(AIO_STAGE_LABEL_KEYS.getTranslations),
        detections: translationStageDetections,
        aioDownloads: [],
      });
    }
    if (aioSteps.segmentText) {
      timelineDraft.push({
        key: 'segmentText',
        label: t(AIO_STAGE_LABEL_KEYS.segmentText),
        detections: segmentStageDetections,
        aioDownloads: [],
      });
    }
    if (aioSteps.cleanImage) {
      timelineDraft.push({
        key: 'cleanImage',
        label: t(AIO_STAGE_LABEL_KEYS.cleanImage),
        detections: cleanStageDetections,
        aioDownloads: cleanedDownloads,
      });
    }
    if (aioSteps.render) {
      timelineDraft.push({
        key: 'render',
        label: 'Renderizar',
        detections: renderStageDetections,
        aioDownloads: aioSteps.cleanImage ? cleanedDownloads : [],
      });
    }

    const latest = timelineDraft.at(-1);
    if (!latest) throw new Error('No AIO stage to consolidate.');
    const { aioDetectionsByImage, aioSelectedRegionByImage } = useRegionEditorStore.getState();
    const editorRegions: Record<string, AioTextRegion[]> = writeSnapshots ? {} : { ...aioDetectionsByImage };
    const selection: Record<string, string | null> = writeSnapshots ? {} : { ...aioSelectedRegionByImage };
    for (const [imageId, regions] of Object.entries(latest.detections)) {
      const previous = aioDetectionsByImage[imageId] ?? [];
      if (skipImageIds?.has(imageId)) {
        editorRegions[imageId] = previous;
        selection[imageId] = aioSelectedRegionByImage[imageId] ?? null;
        totalDetections += previous.length;
        continue;
      }
      const carried = latest.key === 'detectText' ? regions : carryOverLockedRegions(previous, regions);
      editorRegions[imageId] = cloneAioRegions(carried, cloneRenderStyle);
      selection[imageId] = carried[0]?.id ?? null;
      totalDetections += carried.length;
    }
    setAioDetectionsByImage(editorRegions);
    setAioSelectedRegionByImage(selection);
    if (writeSnapshots) {
      const timelineSnapshots: AioPipelineSnapshot[] = timelineDraft.map((stage) => ({
        key: stage.key,
        label: stage.label,
        detectionsByImage: cloneAioDetectionsMap(stage.detections, cloneRenderStyle),
        selectedRegionByImage: buildAioSelectionMapFromDetections(stage.detections),
        aioDownloads: cloneAioDownloadEntries(stage.aioDownloads),
      }));
      setAioPipelineSnapshots(timelineSnapshots);
      const latestTimelineIndex = timelineSnapshots.length > 0 ? timelineSnapshots.length - 1 : -1;
      setAioPipelineSnapshotIndex(latestTimelineIndex);
      setAioImageSnapshotIndexById(buildAioImageSnapshotIndexMap(latestTimelineIndex));
      setAioAutoHistoryAvailable(timelineSnapshots.length > 0);
    }
    setAioDownloadItems(latest.aioDownloads);

    const finalParts = [t('aio.status.summary.detected', { count: totalDetections })];
    if (aioSteps.recognizeText) {
      finalParts.push(t('aio.status.summary.recognized', { count: totalRecognized }));
    }
    if (aioSteps.getTranslations) {
      finalParts.push(t('aio.status.summary.translated', { count: totalTranslated }));
    }
    if (aioSteps.segmentText) {
      finalParts.push(t('aio.status.summary.segmented', { count: totalSegmented }));
    }
    if (aioSteps.cleanImage) {
      finalParts.push(t('aio.status.summary.cleaned', { count: totalCleaned }));
    }
    if (aioSteps.render) {
      finalParts.push(t('aio.status.summary.rendered', { count: totalRendered }));
    }

    let finalMessage = t('aio.status.finished', { summary: finalParts.join(', ') });
    if (executionNotices.length > 0) {
      finalMessage += ` ${executionNotices.join(' ')}`;
    }

    return {
      processedPagesCount,
      totalDetections,
      totalRecognized,
      totalTranslated,
      totalSegmented,
      totalCleaned,
      totalRendered,
      finalMessage,
    };
  }, [
    aioSteps,
    buildAioImageSnapshotIndexMap,
    setAioAutoHistoryAvailable,
    setAioAutoProcessedImageById,
    setAioDetectionsByImage,
    setAioDownloadItems,
    setAioImageSnapshotIndexById,
    setAioPipelineSnapshotIndex,
    setAioPipelineSnapshots,
    setAioSelectedRegionByImage,
    t,
  ]);
}
