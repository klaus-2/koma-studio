import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string): string => key,
    translateDynamic: (key: string): string => key,
  }),
}));

vi.mock('@/utils/page-source', () => ({
  materializePageForProcessing: vi.fn(async () => ({
    file: new File(['raw'], 'page-01.png', { type: 'image/png' }),
    width: 80,
    height: 120,
  })),
  releasePage: vi.fn(),
}));

const stageSpies = vi.hoisted(() => ({
  runDetectTextStage: vi.fn(),
  runRecognizeTextStage: vi.fn(),
  runGetTranslationsStage: vi.fn(),
  runCleanImageStage: vi.fn(),
  getAioStageReadiness: vi.fn(),
  ensureStageModelReadiness: vi.fn(),
}));

vi.mock('@/aio-stages', async () => {
  const actual = await vi.importActual<typeof import('@/aio-stages')>('@/aio-stages');
  return {
    ...actual,
    ...stageSpies,
  };
});

vi.mock('@/utils/translationAutoResolution', () => ({
  resolveTranslationStageExecutionKey: vi.fn(() => 'translator'),
}));

vi.mock('@/utils/detectTextRegions', () => ({
  normalizeManualRegions: vi.fn((regions: unknown) => regions),
}));

import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import { useAioManualStageExecutor } from '@/hooks/useAioManualStageExecutor';
import { DIRECT_IMAGES_CHAPTER_ID } from '@/pages/dashboard/lib/aio-chapters';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useLlmProvidersStore } from '@/pages/dashboard/stores/llm-providers-store';
import { useManualToolsStore } from '@/pages/dashboard/stores/manual-tools-store';
import { useRegionEditorStore } from '@/pages/dashboard/stores/region-editor-store';
import { useWorksStore } from '@/pages/dashboard/stores/works-store';
import type { LoadedImage } from '@/types/dashboard.types';
import { DEFAULT_LLM_REQUEST_SETTINGS } from '@/utils/customLlm';

const initialPipeline = useAioPipelineStore.getState();
const initialRegions = useRegionEditorStore.getState();
const initialManual = useManualToolsStore.getState();

const image = {
  id: 'img-1',
  file: { name: 'page-01.png', type: 'image/png', size: 3, lastModified: 0 },
  url: 'blob:test',
  width: 80,
  height: 120,
  rotation: 0,
  filters: {},
} as unknown as LoadedImage;

function args(overrides: Record<string, unknown> = {}) {
  return {
    activeId: 'img-1',
    processing: false,
    images: [image],
    aioAutoProcessedImageById: {},
    aioStageOptions: { detectText: [], recognizeText: [], segmentText: [] },
    aioStageSelection: { detectText: 'detector', recognizeText: 'ocr', getTranslations: 'translator', segmentText: 'segment', cleanImage: 'clean' },
    aioSrcLang: 'ja',
    aioTgtLang: 'pt',
    aioMaskDilation: 0,
    aioHdStrategy: 'auto',
    aioHdResizeLimit: 2048,
    aioHdCropMargin: 32,
    aioHdCropTriggerSize: 4096,
    gpuStages: {},
    localApiUrl: 'http://127.0.0.1:9000',
    minRegionSize: 4,
    renderDefaultStyle: {},
    modelEntries: {},
    selectedCustomOcrProfile: null,
    selectedCustomTranslationProfile: null,
    cleanViaAi: false,
    cleanAiModelKey: '',
    cleanAiInstructions: '',
    openModelManagerForStage: vi.fn(),
    getAioStageOption: vi.fn(() => null),
    parseApiError: vi.fn(async () => 'transport error'),
    getAioRegionsFromSnapshot: vi.fn(() => []),
    getAioManualImageEditState: vi.fn(() => ({ paintLayerDataUrl: null, wandMaskDataUrl: null })),
    completeManualStageForImage: vi.fn(),
    recordProcessedPages: vi.fn(),
    syncDiscordForTab: vi.fn(),
    setProcessing: vi.fn(),
    setProgress: vi.fn(),
    setStatusMessage: vi.fn(),
    applyDetectedGradientToStyle: vi.fn((_region, style) => style),
    getAbortSignal: vi.fn(() => null),
    onStageStart: vi.fn(),
    setRuntimeExecutionNotice: vi.fn(),
    ...overrides,
  } as unknown as Parameters<typeof useAioManualStageExecutor>[0];
}

function setProgress(currentIndex = 0, statusByStage: Record<string, string> = {}) {
  useAioPipelineStore.setState({
    aioManualProgressByImage: {
      'img-1': { currentIndex, unlockedMaxIndex: AIO_MANUAL_STAGE_ORDER.length - 1, statusByStage: statusByStage as never },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  stageSpies.getAioStageReadiness.mockReturnValue({ runnable: false, reason: 'not-ready' });
  stageSpies.ensureStageModelReadiness.mockReturnValue({ ready: true });
  useAioPipelineStore.setState(initialPipeline, true);
  useRegionEditorStore.setState(initialRegions, true);
  useManualToolsStore.setState(initialManual, true);
  useLlmProvidersStore.setState({
    llmSettings: DEFAULT_LLM_REQUEST_SETTINGS,
  });
  useWorksStore.setState({ works: [] });
  setProgress();
});

afterEach(() => {
  useAioPipelineStore.setState(initialPipeline, true);
  useRegionEditorStore.setState(initialRegions, true);
  useManualToolsStore.setState(initialManual, true);
});

describe('useAioManualStageExecutor characterization', () => {
  it('blocks without an active image', async () => {
    const a = args({ activeId: null });
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.setStatusMessage).toHaveBeenCalledWith('aioManual.selectImage');
  });

  it('blocks while processing', async () => {
    const a = args({ processing: true });
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.setProcessing).not.toHaveBeenCalled();
    expect(stageSpies.runDetectTextStage).not.toHaveBeenCalled();
  });

  it('blocks with prereqMissing when stage is not runnable and previous stage is incomplete', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: false, reason: 'no-regions' });
    setProgress(1, { detectText: 'pending', recognizeText: 'pending' });
    const a = args();
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.setStatusMessage).toHaveBeenCalledWith('aioManual.prereqMissing.recognizeText');
    expect(a.completeManualStageForImage).not.toHaveBeenCalled();
    expect(stageSpies.runRecognizeTextStage).not.toHaveBeenCalled();
  });

  it('auto-skips stage with no regions when previous manual stage already finished', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: false, reason: 'no-regions' });
    setProgress(1, { detectText: 'done', recognizeText: 'pending' });
    const a = args();
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.completeManualStageForImage).toHaveBeenCalledWith('img-1', 1, 'skipped');
    expect(a.setStatusMessage).toHaveBeenCalledWith('aioManual.stageSkippedNoRegions');
    expect(stageSpies.runRecognizeTextStage).not.toHaveBeenCalled();
  });

  it('dispatches detectText through the mocked stage service', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: true });
    stageSpies.runDetectTextStage.mockResolvedValue({ regions: [], downloads: [] });
    const regions = [{ id: 'r1', bbox: [0, 0, 10, 10] }];
    const a = args({ getAioRegionsFromSnapshot: vi.fn(() => regions) });
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(stageSpies.runDetectTextStage).toHaveBeenCalled();
    expect(a.setProcessing).toHaveBeenCalledWith(true);
    expect(a.setProcessing).toHaveBeenCalledWith(false);
  });

  it('passes the per-work enforced glossary to manual translation', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: true });
    stageSpies.ensureStageModelReadiness.mockReturnValue({
      ok: true,
      modelKey: 'translator',
      useCloud: false,
      useLlmSettings: false,
      customProfile: null,
    });
    const regions = [
      {
        id: 'r1',
        bbox: [0, 0, 10, 10],
        recognizedText: '先輩',
      },
    ];
    stageSpies.runGetTranslationsStage.mockResolvedValue({
      value: regions,
      notice: null,
    });
    useLlmProvidersStore.setState({
      llmSettings: {
        ...DEFAULT_LLM_REQUEST_SETTINGS,
        glossary: [
          { source: '先輩', target: 'senpai', never_translate: false, enforce: true },
        ],
      },
    });
    useWorksStore.setState({
      works: [
        {
          id: 'work-direct',
          name: 'One-shots',
          chapterLabels: [DIRECT_IMAGES_CHAPTER_ID],
          terms: [
            { source: '先輩', target: 'sunbae', never_translate: false, enforce: true },
            { source: '部長', target: 'manager', never_translate: true, enforce: true },
          ],
        },
      ],
    });
    setProgress(2, {
      detectText: 'done',
      recognizeText: 'done',
      getTranslations: 'pending',
    });
    const a = args({
      getAioRegionsFromSnapshot: vi.fn((stageKey: string) =>
        stageKey === 'recognizeText' ? regions : [],
      ),
    });
    const { result } = renderHook(() => useAioManualStageExecutor(a));

    await act(async () => { await result.current(); });

    expect(stageSpies.runGetTranslationsStage).toHaveBeenCalledWith(
      expect.objectContaining({
        llmSettings: null,
        glossary: [
          { source: '先輩', target: 'sunbae', never_translate: false, enforce: true },
          { source: '部長', target: 'manager', never_translate: true },
        ],
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('releases processing on transport error while preserving regions', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: true });
    stageSpies.runDetectTextStage.mockRejectedValue(new Error('transport down'));
    const regions = [{ id: 'r1', bbox: [0, 0, 10, 10] }];
    const a = args({ getAioRegionsFromSnapshot: vi.fn(() => regions) });
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.setProcessing).toHaveBeenCalledWith(false);
    expect(a.getAioRegionsFromSnapshot).toHaveBeenCalled();
  });

  it('handles cancellation without a fatal error', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: true });
    const controller = new AbortController();
    controller.abort();
    const a = args({ getAbortSignal: vi.fn(() => controller.signal) });
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.setProcessing).toHaveBeenCalledWith(false);
  });

  it('opens the model manager when stage readiness reports a refusal', async () => {
    stageSpies.getAioStageReadiness.mockReturnValue({ runnable: true });
    stageSpies.ensureStageModelReadiness.mockImplementation(
      (_args: unknown, sink: { openModelManagerForStage: (stage: string) => void }) => {
        sink.openModelManagerForStage('detectText');
        return null;
      },
    );
    const a = args();
    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => { await result.current(); });
    expect(a.openModelManagerForStage).toHaveBeenCalledWith('detectText');
    expect(a.setProcessing).toHaveBeenCalledWith(true);
    expect(a.setProcessing).toHaveBeenCalledWith(false);
  });

  it('runs recognizeText with empty detect regions when hibi_global is selected', async () => {
    const { getAioStageReadiness: realReadiness } = await vi.importActual<
      typeof import('@/aio-stages/upstreamRegions')
    >('@/aio-stages/upstreamRegions');
    stageSpies.getAioStageReadiness.mockImplementation(realReadiness);
    const discovered = {
      id: 'g1',
      bbox: [10, 20, 50, 40] as [number, number, number, number],
      score: 0.94,
      recognizedText: '発見',
      source: 'model' as const,
      ocrModelKey: 'hibi_global',
    };
    stageSpies.runRecognizeTextStage.mockResolvedValue({
      value: [discovered],
      notice: null,
    });
    setProgress(1, { detectText: 'done', recognizeText: 'pending' });
    const a = args({
      aioSrcLang: 'auto',
      aioStageSelection: {
        detectText: 'detector',
        recognizeText: 'hibi_global',
        getTranslations: 'translator',
        segmentText: 'segment',
        cleanImage: 'clean',
      },
      getAioRegionsFromSnapshot: vi.fn(() => []),
    });

    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => {
      await result.current();
    });

    expect(stageSpies.getAioStageReadiness).toHaveBeenCalledWith(
      'recognizeText',
      expect.objectContaining({ detectText: [] }),
      { ocrModelKey: 'hibi_global' },
    );
    expect(stageSpies.runRecognizeTextStage).toHaveBeenCalledWith(
      expect.objectContaining({
        modelKey: 'hibi_global',
        sourceLanguage: 'auto',
        regions: [],
        minRegionSize: 4,
        bypassCache: false,
      }),
      expect.any(Object),
      expect.any(Object),
    );
    expect(a.completeManualStageForImage).toHaveBeenCalledWith('img-1', 1, 'done');
  });

  it('preserves bypassCache on hibi_global recognizeText rerun', async () => {
    const { getAioStageReadiness: realReadiness } = await vi.importActual<
      typeof import('@/aio-stages/upstreamRegions')
    >('@/aio-stages/upstreamRegions');
    stageSpies.getAioStageReadiness.mockImplementation(realReadiness);
    stageSpies.runRecognizeTextStage.mockResolvedValue({
      value: [],
      notice: null,
    });
    setProgress(1, { detectText: 'done', recognizeText: 'done' });
    const a = args({
      aioSrcLang: 'auto',
      aioStageSelection: {
        detectText: 'detector',
        recognizeText: 'hibi_global',
        getTranslations: 'translator',
        segmentText: 'segment',
        cleanImage: 'clean',
      },
      getAioRegionsFromSnapshot: vi.fn(() => []),
    });

    const { result } = renderHook(() => useAioManualStageExecutor(a));
    await act(async () => {
      await result.current();
    });

    expect(stageSpies.runRecognizeTextStage).toHaveBeenCalledWith(
      expect.objectContaining({
        modelKey: 'hibi_global',
        bypassCache: true,
      }),
      expect.any(Object),
      expect.any(Object),
    );
  });
});
