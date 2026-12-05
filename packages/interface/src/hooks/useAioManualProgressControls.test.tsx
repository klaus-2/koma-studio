import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string): string => key,
    translateDynamic: (key: string): string => key,
  }),
}));

import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import { useAioManualProgressControls } from '@/hooks/useAioManualProgressControls';
import { patchAioSnapshotStageForImage } from '@/pages/dashboard/hooks/aio-snapshot.commands';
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

const initialPipeline = useAioPipelineStore.getState();
const initialRegions = useRegionEditorStore.getState();
const initialExport = useExportStore.getState();

function makeRegion(overrides: Partial<AioTextRegion> = {}): AioTextRegion {
  return {
    id: 'r1',
    bbox: [10, 10, 110, 60],
    score: 0.95,
    source: 'model',
    modelKey: 'model-a',
    recognizedText: 'こんにちは',
    translatedText: 'Old translation',
    renderText: 'Old translation',
    ...overrides,
  };
}

function makeSnapshots(
  imageId: string,
  perStage: Partial<
    Record<
      AioPipelineSnapshotKey,
      { regions?: AioTextRegion[]; downloads?: AioDownloadEntry[] }
    >
  >,
): AioPipelineSnapshot[] {
  return AIO_MANUAL_STAGE_ORDER.map((key) => ({
    key,
    label: key,
    detectionsByImage: { [imageId]: perStage[key]?.regions ?? [] },
    selectedRegionByImage: { [imageId]: perStage[key]?.regions?.[0]?.id ?? null },
    aioDownloads: perStage[key]?.downloads ?? [],
  }));
}

function allDoneStatus(): Record<AioPipelineSnapshotKey, AioManualStageStatus> {
  return {
    detectText: 'done',
    recognizeText: 'done',
    getTranslations: 'done',
    segmentText: 'done',
    cleanImage: 'done',
    render: 'done',
  };
}

beforeEach(() => {
  useAioPipelineStore.setState(initialPipeline, true);
  useRegionEditorStore.setState(initialRegions, true);
  useExportStore.setState(initialExport, true);
});

afterEach(() => {
  useAioPipelineStore.setState(initialPipeline, true);
  useRegionEditorStore.setState(initialRegions, true);
  useExportStore.setState(initialExport, true);
});

describe('useAioManualProgressControls re-run visual refresh', () => {
  it('keeps current stage and immediately renders new OCR output on recognizeText re-run', () => {
    const imageId = 'img-1';
    const oldRegion = makeRegion({ recognizedText: 'OLD_OCR', ocrModelKey: 'ocr_a' });
    const newRegion = makeRegion({ recognizedText: 'NEW_OCR', ocrModelKey: 'ocr_b' });

    useAioPipelineStore.setState({
      aioPipelineSnapshots: makeSnapshots(imageId, {
        detectText: { regions: [oldRegion] },
        recognizeText: { regions: [oldRegion] },
        getTranslations: { regions: [oldRegion] },
        segmentText: { regions: [oldRegion] },
        cleanImage: { regions: [oldRegion] },
        render: { regions: [oldRegion] },
      }),
      aioImageSnapshotIndexById: { [imageId]: 1 },
      aioManualProgressByImage: {
        [imageId]: {
          currentIndex: 1,
          unlockedMaxIndex: 5,
          statusByStage: allDoneStatus(),
        },
      },
    });
    useRegionEditorStore.setState({
      aioDetectionsByImage: { [imageId]: [oldRegion] },
      aioSelectedRegionByImage: { [imageId]: 'r1' },
    });

    const { result } = renderHook(() =>
      useAioManualProgressControls({ activeId: imageId }),
    );

    act(() => {
      patchAioSnapshotStageForImage(imageId, 1, [newRegion]);
      result.current.completeManualStageForImage(imageId, 1, 'done');
    });

    // Stays on recognizeText (index 1) and immediately shows NEW_OCR on screen.
    expect(useAioPipelineStore.getState().aioManualProgressByImage[imageId]?.currentIndex).toBe(1);
    expect(useRegionEditorStore.getState().aioDetectionsByImage[imageId]?.[0]?.recognizedText).toBe('NEW_OCR');
    // Downstream snapshots also receive updated recognizedText.
    expect(
      useAioPipelineStore.getState().aioPipelineSnapshots[2]?.detectionsByImage[imageId]?.[0]?.recognizedText,
    ).toBe('NEW_OCR');
  });

  it('propagates new getTranslations output to render while keeping clean image intact', () => {
    const imageId = 'img-1';
    const cleanBlob = new Blob(['clean-v1'], { type: 'image/png' });
    const cleanEntry: AioDownloadEntry = {
      sourceImageId: imageId,
      fileName: 'clean.png',
      blob: cleanBlob,
    };
    const oldRegion = makeRegion({ translatedText: 'Old', renderText: 'Old' });
    const newRegion = makeRegion({
      translatedText: 'New model translation',
      translatorModelKey: 'hy_mt3_1_8b',
    });

    useAioPipelineStore.setState({
      aioPipelineSnapshots: makeSnapshots(imageId, {
        detectText: { regions: [oldRegion] },
        recognizeText: { regions: [oldRegion] },
        getTranslations: { regions: [oldRegion] },
        segmentText: { regions: [oldRegion] },
        cleanImage: { regions: [oldRegion], downloads: [cleanEntry] },
        render: { regions: [oldRegion], downloads: [cleanEntry] },
      }),
      aioImageSnapshotIndexById: { [imageId]: 2 },
      aioManualProgressByImage: {
        [imageId]: {
          currentIndex: 2,
          unlockedMaxIndex: 5,
          statusByStage: allDoneStatus(),
        },
      },
    });

    const { result } = renderHook(() =>
      useAioManualProgressControls({ activeId: imageId }),
    );

    act(() => {
      patchAioSnapshotStageForImage(imageId, 2, [newRegion]);
      result.current.completeManualStageForImage(imageId, 2, 'done');
    });

    expect(useAioPipelineStore.getState().aioManualProgressByImage[imageId]?.currentIndex).toBe(2);
    expect(useRegionEditorStore.getState().aioDetectionsByImage[imageId]?.[0]?.translatedText).toBe(
      'New model translation',
    );
    const renderSnapshot = useAioPipelineStore.getState().aioPipelineSnapshots[5];
    expect(renderSnapshot?.detectionsByImage[imageId]?.[0]?.translatedText).toBe(
      'New model translation',
    );
    expect(renderSnapshot?.detectionsByImage[imageId]?.[0]?.renderText).toBe(
      'New model translation',
    );
    expect(renderSnapshot?.aioDownloads[0]?.blob).toBe(cleanBlob);
  });

  it('updates cleanImage preview immediately and preserves render typography on cleanImage re-run', () => {
    const imageId = 'img-1';
    const oldBlob = new Blob(['clean-old'], { type: 'image/png' });
    const newBlob = new Blob(['clean-new'], { type: 'image/png' });
    const oldDownload: AioDownloadEntry = {
      sourceImageId: imageId,
      fileName: 'clean.png',
      blob: oldBlob,
    };
    const newDownload: AioDownloadEntry = {
      sourceImageId: imageId,
      fileName: 'clean.png',
      blob: newBlob,
    };
    const cleanRegion = makeRegion({ translatedText: 'Hello' });
    const styledRenderRegion = makeRegion({
      translatedText: 'Hello',
      renderText: 'Custom styled text',
    });

    useAioPipelineStore.setState({
      aioPipelineSnapshots: makeSnapshots(imageId, {
        detectText: { regions: [cleanRegion] },
        recognizeText: { regions: [cleanRegion] },
        getTranslations: { regions: [cleanRegion] },
        segmentText: { regions: [cleanRegion] },
        cleanImage: { regions: [cleanRegion], downloads: [oldDownload] },
        render: { regions: [styledRenderRegion], downloads: [oldDownload] },
      }),
      aioImageSnapshotIndexById: { [imageId]: 4 },
      aioManualProgressByImage: {
        [imageId]: {
          currentIndex: 4,
          unlockedMaxIndex: 5,
          statusByStage: allDoneStatus(),
        },
      },
    });

    const { result } = renderHook(() =>
      useAioManualProgressControls({ activeId: imageId }),
    );

    act(() => {
      patchAioSnapshotStageForImage(imageId, 4, [cleanRegion], newDownload);
      result.current.completeManualStageForImage(imageId, 4, 'done');
    });

    expect(useAioPipelineStore.getState().aioManualProgressByImage[imageId]?.currentIndex).toBe(4);
    expect(useExportStore.getState().downloadItems[0]?.blob).toBe(newBlob);
    const renderSnapshot = useAioPipelineStore.getState().aioPipelineSnapshots[5];
    expect(renderSnapshot?.aioDownloads[0]?.blob).toBe(newBlob);
    expect(renderSnapshot?.detectionsByImage[imageId]?.[0]?.renderText).toBe('Custom styled text');
  });

  it('advances to next stage and syncs preview on first-time pending execution', () => {
    const imageId = 'img-1';
    const detected = makeRegion({ id: 'd1', recognizedText: undefined });

    useAioPipelineStore.setState({
      aioPipelineSnapshots: makeSnapshots(imageId, {}),
      aioImageSnapshotIndexById: { [imageId]: 0 },
      aioManualProgressByImage: {
        [imageId]: {
          currentIndex: 0,
          unlockedMaxIndex: 0,
          statusByStage: {
            detectText: 'pending',
            recognizeText: 'locked',
            getTranslations: 'locked',
            segmentText: 'locked',
            cleanImage: 'locked',
            render: 'locked',
          },
        },
      },
    });

    const { result } = renderHook(() =>
      useAioManualProgressControls({ activeId: imageId }),
    );

    act(() => {
      patchAioSnapshotStageForImage(imageId, 0, [detected]);
      result.current.completeManualStageForImage(imageId, 0, 'done');
    });

    expect(useAioPipelineStore.getState().aioManualProgressByImage[imageId]?.currentIndex).toBe(1);
    expect(useRegionEditorStore.getState().aioDetectionsByImage[imageId]?.[0]?.id).toBe('d1');
  });
});
