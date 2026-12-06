import { useCallback, useRef } from 'react';
import { useI18n } from '../i18n';

import {
  AIO_MANUAL_STAGE_ORDER,
} from '../constants/dashboard.constants';
import {
  areAioRegionsEqual,
  clamp,
  cloneAioRegions,
  cloneRenderStyle,
} from '../utils/dashboard.utils';
import type {
  AioPipelineSnapshotKey,
  AioTextRegion,
} from '../types/dashboard.types';

import {
  applyAioPipelineSnapshotToImage,
  equalImageDownload,
  propagateManualStageRerunDownstream,
  syncManualStagePreviewToNextStage,
} from '../pages/dashboard/hooks/aio-snapshot.commands';
import { useAioPipelineStore } from '../pages/dashboard/stores/aio-pipeline-store';
import { useExportStore } from '../pages/dashboard/stores/export-store';
import { useRegionEditorStore } from '../pages/dashboard/stores/region-editor-store';
import { useStatusStore } from '../pages/dashboard/stores/status-store';

export function useAioManualProgressControls({
  activeId,
}: {
  activeId: string | null;
}) {
  const { t } = useI18n();
  const getAioRegionsFromSnapshot = useCallback((stageKey: AioPipelineSnapshotKey, imageId: string): AioTextRegion[] => {
    const snapshots = useAioPipelineStore.getState().aioPipelineSnapshots;
    const stageIndex = AIO_MANUAL_STAGE_ORDER.indexOf(stageKey);
    if (stageIndex < 0 || stageIndex >= snapshots.length) return [];
    return cloneAioRegions(snapshots[stageIndex]?.detectionsByImage[imageId] ?? [], cloneRenderStyle);
  }, []);

  const setManualStageForActiveImage = useCallback((targetIndex: number) => {
    if (!activeId) return;
    const progress =
      useAioPipelineStore.getState().aioManualProgressByImage[activeId];
    if (!progress) return;
    const bounded = clamp(targetIndex, 0, AIO_MANUAL_STAGE_ORDER.length - 1);
    if (bounded > progress.unlockedMaxIndex) return;
    const snapshot = applyAioPipelineSnapshotToImage(activeId, bounded);
    if (!snapshot) return;
    useAioPipelineStore.getState().setAioManualProgressByImage((prev) => {
      const current = prev[activeId];
      if (!current || current.currentIndex === bounded) return prev;
      return {
        ...prev,
        [activeId]: {
          ...current,
          currentIndex: bounded,
        },
      };
    });
    useStatusStore
      .getState()
      .setStatusMessage(
        t('aioManual.status.stageSelected', { stageLabel: snapshot.label }),
      );
  }, [activeId, t]);

  const completeManualStageForImage = useCallback((imageId: string, stageIndex: number, status: 'done' | 'skipped') => {
    const progress =
      useAioPipelineStore.getState().aioManualProgressByImage[imageId];
    if (!progress) return;
    const boundedCurrent = clamp(stageIndex, 0, AIO_MANUAL_STAGE_ORDER.length - 1);
    const currentStageKey = AIO_MANUAL_STAGE_ORDER[boundedCurrent];
    const lastStageIndex = AIO_MANUAL_STAGE_ORDER.length - 1;
    const nextUnlocked = Math.max(progress.unlockedMaxIndex, Math.min(boundedCurrent + 1, lastStageIndex));
    const nextIndex = boundedCurrent < lastStageIndex ? boundedCurrent + 1 : boundedCurrent;
    const nextStageKey = AIO_MANUAL_STAGE_ORDER[nextIndex];
    if (!currentStageKey || !nextStageKey) return;

    const wasAlreadyFinished =
      progress.statusByStage[currentStageKey] === 'done'
      || progress.statusByStage[currentStageKey] === 'skipped';
    const isRerun = wasAlreadyFinished && status === 'done';

    const nextStatusByStage = {
      ...progress.statusByStage,
      [currentStageKey]: status,
    };

    if (isRerun) {
      propagateManualStageRerunDownstream(imageId, boundedCurrent, progress.statusByStage);
      const downstreamInvalidationMap: Partial<
        Record<AioPipelineSnapshotKey, readonly AioPipelineSnapshotKey[]>
      > = {
        detectText: ['recognizeText', 'getTranslations', 'segmentText', 'cleanImage', 'render'],
        recognizeText: ['getTranslations', 'render'],
        getTranslations: ['render'],
        segmentText: ['cleanImage', 'render'],
        cleanImage: ['render'],
      };
      const invalidated = downstreamInvalidationMap[currentStageKey] ?? [];
      for (const downstreamKey of invalidated) {
        if (nextStatusByStage[downstreamKey] === 'done') {
          nextStatusByStage[downstreamKey] = 'pending';
        }
      }
      if (nextIndex !== boundedCurrent && nextStatusByStage[nextStageKey] === 'locked') {
        nextStatusByStage[nextStageKey] = 'pending';
      }

      useAioPipelineStore.getState().setAioManualProgressByImage((prev) => ({
        ...prev,
        [imageId]: {
          ...progress,
          currentIndex: boundedCurrent,
          unlockedMaxIndex: nextUnlocked,
          statusByStage: nextStatusByStage,
        },
      }));
      void applyAioPipelineSnapshotToImage(imageId, boundedCurrent);
      return;
    }

    // First-time execution (or Skip): sync preview into next stage whenever it
    // has not been completed yet (locked OR pending), or always for cleanImage.
    const currentStageAlwaysPropagate = currentStageKey === 'cleanImage';
    const shouldSyncNextPreview =
      nextIndex !== boundedCurrent &&
      (progress.statusByStage[nextStageKey] !== 'done' || currentStageAlwaysPropagate);
    if (shouldSyncNextPreview) {
      syncManualStagePreviewToNextStage(imageId, boundedCurrent, nextIndex);
    }
    if (nextIndex !== boundedCurrent && nextStatusByStage[nextStageKey] === 'locked') {
      nextStatusByStage[nextStageKey] = 'pending';
    }

    useAioPipelineStore.getState().setAioManualProgressByImage((prev) => ({
      ...prev,
      [imageId]: {
        ...progress,
        currentIndex: nextIndex,
        unlockedMaxIndex: nextUnlocked,
        statusByStage: nextStatusByStage,
      },
    }));
    void applyAioPipelineSnapshotToImage(imageId, nextIndex);
  }, []);

  const isSyncingActiveManualStageRef = useRef(false);
  const syncActiveManualStageSnapshot = useCallback(() => {
    if (isSyncingActiveManualStageRef.current) return;
    if (!activeId) return;
    const pipelineState = useAioPipelineStore.getState();
    const regionState = useRegionEditorStore.getState();
    const progress = pipelineState.aioManualProgressByImage[activeId];
    if (!progress) return;
    const stageIndex = clamp(progress.currentIndex, 0, AIO_MANUAL_STAGE_ORDER.length - 1);
    const snapshot = pipelineState.aioPipelineSnapshots[stageIndex];
    if (!snapshot) return;

    const expectedRegions = snapshot.detectionsByImage[activeId] ?? [];
    const hasExpectedSelection = Object.prototype.hasOwnProperty.call(snapshot.selectedRegionByImage, activeId);
    const currentRegions = regionState.aioDetectionsByImage[activeId] ?? [];
    const currentSelected = regionState.aioSelectedRegionByImage[activeId] ?? null;
    const expectedSelected = hasExpectedSelection
      ? (snapshot.selectedRegionByImage[activeId] ?? null)
      : currentSelected;
    const currentIndex = pipelineState.aioImageSnapshotIndexById[activeId] ?? -1;
    const regionsChanged = !areAioRegionsEqual(currentRegions, expectedRegions, cloneRenderStyle);
    const expectedDownload =
      snapshot.aioDownloads.find((entry) => entry.sourceImageId === activeId) ?? null;
    const currentDownloadItem =
      useExportStore
        .getState()
        .downloadItems.find(
          (item) => item.scope === 'aio' && item.sourceImageId === activeId,
        ) ?? null;
    const currentDownload = currentDownloadItem
      ? {
          fileName: currentDownloadItem.name,
          blob: currentDownloadItem.blob,
          sourceImageId: activeId,
        }
      : null;
    const downloadChanged = !equalImageDownload(currentDownload, expectedDownload);
    const shouldSync =
      currentIndex !== stageIndex
      || regionsChanged
      || currentSelected !== expectedSelected
      || downloadChanged;
    if (!shouldSync) return;
    isSyncingActiveManualStageRef.current = true;
    try {
      void applyAioPipelineSnapshotToImage(activeId, stageIndex);
    } finally {
      isSyncingActiveManualStageRef.current = false;
    }
  }, [activeId]);

  return {
    getAioRegionsFromSnapshot,
    setManualStageForActiveImage,
    completeManualStageForImage,
    syncActiveManualStageSnapshot,
  };
}
