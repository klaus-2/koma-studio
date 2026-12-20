import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import { createAioManualProgressForIndex } from '@/pages/dashboard/helpers';
import {
  applyAioPipelineSnapshotToImage,
  patchAioSnapshotStageForImage,
} from '@/pages/dashboard/hooks/aio-snapshot.commands';
import { normalizeSnapshotsForManualMode } from '@/pages/dashboard/hooks/aio-snapshot.normalization';
import { buildAioCleanDownloadName } from '@/pages/dashboard/hooks/aio-stage-runner';
import {
  mapBatchStagePayloads,
  type BatchMappingAioSteps,
} from '@/pages/dashboard/lib/batch-mapping';
import {
  aioStageKeyForBatchStage,
  type BatchChunkStageEvent,
} from '@/pages/dashboard/lib/local-aio-batch';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useImageCollectionStore } from '@/pages/dashboard/stores/image-collection-store';
import { useRegionEditorStore } from '@/pages/dashboard/stores/region-editor-store';
import type {
  AioDownloadEntry,
  AioPipelineSnapshotKey,
  AioTextRegion,
  LoadedImage,
} from '@/types/dashboard.types';
import type { TypographyPresetStateV1 } from '@/typography/types';
import { cloneAioRegions, cloneRenderStyle } from '@/utils/dashboard.utils';
import type { RenderTextStyle } from '@/utils/renderText';

interface LiveStageAdvanceContext {
  readonly labels: Readonly<Record<AioPipelineSnapshotKey, string>>;
}

export interface ApplyBatchLiveStageResultInput {
  readonly labels: Readonly<Record<AioPipelineSnapshotKey, string>>;
  readonly event: BatchChunkStageEvent;
  readonly image: LoadedImage;
  readonly aioSteps: BatchMappingAioSteps;
  readonly ocrModelKey?: string;
  readonly targetLanguage: string;
  readonly renderDefaultStyle: RenderTextStyle;
  readonly typographyPresetState: TypographyPresetStateV1;
  readonly applyDetectedGradientToStyle: (
    region: AioTextRegion,
    style: RenderTextStyle,
  ) => RenderTextStyle;
  readonly minRegionSize: number;
  readonly maxAreaRatio?: number;
  readonly cleanedDownload?: AioDownloadEntry | null;
}

export interface FetchLiveCleanedDownloadInput {
  readonly url: string;
  readonly image: LoadedImage;
  readonly totalImages: number;
  readonly signal: AbortSignal;
}

function ensureManualSnapshotTimeline(
  labels: Readonly<Record<AioPipelineSnapshotKey, string>>,
): ReturnType<typeof useAioPipelineStore.getState> {
  let pipelineState = useAioPipelineStore.getState();
  if (
    pipelineState.aioPipelineSnapshots.length !== AIO_MANUAL_STAGE_ORDER.length ||
    AIO_MANUAL_STAGE_ORDER.some(
      (stage, index) => pipelineState.aioPipelineSnapshots[index]?.key !== stage,
    )
  ) {
    pipelineState.setAioPipelineSnapshots(
      normalizeSnapshotsForManualMode({
        snapshots: pipelineState.aioPipelineSnapshots,
        imageIds: useImageCollectionStore
          .getState()
          .images.map((item) => item.id),
        labels,
        fallbackDetections: useRegionEditorStore.getState().aioDetectionsByImage,
        fallbackSelection: useRegionEditorStore.getState().aioSelectedRegionByImage,
        fallbackDownloads: [],
      }),
    );
    pipelineState = useAioPipelineStore.getState();
  }
  return pipelineState;
}

/**
 * Mirrors the manual mode's per-stage canvas advance during a live AIO run:
 * normalizes the snapshot timeline to the six manual slots once, patches the
 * stage's slot with the fresh regions (and the clean download entry when the
 * stage produced one), applies the slot to the focused canvas image, and
 * advances the per-image stage progress that drives the canvas stage header.
 * Called on stage START (regions = null: the slot inherits the editor state)
 * and on stage COMPLETE (regions = the stage output).
 */
export function advanceLiveStageView(
  { labels }: LiveStageAdvanceContext,
  stageKey: AioPipelineSnapshotKey,
  image: LoadedImage,
  regions: AioTextRegion[] | null,
  download?: AioDownloadEntry | null,
): void {
  const stageIndex = AIO_MANUAL_STAGE_ORDER.indexOf(stageKey);
  if (stageIndex < 0) {
    return;
  }
  const pipelineState = ensureManualSnapshotTimeline(labels);
  const stageRegions =
    regions ?? useRegionEditorStore.getState().aioDetectionsByImage[image.id] ?? [];
  patchAioSnapshotStageForImage(
    image.id,
    stageIndex,
    cloneAioRegions(stageRegions, cloneRenderStyle),
    download ?? undefined,
  );
  const { activeId, images } = useImageCollectionStore.getState();
  const canvasImageId = activeId ?? images[0]?.id ?? null;
  applyAioPipelineSnapshotToImage(image.id, stageIndex);
  if (canvasImageId === image.id) {
    useAioPipelineStore.setState((state) =>
      state.aioPipelineSnapshotIndex === stageIndex
        ? state
        : { aioPipelineSnapshotIndex: stageIndex },
    );
  }
  pipelineState.setAioManualProgressByImage((prev) => {
    const current = prev[image.id] ?? createAioManualProgressForIndex(0);
    const nextStatusByStage = { ...current.statusByStage };
    for (let index = 0; index < stageIndex; index += 1) {
      const priorKey = AIO_MANUAL_STAGE_ORDER[index];
      if (!priorKey || !pipelineState.aioSteps[priorKey]) {
        continue;
      }
      const existing = nextStatusByStage[priorKey];
      if (existing === 'locked' || existing === 'pending') {
        nextStatusByStage[priorKey] = 'done';
      }
    }
    nextStatusByStage[stageKey] = regions !== null ? 'done' : 'pending';
    return {
      ...prev,
      [image.id]: {
        ...current,
        currentIndex: stageIndex,
        unlockedMaxIndex: Math.max(current.unlockedMaxIndex, stageIndex),
        statusByStage: nextStatusByStage,
      },
    };
  });
}

export function createBatchLiveStageTracker<TImage extends { id: string }>(
  advance: (stageKey: AioPipelineSnapshotKey, image: TImage) => void,
): (stageKey: AioPipelineSnapshotKey, image: TImage) => void {
  const lastStageByImageId = new Map<string, AioPipelineSnapshotKey>();
  return (stageKey, image) => {
    if (lastStageByImageId.get(image.id) === stageKey) {
      return;
    }
    lastStageByImageId.set(image.id, stageKey);
    advance(stageKey, image);
  };
}

export function applyBatchLiveStageResult(
  input: ApplyBatchLiveStageResultInput,
): void {
  const stageKey = aioStageKeyForBatchStage(input.event.stage);
  if (stageKey === null) {
    return;
  }
  const stageIndex = AIO_MANUAL_STAGE_ORDER.indexOf(stageKey);
  if (stageIndex < 0) {
    return;
  }
  const pipelineState = ensureManualSnapshotTimeline(input.labels);
  const mapped = mapBatchStagePayloads({
    result: input.event.item,
    image: input.image,
    aioSteps: input.aioSteps,
    ocrModelKey: input.ocrModelKey,
    targetLanguage: input.targetLanguage,
    renderDefaultStyle: input.renderDefaultStyle,
    typographyPresetState: input.typographyPresetState,
    applyDetectedGradientToStyle: input.applyDetectedGradientToStyle,
    minRegionSize: input.minRegionSize,
    maxAreaRatio: input.maxAreaRatio,
  });

  const stagePatches: Array<{
    key: AioPipelineSnapshotKey;
    present: boolean;
    regions: AioTextRegion[];
    download?: AioDownloadEntry;
  }> = [
    { key: 'detectText', present: Boolean(input.event.item.detect), regions: mapped.detectDetections },
    { key: 'recognizeText', present: Boolean(input.event.item.ocr), regions: mapped.ocrDetections },
    { key: 'getTranslations', present: Boolean(input.event.item.translation), regions: mapped.translationDetections },
    { key: 'segmentText', present: Boolean(input.event.item.segment), regions: mapped.segmentDetections },
    {
      key: 'cleanImage',
      present: Boolean(input.event.item.clean),
      regions: mapped.cleanDetections,
      download: input.cleanedDownload ?? undefined,
    },
  ];

  for (const patch of stagePatches) {
    if (!patch.present) continue;
    const slotIndex = AIO_MANUAL_STAGE_ORDER.indexOf(patch.key);
    if (slotIndex >= 0) {
      patchAioSnapshotStageForImage(
        input.image.id,
        slotIndex,
        cloneAioRegions(patch.regions, cloneRenderStyle),
        patch.download,
      );
    }
  }

  const currentImageIndex =
    useAioPipelineStore.getState().aioImageSnapshotIndexById[input.image.id] ?? -1;
  const targetIndex = Math.max(currentImageIndex, stageIndex);

  if (targetIndex > stageIndex) {
    const latestRegions = input.event.item.clean
      ? mapped.cleanDetections
      : input.event.item.segment
        ? mapped.segmentDetections
        : input.event.item.translation
          ? mapped.translationDetections
          : input.event.item.ocr
            ? mapped.ocrDetections
            : mapped.detectDetections;
    patchAioSnapshotStageForImage(
      input.image.id,
      targetIndex,
      cloneAioRegions(latestRegions, cloneRenderStyle),
      targetIndex === AIO_MANUAL_STAGE_ORDER.indexOf('cleanImage')
        ? (input.cleanedDownload ?? undefined)
        : undefined,
    );
  }

  const { activeId, images } = useImageCollectionStore.getState();
  const canvasImageId = activeId ?? images[0]?.id ?? null;
  applyAioPipelineSnapshotToImage(input.image.id, targetIndex);
  if (canvasImageId === input.image.id) {
    useAioPipelineStore.setState((state) =>
      state.aioPipelineSnapshotIndex === targetIndex
        ? state
        : { aioPipelineSnapshotIndex: targetIndex },
    );
  }

  pipelineState.setAioManualProgressByImage((prev) => {
    const current = prev[input.image.id] ?? createAioManualProgressForIndex(0);
    const nextStatusByStage = { ...current.statusByStage, [stageKey]: 'done' as const };
    return {
      ...prev,
      [input.image.id]: {
        ...current,
        currentIndex: Math.max(current.currentIndex, targetIndex),
        unlockedMaxIndex: Math.max(current.unlockedMaxIndex, targetIndex),
        statusByStage: nextStatusByStage,
      },
    };
  });
}

export async function fetchLiveCleanedDownload({
  url,
  image,
  totalImages,
  signal,
}: FetchLiveCleanedDownloadInput): Promise<AioDownloadEntry | null> {
  const { activeId, images } = useImageCollectionStore.getState();
  const canvasImageId = activeId ?? images[0]?.id ?? null;
  if (canvasImageId !== image.id && totalImages > 4) {
    return null;
  }
  try {
    const response = await fetch(url, { method: 'GET', signal });
    if (!response.ok || signal.aborted) {
      return null;
    }
    const blob = await response.blob();
    if (signal.aborted) {
      return null;
    }
    return {
      fileName: buildAioCleanDownloadName('koma-studio-aio-clean', image.file.name),
      blob,
      sourceImageId: image.id,
    };
  } catch {
    return null;
  }
}

export interface BatchLiveStageResultHandlerConfig {
  readonly labels: Readonly<Record<AioPipelineSnapshotKey, string>>;
  readonly aioSteps: BatchMappingAioSteps;
  readonly ocrModelKey?: string;
  readonly targetLanguage: string;
  readonly renderDefaultStyle: RenderTextStyle;
  readonly typographyPresetState: TypographyPresetStateV1;
  readonly applyDetectedGradientToStyle: (
    region: AioTextRegion,
    style: RenderTextStyle,
  ) => RenderTextStyle;
  readonly minRegionSize: number;
  readonly maxAreaRatio?: number;
  readonly totalImages: number;
  readonly executionController: AbortController;
}

export function createBatchLiveStageResultHandler(
  config: BatchLiveStageResultHandlerConfig,
): (image: LoadedImage | undefined, event: BatchChunkStageEvent) => void {
  return (image, event) => {
    if (
      image === undefined ||
      config.executionController.signal.aborted ||
      useAioPipelineStore.getState().aioAbortController !== config.executionController
    ) {
      return;
    }
    const stageInput: ApplyBatchLiveStageResultInput = {
      labels: config.labels,
      event,
      image,
      aioSteps: config.aioSteps,
      ocrModelKey: config.ocrModelKey,
      targetLanguage: config.targetLanguage,
      renderDefaultStyle: config.renderDefaultStyle,
      typographyPresetState: config.typographyPresetState,
      applyDetectedGradientToStyle: config.applyDetectedGradientToStyle,
      minRegionSize: config.minRegionSize,
      maxAreaRatio: config.maxAreaRatio,
    };
    applyBatchLiveStageResult(stageInput);
    if (event.stage === 'clean' && event.hasCleaned && event.cleanedAbsoluteUrl) {
      void fetchLiveCleanedDownload({
        url: event.cleanedAbsoluteUrl,
        image,
        totalImages: config.totalImages,
        signal: config.executionController.signal,
      }).then((cleanedDownload) => {
        if (
          cleanedDownload &&
          !config.executionController.signal.aborted &&
          useAioPipelineStore.getState().aioAbortController === config.executionController
        ) {
          applyBatchLiveStageResult({ ...stageInput, cleanedDownload });
        }
      });
    }
  };
}
