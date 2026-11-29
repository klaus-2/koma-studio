import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import {
  advanceLiveStageView,
  createBatchLiveStageTracker,
} from './aio-live-stage-advance';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useImageCollectionStore } from '@/pages/dashboard/stores/image-collection-store';
import { useRegionEditorStore } from '@/pages/dashboard/stores/region-editor-store';
import type { AioPipelineSnapshotKey, LoadedImage } from '@/types/dashboard.types';
import { createDirectPageFile } from '@/utils/page-source';

type Page = { id: string };

const page = (id: string): Page => ({ id });

const STAGE_LABELS: Record<AioPipelineSnapshotKey, string> = {
  detectText: 'Detect text',
  recognizeText: 'Recognize text',
  getTranslations: 'Translate',
  segmentText: 'Segment text',
  cleanImage: 'Clean image',
  render: 'Render',
};

const makeLoadedImage = (id: string, name: string): LoadedImage => ({
  id,
  file: createDirectPageFile(new File([name], name, { type: 'image/png' })),
  url: `blob:${id}`,
  width: 800,
  height: 1200,
  rotation: 0,
  filters: {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    sharpen: 0,
    levels: { black: 0, white: 255, gamma: 1 },
    grayscale: false,
    inverted: false,
  },
});

describe('createBatchLiveStageTracker', () => {
  it('advances the canvas once per stage change, not on every progress poll', () => {
    const advance = vi.fn();
    const track = createBatchLiveStageTracker(advance);
    const image = page('img-1');

    track('detectText', image);
    track('detectText', image);
    track('recognizeText', image);
    track('recognizeText', image);
    track('getTranslations', image);

    expect(advance.mock.calls.map(([stage]) => stage)).toEqual([
      'detectText',
      'recognizeText',
      'getTranslations',
    ]);
  });

  it('tracks each page on its own', () => {
    const advance = vi.fn();
    const track = createBatchLiveStageTracker(advance);

    track('detectText', page('img-1'));
    track('detectText', page('img-2'));
    track('detectText', page('img-1'));

    expect(advance).toHaveBeenCalledTimes(2);
    expect(advance.mock.calls.map(([, image]) => image.id)).toEqual(['img-1', 'img-2']);
  });
});

describe('advanceLiveStageView', () => {
  beforeEach(() => {
    useAioPipelineStore.getState().invalidateAioPipelineHistory();
    useAioPipelineStore.setState({
      aioSteps: {
        detectText: true,
        recognizeText: true,
        getTranslations: true,
        segmentText: true,
        cleanImage: true,
        render: true,
      },
    });
    useRegionEditorStore.setState({
      aioDetectionsByImage: {},
      aioSelectedRegionByImage: {},
    });
  });

  afterEach(() => {
    useAioPipelineStore.getState().invalidateAioPipelineHistory();
    useImageCollectionStore.setState({ images: [], activeId: null });
  });

  it('falls back to the first image when activeId is null and syncs snapshot index', () => {
    const img1 = makeLoadedImage('img-1', 'p1.png');
    const img2 = makeLoadedImage('img-2', 'p2.png');
    useImageCollectionStore.setState({ images: [img1, img2], activeId: null });

    advanceLiveStageView({ labels: STAGE_LABELS }, 'cleanImage', img1, null);

    const state = useAioPipelineStore.getState();
    const cleanIndex = AIO_MANUAL_STAGE_ORDER.indexOf('cleanImage');
    expect(state.aioImageSnapshotIndexById['img-1']).toBe(cleanIndex);
    expect(state.aioPipelineSnapshotIndex).toBe(cleanIndex);
    expect(state.aioManualProgressByImage['img-1']).toMatchObject({
      currentIndex: cleanIndex,
      unlockedMaxIndex: cleanIndex,
      statusByStage: {
        detectText: 'done',
        recognizeText: 'done',
        getTranslations: 'done',
        segmentText: 'done',
        cleanImage: 'pending',
      },
    });
  });

  it('updates non-active images snapshot index and prior completed stages too', () => {
    const img1 = makeLoadedImage('img-1', 'p1.png');
    const img2 = makeLoadedImage('img-2', 'p2.png');
    useImageCollectionStore.setState({ images: [img1, img2], activeId: 'img-1' });

    advanceLiveStageView({ labels: STAGE_LABELS }, 'detectText', img1, null);
    advanceLiveStageView({ labels: STAGE_LABELS }, 'segmentText', img2, null);

    const state = useAioPipelineStore.getState();
    const segmentIndex = AIO_MANUAL_STAGE_ORDER.indexOf('segmentText');
    expect(state.aioImageSnapshotIndexById['img-1']).toBe(0);
    expect(state.aioImageSnapshotIndexById['img-2']).toBe(segmentIndex);
    expect(state.aioPipelineSnapshotIndex).toBe(0);
    expect(state.aioManualProgressByImage['img-2']).toMatchObject({
      currentIndex: segmentIndex,
      unlockedMaxIndex: segmentIndex,
      statusByStage: {
        detectText: 'done',
        recognizeText: 'done',
        getTranslations: 'done',
        segmentText: 'pending',
        cleanImage: 'locked',
      },
    });
  });
});
