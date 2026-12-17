import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import {
  advanceLiveStageView,
  applyBatchLiveStageResult,
  createBatchLiveStageTracker,
} from './aio-live-stage-advance';
import {
  applyDetectedGradientToStyle,
  cloneRenderStyle,
} from '@/utils/dashboard.utils';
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

  it('applies live stage payloads onto canvas regions without rewinding on out-of-order concurrent stages', () => {
    const img1 = makeLoadedImage('img-1', 'p1.png');
    useImageCollectionStore.setState({ images: [img1], activeId: 'img-1' });

    const baseOpts = {
      labels: STAGE_LABELS,
      image: img1,
      aioSteps: {
        recognizeText: true,
        getTranslations: true,
        segmentText: true,
        cleanImage: true,
        render: true,
      },
      targetLanguage: 'pt-BR',
      renderDefaultStyle: cloneRenderStyle(),
      typographyPresetState: {
        version: 1 as const,
        folders: [],
        presets: [],
        modeBindings: {},
        defaultPresetId: null,
      },
      applyDetectedGradientToStyle,
      minRegionSize: 4,
      maxAreaRatio: 0.75,
    };

    const detectPayload = {
      image_width: 800,
      image_height: 1200,
      detections: [
        {
          id: 'reg-1',
          bbox: [50, 60, 250, 160] as [number, number, number, number],
          score: 0.96,
          source: 'model' as const,
          model_key: 'rtdetr',
        },
      ],
    };

    applyBatchLiveStageResult({
      ...baseOpts,
      event: {
        chunkNumber: 1,
        chunkCount: 1,
        imageIndex: 0,
        stage: 'detect',
        item: {
          index: 0,
          filename: 'p1.png',
          status: 'success',
          detect: detectPayload,
          ocr: null,
          translation: null,
          segment: null,
          clean: null,
          errors: [],
        },
        hasCleaned: false,
        cleanedUrl: null,
        cleanedAbsoluteUrl: null,
      },
    });

    expect(useRegionEditorStore.getState().aioDetectionsByImage['img-1']).toHaveLength(1);
    expect(useAioPipelineStore.getState().aioPipelineSnapshotIndex).toBe(0);

    // Segment starts (slot 3) before translation finishes (slot 2).
    advanceLiveStageView({ labels: STAGE_LABELS }, 'segmentText', img1, null);
    expect(useAioPipelineStore.getState().aioPipelineSnapshotIndex).toBe(3);

    applyBatchLiveStageResult({
      ...baseOpts,
      event: {
        chunkNumber: 1,
        chunkCount: 1,
        imageIndex: 0,
        stage: 'translation',
        item: {
          index: 0,
          filename: 'p1.png',
          status: 'success',
          detect: detectPayload,
          ocr: {
            image_width: 800,
            image_height: 1200,
            regions: [
              {
                id: 'reg-1',
                bbox: [50, 60, 250, 160],
                text: '안녕',
                score: 0.95,
                source: 'model',
                detector_model_key: 'rtdetr',
                ocr_model_key: 'pororo',
              },
            ],
          },
          translation: {
            regions: [
              {
                id: 'reg-1',
                source_text: '안녕',
                translated_text: 'Olá',
                source: 'model',
                detector_model_key: 'rtdetr',
                ocr_model_key: 'pororo',
                translator_model_key: 'nllb',
              },
            ],
          },
          segment: null,
          clean: null,
          errors: [],
        },
        hasCleaned: false,
        cleanedUrl: null,
        cleanedAbsoluteUrl: null,
      },
    });

    // Must stay on slot 3 (segmentText) and immediately reflect the translated text.
    expect(useAioPipelineStore.getState().aioPipelineSnapshotIndex).toBe(3);
    expect(
      useRegionEditorStore.getState().aioDetectionsByImage['img-1']?.[0]?.translatedText,
    ).toBe('Olá');
  });

  it('materializes hibi_global discovered regions during live SSE streaming when detect is empty', () => {
    const img1 = makeLoadedImage('img-1', 'p1.png');
    useImageCollectionStore.setState({ images: [img1], activeId: 'img-1' });

    const baseOpts = {
      labels: STAGE_LABELS,
      image: img1,
      ocrModelKey: 'hibi_global',
      aioSteps: {
        recognizeText: true,
        getTranslations: true,
        segmentText: false,
        cleanImage: false,
        render: true,
      },
      targetLanguage: 'pt-BR',
      renderDefaultStyle: cloneRenderStyle(),
      typographyPresetState: {
        version: 1 as const,
        folders: [],
        presets: [],
        modeBindings: {},
        defaultPresetId: null,
      },
      applyDetectedGradientToStyle,
      minRegionSize: 4,
      maxAreaRatio: 0.75,
    };

    const emptyDetect = {
      image_width: 800,
      image_height: 1200,
      detections: [],
    };
    const hibiOcr = {
      model_used: 'hibi_global',
      image_width: 800,
      image_height: 1200,
      regions: [
        {
          id: 'g1',
          bbox: [40, 80, 240, 180] as [number, number, number, number],
          text: '発見',
          score: 0.93,
          source: 'model' as const,
          detector_model_key: 'hibi_global',
          ocr_model_key: 'hibi_global',
        },
      ],
    };

    applyBatchLiveStageResult({
      ...baseOpts,
      event: {
        chunkNumber: 1,
        chunkCount: 1,
        imageIndex: 0,
        stage: 'detect',
        item: {
          index: 0,
          filename: 'p1.png',
          status: 'success',
          detect: emptyDetect,
          ocr: null,
          translation: null,
          segment: null,
          clean: null,
          errors: [],
        },
        hasCleaned: false,
        cleanedUrl: null,
        cleanedAbsoluteUrl: null,
      },
    });

    expect(useRegionEditorStore.getState().aioDetectionsByImage['img-1']).toEqual([]);

    applyBatchLiveStageResult({
      ...baseOpts,
      event: {
        chunkNumber: 1,
        chunkCount: 1,
        imageIndex: 0,
        stage: 'ocr',
        item: {
          index: 0,
          filename: 'p1.png',
          status: 'success',
          detect: emptyDetect,
          ocr: hibiOcr,
          translation: null,
          segment: null,
          clean: null,
          errors: [],
        },
        hasCleaned: false,
        cleanedUrl: null,
        cleanedAbsoluteUrl: null,
      },
    });

    const afterOcr = useRegionEditorStore.getState().aioDetectionsByImage['img-1'];
    expect(afterOcr).toHaveLength(1);
    expect(afterOcr?.[0]).toMatchObject({
      id: 'g1',
      bbox: [40, 80, 240, 180],
      recognizedText: '発見',
      ocrModelKey: 'hibi_global',
    });

    applyBatchLiveStageResult({
      ...baseOpts,
      event: {
        chunkNumber: 1,
        chunkCount: 1,
        imageIndex: 0,
        stage: 'translation',
        item: {
          index: 0,
          filename: 'p1.png',
          status: 'success',
          detect: emptyDetect,
          ocr: hibiOcr,
          translation: {
            regions: [
              {
                id: 'g1',
                source_text: '発見',
                translated_text: 'Descoberto',
                source: 'model',
                detector_model_key: 'hibi_global',
                ocr_model_key: 'hibi_global',
                translator_model_key: 'nllb',
              },
            ],
          },
          segment: null,
          clean: null,
          errors: [],
        },
        hasCleaned: false,
        cleanedUrl: null,
        cleanedAbsoluteUrl: null,
      },
    });

    expect(
      useRegionEditorStore.getState().aioDetectionsByImage['img-1']?.[0]?.translatedText,
    ).toBe('Descoberto');
  });
});
