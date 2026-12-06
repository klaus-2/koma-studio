import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import { resolveSnapshotSelectionForImage } from '@/pages/dashboard/helpers';
import { isSnapshotIndex } from '@/pages/dashboard/hooks/aio-snapshot.queries';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useExportStore } from '@/pages/dashboard/stores/export-store';
import { useRegionEditorStore } from '@/pages/dashboard/stores/region-editor-store';
import type {
  AioDownloadEntry,
  AioManualStageStatus,
  AioPipelineSnapshot,
  AioPipelineSnapshotKey,
  AioTextRegion,
} from '@/types/dashboard.types';
import {
  areAioRegionsEqual,
  cloneAioDetectionsMap,
  cloneAioDownloadEntries,
  cloneAioRegionsCoW,
  cloneRenderStyle,
} from '@/utils/dashboard.utils';

export function equalImageDownload(
  left: AioDownloadEntry | null,
  right: AioDownloadEntry | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.sourceImageId === right.sourceImageId &&
      left.fileName === right.fileName &&
      left.blob === right.blob)
  );
}

function replaceImageDownload(
  downloads: AioDownloadEntry[],
  imageId: string,
  next: AioDownloadEntry | null,
): AioDownloadEntry[] {
  const matches = downloads.filter(
    (entry) => entry.sourceImageId === imageId,
  );

  if (
    matches.length <= 1 &&
    equalImageDownload(matches[0] ?? null, next)
  ) {
    return downloads;
  }

  const remaining = downloads.filter(
    (entry) => entry.sourceImageId !== imageId,
  );

  return next ? [...remaining, { ...next }] : remaining;
}

function applySnapshotRegionsToImage(
  imageId: string,
  snapshot: AioPipelineSnapshot,
): void {
  useRegionEditorStore.setState((state) => {
    const previousRegions = state.aioDetectionsByImage[imageId];
    const regions = cloneAioRegionsCoW(
      snapshot.detectionsByImage[imageId] ?? [],
      previousRegions,
      cloneRenderStyle,
    ).regions;
    const selected = resolveSnapshotSelectionForImage(
      snapshot,
      imageId,
      regions,
      state.aioSelectedRegionByImage[imageId] ?? null,
    );

    const sameRegions =
      previousRegions !== undefined &&
      areAioRegionsEqual(previousRegions, regions, cloneRenderStyle);
    const sameSelection =
      state.aioSelectedRegionByImage[imageId] === selected;

    if (sameRegions && sameSelection) return state;

    return {
      aioDetectionsByImage: sameRegions
        ? state.aioDetectionsByImage
        : { ...state.aioDetectionsByImage, [imageId]: regions },
      aioSelectedRegionByImage: sameSelection
        ? state.aioSelectedRegionByImage
        : { ...state.aioSelectedRegionByImage, [imageId]: selected },
    };
  });

  const download =
    snapshot.aioDownloads.find(
      (entry) => entry.sourceImageId === imageId,
    ) ?? null;

  useExportStore
    .getState()
    .setAioDownloadItemForImage(imageId, download ? { ...download } : null);
}

export function applyAioPipelineSnapshot(
  snapshot: AioPipelineSnapshot,
): void {
  const detections = cloneAioDetectionsMap(
    snapshot.detectionsByImage,
    cloneRenderStyle,
  );
  const selections = Object.fromEntries(
    Object.entries(detections).map(([imageId, regions]) => [
      imageId,
      resolveSnapshotSelectionForImage(snapshot, imageId, regions, null),
    ]),
  );

  useRegionEditorStore.setState({
    aioDetectionsByImage: detections,
    aioSelectedRegionByImage: selections,
  });

  useExportStore
    .getState()
    .setAioDownloadItems(cloneAioDownloadEntries(snapshot.aioDownloads));
}

export function applyAioPipelineSnapshotToImage(
  imageId: string,
  index: number,
): AioPipelineSnapshot | null {
  const pipeline = useAioPipelineStore.getState();
  if (!isSnapshotIndex(index, pipeline.aioPipelineSnapshots.length)) {
    return null;
  }

  const snapshot = pipeline.aioPipelineSnapshots[index];
  if (!snapshot) return null;

  applySnapshotRegionsToImage(imageId, snapshot);

  useAioPipelineStore.setState((state) =>
    state.aioImageSnapshotIndexById[imageId] === index
      ? state
      : {
        aioImageSnapshotIndexById: {
          ...state.aioImageSnapshotIndexById,
          [imageId]: index,
        },
      },
  );

  return snapshot;
}

export function patchAioSnapshotStageForImage(
  imageId: string,
  stageIndex: number,
  nextRegions: AioTextRegion[],
  downloadEntry?: AioDownloadEntry | null,
): void {
  if (downloadEntry != null && downloadEntry.sourceImageId !== imageId) {
    throw new Error('AIO_DOWNLOAD_IMAGE_MISMATCH');
  }

  useAioPipelineStore.setState((state) => {
    if (!isSnapshotIndex(stageIndex, state.aioPipelineSnapshots.length)) {
      return state;
    }

    const snapshot = state.aioPipelineSnapshots[stageIndex];
    if (!snapshot) return state;

    const previousRegions = snapshot.detectionsByImage[imageId] ?? [];
    const regions = cloneAioRegionsCoW(
      nextRegions,
      previousRegions,
      cloneRenderStyle,
    ).regions;
    const selected = resolveSnapshotSelectionForImage(
      snapshot,
      imageId,
      regions,
      snapshot.selectedRegionByImage[imageId] ?? null,
    );
    const downloads =
      downloadEntry === undefined
        ? snapshot.aioDownloads
        : replaceImageDownload(
          snapshot.aioDownloads,
          imageId,
          downloadEntry,
        );

    if (
      areAioRegionsEqual(previousRegions, regions, cloneRenderStyle) &&
      snapshot.selectedRegionByImage[imageId] === selected &&
      downloads === snapshot.aioDownloads
    ) {
      return state;
    }

    const snapshots = [...state.aioPipelineSnapshots];
    snapshots[stageIndex] = {
      ...snapshot,
      detectionsByImage: {
        ...snapshot.detectionsByImage,
        [imageId]: regions,
      },
      selectedRegionByImage: {
        ...snapshot.selectedRegionByImage,
        [imageId]: selected,
      },
      aioDownloads: downloads,
    };

    return { aioPipelineSnapshots: snapshots };
  });

  // Canonical patch also refreshes the live stage preview when the patched
  // stage is the one currently shown — callers never need a second step.
  const currentIndex =
    useAioPipelineStore.getState().aioImageSnapshotIndexById[imageId];
  if (currentIndex === stageIndex) {
    refreshActiveSnapshotImage(imageId, stageIndex);
  }
}

export function syncManualStagePreviewToNextStage(
  imageId: string,
  fromStageIndex: number,
  toStageIndex: number,
): void {
  if (fromStageIndex === toStageIndex) return;

  useAioPipelineStore.setState((state) => {
    const snapshots = state.aioPipelineSnapshots;
    if (
      !isSnapshotIndex(fromStageIndex, snapshots.length) ||
      !isSnapshotIndex(toStageIndex, snapshots.length)
    ) {
      return state;
    }

    const source = snapshots[fromStageIndex];
    const target = snapshots[toStageIndex];
    if (!source || !target) return state;

    const previousRegions = target.detectionsByImage[imageId] ?? [];
    const regions = cloneAioRegionsCoW(
      source.detectionsByImage[imageId] ?? [],
      previousRegions,
      cloneRenderStyle,
    ).regions;
    const selected = resolveSnapshotSelectionForImage(
      source,
      imageId,
      regions,
      null,
    );
    const sourceDownload =
      source.aioDownloads.find(
        (entry) => entry.sourceImageId === imageId,
      ) ?? null;
    const downloads = replaceImageDownload(
      target.aioDownloads,
      imageId,
      sourceDownload,
    );
    const regionsChanged = !areAioRegionsEqual(
      previousRegions,
      regions,
      cloneRenderStyle,
    );
    const selectionChanged =
      target.selectedRegionByImage[imageId] !== selected;

    if (
      !regionsChanged &&
      !selectionChanged &&
      downloads === target.aioDownloads
    ) {
      return state;
    }

    const next = [...snapshots];
    next[toStageIndex] = {
      ...target,
      detectionsByImage: regionsChanged
        ? { ...target.detectionsByImage, [imageId]: regions }
        : target.detectionsByImage,
      selectedRegionByImage: selectionChanged
        ? { ...target.selectedRegionByImage, [imageId]: selected }
        : target.selectedRegionByImage,
      aioDownloads: downloads,
    };

    return { aioPipelineSnapshots: next };
  });
}

export function refreshActiveSnapshotImage(
  imageId: string,
  stageIndex: number,
): void {
  const snapshot =
    useAioPipelineStore.getState().aioPipelineSnapshots[stageIndex];

  if (snapshot) applySnapshotRegionsToImage(imageId, snapshot);
}

function mergeStageOutputIntoDownstreamRegions(
  stageKey: AioPipelineSnapshotKey,
  sourceRegions: AioTextRegion[],
  targetRegions: AioTextRegion[],
): AioTextRegion[] {
  if (targetRegions.length === 0) {
    return cloneAioRegionsCoW(sourceRegions, targetRegions, cloneRenderStyle)
      .regions;
  }
  const sourceById = new Map<string, AioTextRegion>(
    sourceRegions.map((region) => [region.id, region]),
  );
  const hasMatchingId = targetRegions.some((region) =>
    sourceById.has(region.id),
  );
  if (!hasMatchingId) {
    return cloneAioRegionsCoW(sourceRegions, targetRegions, cloneRenderStyle)
      .regions;
  }

  return targetRegions.map((existing) => {
    const updated = sourceById.get(existing.id);
    if (!updated) return existing;

    if (stageKey === 'recognizeText') {
      return {
        ...existing,
        recognizedText: updated.recognizedText,
        ocrScore: updated.ocrScore,
        ocrModelKey: updated.ocrModelKey,
      };
    }

    if (stageKey === 'getTranslations') {
      const shouldUpdateRenderText =
        existing.renderText === undefined ||
        existing.renderText === existing.translatedText;
      return {
        ...existing,
        translatedText: updated.translatedText,
        translatorModelKey: updated.translatorModelKey,
        translationSource: updated.translationSource,
        translationNotes: updated.translationNotes
          ? [...updated.translationNotes]
          : undefined,
        translationNoteOverlay: updated.translationNoteOverlay
          ? {
              ...updated.translationNoteOverlay,
              bbox: [...updated.translationNoteOverlay.bbox] as [
                number,
                number,
                number,
                number,
              ],
            }
          : undefined,
        ...(shouldUpdateRenderText
          ? { renderText: updated.translatedText }
          : {}),
      };
    }

    if (stageKey === 'segmentText') {
      return {
        ...existing,
        segmentBoxes: updated.segmentBoxes
          ? updated.segmentBoxes.map(
              (box) => [...box] as [number, number, number, number],
            )
          : undefined,
        mergedSegmentBoxes: updated.mergedSegmentBoxes
          ? updated.mergedSegmentBoxes.map(
              (box) => [...box] as [number, number, number, number],
            )
          : undefined,
        segmentModelKey: updated.segmentModelKey,
        maskBase64: updated.maskBase64,
      };
    }

    return existing;
  });
}

export function propagateManualStageRerunDownstream(
  imageId: string,
  stageIndex: number,
  statusByStage: Readonly<Record<AioPipelineSnapshotKey, AioManualStageStatus>>,
): void {
  const stageKey = AIO_MANUAL_STAGE_ORDER[stageIndex];
  if (!stageKey || stageKey === 'render') return;

  useAioPipelineStore.setState((state) => {
    const snapshots = state.aioPipelineSnapshots;
    if (!isSnapshotIndex(stageIndex, snapshots.length)) {
      return state;
    }

    const source = snapshots[stageIndex];
    if (!source) return state;

    const sourceRegions = source.detectionsByImage[imageId] ?? [];
    const sourceDownload =
      source.aioDownloads.find((entry) => entry.sourceImageId === imageId) ??
      null;

    let nextSnapshots: AioPipelineSnapshot[] | null = null;
    const ensureMutable = (): AioPipelineSnapshot[] => {
      if (nextSnapshots === null) {
        nextSnapshots = [...snapshots];
      }
      return nextSnapshots;
    };

    for (
      let targetIndex = stageIndex + 1;
      targetIndex < snapshots.length;
      targetIndex += 1
    ) {
      const target = snapshots[targetIndex];
      const targetKey = AIO_MANUAL_STAGE_ORDER[targetIndex];
      if (!target || !targetKey) continue;

      const previousRegions = target.detectionsByImage[imageId] ?? [];
      let nextRegions: AioTextRegion[] = previousRegions;
      let nextDownloads = target.aioDownloads;

      if (stageKey === 'detectText') {
        if (targetIndex === stageIndex + 1) {
          nextRegions = cloneAioRegionsCoW(
            sourceRegions,
            previousRegions,
            cloneRenderStyle,
          ).regions;
        } else {
          nextRegions = [];
        }
        nextDownloads = replaceImageDownload(target.aioDownloads, imageId, null);
      } else if (stageKey === 'cleanImage') {
        nextDownloads = replaceImageDownload(
          target.aioDownloads,
          imageId,
          sourceDownload,
        );
        if (statusByStage[targetKey] !== 'done') {
          nextRegions = cloneAioRegionsCoW(
            sourceRegions,
            previousRegions,
            cloneRenderStyle,
          ).regions;
        }
      } else {
        const isImmediateNext = targetIndex === stageIndex + 1;
        if (isImmediateNext && statusByStage[targetKey] !== 'done') {
          nextRegions = cloneAioRegionsCoW(
            sourceRegions,
            previousRegions,
            cloneRenderStyle,
          ).regions;
        } else if (previousRegions.length > 0) {
          nextRegions = mergeStageOutputIntoDownstreamRegions(
            stageKey,
            sourceRegions,
            previousRegions,
          );
        }
      }

      const nextSelected = resolveSnapshotSelectionForImage(
        target,
        imageId,
        nextRegions,
        target.selectedRegionByImage[imageId] ?? null,
      );
      const regionsChanged = !areAioRegionsEqual(
        previousRegions,
        nextRegions,
        cloneRenderStyle,
      );
      const selectionChanged =
        target.selectedRegionByImage[imageId] !== nextSelected;
      const downloadsChanged = nextDownloads !== target.aioDownloads;

      if (!regionsChanged && !selectionChanged && !downloadsChanged) {
        continue;
      }

      const mutable = ensureMutable();
      mutable[targetIndex] = {
        ...target,
        detectionsByImage: regionsChanged
          ? { ...target.detectionsByImage, [imageId]: nextRegions }
          : target.detectionsByImage,
        selectedRegionByImage: selectionChanged
          ? { ...target.selectedRegionByImage, [imageId]: nextSelected }
          : target.selectedRegionByImage,
        aioDownloads: nextDownloads,
      };
    }

    return nextSnapshots ? { aioPipelineSnapshots: nextSnapshots } : state;
  });
}
