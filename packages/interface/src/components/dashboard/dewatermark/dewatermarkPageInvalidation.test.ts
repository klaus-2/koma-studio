import { afterEach, describe, expect, it } from 'vitest';

import { useAioPipelineStore } from '../../../pages/dashboard/stores/aio-pipeline-store';
import { useCleanerStore } from '../../../pages/dashboard/stores/cleaner-store';
import { useExportStore } from '../../../pages/dashboard/stores/export-store';
import { useTypographerStore } from '../../../pages/dashboard/stores/typographer-store';
import type { TypographySession } from '../../../typography/types';
import { invalidateReplacedPageState } from './dewatermarkPageInvalidation';

const session = (imageId: string): TypographySession => ({
  imageId,
  imageFingerprint: `fp-${imageId}`,
  sourceType: 'generic-upload',
  activePresetId: null,
  selectedRegionId: null,
  queue: [],
  draftText: '',
  multiBubbleEnabled: false,
  defaults: {
    padding: 0,
    defaultShapeKind: 'square',
    autoDetectOnNewSelection: false,
  },
  snapshots: [],
  updatedAt: 1,
});

afterEach(() => {
  useCleanerStore.getState().clearCleanerPerImageMaps();
  useAioPipelineStore.getState().invalidateAioPipelineHistory();
  useTypographerStore.getState().setTypographerSessionsByImage({});
  useTypographerStore.getState().setTypographerMultiSelectedByImage({});
  useExportStore.getState().setDownloadItems([]);
});

describe('invalidateReplacedPageState', () => {
  it('drops cleaner, AIO history, export downloads, and typographer state only for the replaced ids', () => {
    useExportStore.getState().setDownloadItems([
      { name: 'p1-aio.png', blob: new Blob(['aio']), scope: 'aio', sourceImageId: 'p1', previewUrl: '' },
      { name: 'p1-wm.png', blob: new Blob(['wm']), scope: 'watermark', sourceImageId: 'p1', previewUrl: '' },
      { name: 'keep-aio.png', blob: new Blob(['keep']), scope: 'aio', sourceImageId: 'keep', previewUrl: '' },
    ]);
    useCleanerStore.getState().setCleanerProcessedBaseByImage({
      p1: 'data:image/png;base64,old',
      keep: 'data:image/png;base64,keep',
    });
    useAioPipelineStore.setState({
      aioPipelineSnapshots: [
        {
          key: 'cleanImage',
          label: 'clean',
          detectionsByImage: { p1: [], keep: [] },
          selectedRegionByImage: { p1: null, keep: null },
          aioDownloads: [
            { fileName: 'p1.png', blob: new Blob(['old']), sourceImageId: 'p1' },
            { fileName: 'keep.png', blob: new Blob(['keep']), sourceImageId: 'keep' },
          ],
        },
      ],
      aioImageSnapshotIndexById: { p1: 0, keep: 0 },
      aioAutoProcessedImageById: { p1: true, keep: true },
      aioManualProgressByImage: {
        p1: {
          currentIndex: 0,
          unlockedMaxIndex: 0,
          statusByStage: {
            detectText: 'done',
            recognizeText: 'locked',
            getTranslations: 'locked',
            segmentText: 'locked',
            cleanImage: 'locked',
            render: 'locked',
          },
        },
        keep: {
          currentIndex: 1,
          unlockedMaxIndex: 1,
          statusByStage: {
            detectText: 'done',
            recognizeText: 'done',
            getTranslations: 'locked',
            segmentText: 'locked',
            cleanImage: 'locked',
            render: 'locked',
          },
        },
      },
      aioAiBakedImageIds: { p1: true, keep: true },
    });
    useTypographerStore.getState().setTypographerSessionsByImage({
      p1: session('p1'),
      keep: session('keep'),
    });
    useTypographerStore.getState().setTypographerMultiSelectedByImage({
      p1: ['r1'],
      keep: ['r2'],
    });

    invalidateReplacedPageState(new Set(['p1']));

    expect(useCleanerStore.getState().cleanerProcessedBaseByImage).toEqual({
      keep: 'data:image/png;base64,keep',
    });
    const aio = useAioPipelineStore.getState();
    expect(aio.aioPipelineSnapshots[0]?.aioDownloads.map((entry) => entry.sourceImageId)).toEqual(['keep']);
    expect(aio.aioPipelineSnapshots[0]?.detectionsByImage).toEqual({ keep: [] });
    expect(aio.aioImageSnapshotIndexById).toEqual({ keep: 0 });
    expect(aio.aioAutoProcessedImageById).toEqual({ keep: true });
    expect(Object.keys(aio.aioManualProgressByImage)).toEqual(['keep']);
    expect(aio.aioAiBakedImageIds).toEqual({ keep: true });
    expect(Object.keys(useTypographerStore.getState().typographerSessionsByImage)).toEqual(['keep']);
    expect(useTypographerStore.getState().typographerMultiSelectedByImage).toEqual({ keep: ['r2'] });
    expect(useExportStore.getState().downloadItems.map((item) => item.name)).toEqual([
      'p1-wm.png',
      'keep-aio.png',
    ]);
  });
});
