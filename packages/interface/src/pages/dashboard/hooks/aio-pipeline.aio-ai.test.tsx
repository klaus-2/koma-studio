import { act, renderHook } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as dewatermark from '@/components/dashboard/dewatermark/dewatermarkApi';
import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { ensureStageModelReadiness } from '@/aio-stages';
import { useAioAiPipelineExecution } from '@/pages/dashboard/hooks/aio-pipeline.aio-ai';
import type { UseAioPipelineExecutionArgs } from '@/pages/dashboard/hooks/aio-pipeline.execution.types';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useAioStageTimingStore } from '@/pages/dashboard/stores/aio-stage-timing-store';
import { useImageCollectionStore } from '@/pages/dashboard/stores/image-collection-store';
import { useStatusStore } from '@/pages/dashboard/stores/status-store';
import { useUiShellStore } from '@/pages/dashboard/stores/ui-shell-store';
import type { LoadedImage } from '@/types/dashboard.types';
import { readBlobBytes } from '@/utils/blob-bytes';
import { DEFAULT_AIO_AI_OPTIONS } from '@/utils/imageEditModelConfig';
import { createDirectPageFile } from '@/utils/page-source';

const {
  mockProcessSingleAioAiImage,
  mockPublishBatchError,
  mockPublishBatchIdle,
  mockShowDesktopNotification,
} = vi.hoisted(() => ({
  mockProcessSingleAioAiImage: vi.fn(),
  mockPublishBatchError: vi.fn(),
  mockPublishBatchIdle: vi.fn(),
  mockShowDesktopNotification: vi.fn(),
}));

vi.mock('@/hooks/useAioAiImageProcessor', () => ({
  useAioAiImageProcessor: () => mockProcessSingleAioAiImage,
}));

vi.mock('@/aio-stages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/aio-stages')>();
  return {
    ...actual,
    resolveAioCleanAiReadiness: vi.fn(() => ({
      ok: true,
      modelKey: 'local_image_edit:flux2_klein_4b_gguf_q2',
      localModelId: 'flux2_klein_4b_gguf_q2',
      customProfile: null,
    })),
    ensureStageModelReadiness: vi.fn(() => ({
      useCloud: false,
      useLlmSettings: false,
    })),
  };
});

vi.mock('@/pages/dashboard/lib/desktop-batch-bus', () => ({
  publishBatchRunning: vi.fn(),
  publishBatchIdle: mockPublishBatchIdle,
  publishBatchError: mockPublishBatchError,
}));

vi.mock('@/pages/dashboard/lib/desktop-notifications', () => ({
  showDesktopNotification: mockShowDesktopNotification,
}));

const makeImage = (index: number): LoadedImage => ({
  id: `img-${index}`,
  file: createDirectPageFile(
    new File([`page-${index}`], `page-${index}.png`, { type: 'image/png' }),
  ),
  url: `data:image/png;base64,AA${index}`,
  width: 40,
  height: 30,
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

const createArgs = (): UseAioPipelineExecutionArgs =>
  ({
    localApiUrl: 'http://127.0.0.1:8765',
    cleanCustomProfiles: [],
    modelEntries: {},
    selectedCustomOcrProfile: null,
    selectedCustomTranslationProfile: null,
    ensureVerifiedEmailOrNotify: () => true,
    openModelManagerForStage: vi.fn(),
    getAioStageOption: vi.fn(() => undefined),
    refreshSession: vi.fn(async () => null),
    getAuthToken: vi.fn(() => null),
    beginAioExecution: vi.fn(() => {
      const controller = new AbortController();
      useAioPipelineStore.setState({ aioAbortController: controller });
      return controller;
    }),
    updateAioExecutionStage: vi.fn(),
    setAioManualImageEditsByImage: vi.fn(),
    setAioManualHealingBusyByImage: vi.fn(),
    setAioDownloadItems: vi.fn(),
    buildAioImageSnapshotIndexMap: vi.fn(() => ({})),
    recordProcessedPages: vi.fn(async () => undefined),
    emitProcessStartWebhook: vi.fn(async () => undefined),
    emitProcessCompleteWebhook: vi.fn(async () => undefined),
    emitProcessErrorWebhook: vi.fn(async () => undefined),
    syncDiscordForTab: vi.fn(async () => undefined),
  }) as unknown as UseAioPipelineExecutionArgs;

describe('useAioAiPipelineExecution', () => {
  beforeAll(() => {
    setDesktopBridgeProvider({ desktop: null });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useUiShellStore.setState({ processing: false, progress: 0, dewatermarkBeforeAio: false });
    useStatusStore.setState({
      statusMessage: '',
      statusMessageTone: 'info',
      runtimeExecutionNotice: null,
    });
    useAioPipelineStore.setState({
      aioAbortController: null,
      aioBackendRestarting: false,
      aioAiModelKey: 'local_image_edit:flux2_klein_4b_gguf_q2',
      aioAiOptions: { ...DEFAULT_AIO_AI_OPTIONS, executionMode: 'direct' },
      aioPipelineSnapshots: [],
      aioPipelineSnapshotIndex: -1,
      aioAutoHistoryAvailable: false,
    });
    useImageCollectionStore.setState({ images: [makeImage(1)] });
  });

  it('does not send a lone page to AIO AI or discard history when automatic removal needs review', async () => {
    useUiShellStore.setState({ dewatermarkBeforeAio: true });
    useAioPipelineStore.setState({ aioAutoHistoryAvailable: true });
    const { result } = renderHook(() => useAioAiPipelineExecution(createArgs()), { wrapper: I18nProvider });
    await act(async () => { await result.current.processAioAi(); });
    expect(useStatusStore.getState().statusMessage).toContain('Select areas manually');
    expect(mockProcessSingleAioAiImage).not.toHaveBeenCalled();
    expect(useAioPipelineStore.getState().aioAutoHistoryAvailable).toBe(true);
    expect(useAioPipelineStore.getState().aioAbortController).toBeNull();
  });

  it('hands the restored files to AIO AI in order before the first image is processed', async () => {
    useImageCollectionStore.setState({ images: [makeImage(1), makeImage(2)] });
    useUiShellStore.setState({ dewatermarkBeforeAio: true });
    const received: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:' + crypto.randomUUID());
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    vi.spyOn(dewatermark, 'estimateDewatermark').mockResolvedValue({
      templateId: 'logo', bbox: { x: 2, y: 3, width: 10, height: 8 }, sampleCount: 2,
      referenceWidth: 40, referenceHeight: 30, coverageRatio: 0.3, meanAlpha: 0.3,
      maxAlpha: 0.5, confidence: 0.6, alphaPreviewDataUrl: '', colorPreviewDataUrl: '',
      offsets: [], skippedPages: [], warnings: [],
    });
    vi.spyOn(dewatermark, 'deleteDewatermarkTemplate').mockResolvedValue();
    vi.spyOn(dewatermark, 'applyDewatermark').mockImplementation(async ({ name }) => ({
      blob: new Blob(['restored-' + name], { type: 'image/png' }),
      status: 'cleaned', matches: 1, offsetX: 0, offsetY: 0, matchScore: 0.9,
    }));
    const processPage = async (page: LoadedImage, index: number) => {
      expect(dewatermark.applyDewatermark).toHaveBeenCalledTimes(2);
      expect(page).toBe(useImageCollectionStore.getState().images[index]);
      const blob = await page.file.toBlob();
      received.push(new TextDecoder().decode(await readBlobBytes(blob)));
      return {
        imageId: page.id, download: { sourceImageId: page.id, fileName: page.file.name, blob },
        modelUsed: 'local_image_edit:flux2_klein_4b_gguf_q2', segments: 1, skipped: false,
        nextPageContext: '', executionNotices: [],
      };
    };
    mockProcessSingleAioAiImage.mockImplementationOnce(processPage).mockImplementationOnce(processPage);
    try {
      const { result } = renderHook(() => useAioAiPipelineExecution(createArgs()), { wrapper: I18nProvider });
      await act(async () => { await result.current.processAioAi(); });
      expect(received).toEqual(['restored-page-1.png', 'restored-page-2.png']);
      expect(useUiShellStore.getState().dewatermarkBeforeAio).toBe(false);
      expect(dewatermark.deleteDewatermarkTemplate).toHaveBeenCalledWith('logo');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('surfaces the failure reason with error tone when all pages fail and sets local provider kind', async () => {
    mockProcessSingleAioAiImage.mockRejectedValueOnce(
      new Error('Failed to load local model FLUX.2 Klein 4B (GGUF Q2_K): KeyError: None'),
    );

    const { result } = renderHook(() => useAioAiPipelineExecution(createArgs()), {
      wrapper: I18nProvider,
    });

    await act(async () => {
      await result.current.processAioAi();
    });

    const status = useStatusStore.getState();
    expect(status.statusMessageTone).toBe('error');
    expect(status.statusMessage).toContain('0 processed, 0 skipped, 1 failed');
    expect(status.statusMessage).toContain(
      'page-1.png: Failed to load local model FLUX.2 Klein 4B (GGUF Q2_K): KeyError: None',
    );
    expect(useAioStageTimingStore.getState().providerKind).toBe('local');
    expect(mockPublishBatchError).toHaveBeenCalledWith(1);
    expect(mockPublishBatchIdle).not.toHaveBeenCalled();
    expect(useAioPipelineStore.getState().aioAutoHistoryAvailable).toBe(false);
    expect(mockShowDesktopNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('page-1.png:'),
      }),
    );
  });

  it('uses warning tone and publishes idle when some pages succeed and one fails', async () => {
    useImageCollectionStore.setState({ images: [makeImage(1), makeImage(2)] });
    mockProcessSingleAioAiImage
      .mockResolvedValueOnce({
        imageId: 'img-1',
        download: {
          fileName: 'koma-studio-aio-ai-page-1.png',
          blob: new Blob(['ok'], { type: 'image/png' }),
          sourceImageId: 'img-1',
        },
        modelUsed: 'local_image_edit:flux2_klein_4b_gguf_q2',
        segments: 1,
        skipped: false,
        nextPageContext: '',
        executionNotices: [],
      })
      .mockRejectedValueOnce(new Error('CUDA out of memory during inference'));

    const { result } = renderHook(() => useAioAiPipelineExecution(createArgs()), {
      wrapper: I18nProvider,
    });

    await act(async () => {
      await result.current.processAioAi();
    });

    const status = useStatusStore.getState();
    expect(status.statusMessageTone).toBe('warning');
    expect(status.statusMessage).toContain('1 processed, 0 skipped, 1 failed');
    expect(status.statusMessage).toContain(
      'page-2.png: CUDA out of memory during inference',
    );
    expect(mockPublishBatchIdle).toHaveBeenCalledWith(2, 2);
    expect(mockPublishBatchError).not.toHaveBeenCalled();
    expect(useAioPipelineStore.getState().aioAutoHistoryAvailable).toBe(true);
  });

  it('ignores a second processAioAi while refreshSession is still pending', async () => {
    useAioPipelineStore.setState({
      aioAiOptions: { ...DEFAULT_AIO_AI_OPTIONS, executionMode: 'script_guided' },
    });
    vi.mocked(ensureStageModelReadiness).mockReturnValue({
      ok: true,
      modelKey: 'cloud-ocr',
      useCloud: true,
      useLlmSettings: false,
      customProfile: null,
    });
    let releaseSession: (token: string) => void = () => undefined;
    const refreshSession = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseSession = resolve;
        }),
    );
    const beginAioExecution = vi.fn(() => {
      const controller = new AbortController();
      useAioPipelineStore.setState({ aioAbortController: controller });
      return controller;
    });
    const args = {
      ...createArgs(),
      refreshSession,
      beginAioExecution,
      getAuthToken: vi.fn(() => 'token'),
    };
    mockProcessSingleAioAiImage.mockImplementation(
      () => new Promise<never>(() => undefined),
    );

    const { result } = renderHook(() => useAioAiPipelineExecution(args), {
      wrapper: I18nProvider,
    });

    let second: Promise<void> = Promise.resolve();
    act(() => {
      void result.current.processAioAi();
      second = result.current.processAioAi();
    });
    await act(async () => {
      await second;
    });

    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(beginAioExecution).not.toHaveBeenCalled();

    await act(async () => {
      releaseSession('token');
      await Promise.resolve();
    });

    expect(beginAioExecution).toHaveBeenCalledTimes(1);
    expect(useAioPipelineStore.getState().aioAbortController).not.toBeNull();
    expect(useUiShellStore.getState().processing).toBe(true);
    vi.mocked(ensureStageModelReadiness).mockReturnValue({
      ok: true,
      modelKey: 'local_image_edit:flux2_klein_4b_gguf_q2',
      useCloud: false,
      useLlmSettings: false,
      customProfile: null,
    });
  });

  it('resets startingRef when refreshSession returns null so a later run can start', async () => {
    useAioPipelineStore.setState({
      aioAiOptions: { ...DEFAULT_AIO_AI_OPTIONS, executionMode: 'script_guided' },
    });
    vi.mocked(ensureStageModelReadiness).mockReturnValue({
      ok: true,
      modelKey: 'cloud-ocr',
      useCloud: true,
      useLlmSettings: false,
      customProfile: null,
    });
    const refreshSession = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('recovered-token');
    const beginAioExecution = vi.fn(() => {
      const controller = new AbortController();
      useAioPipelineStore.setState({ aioAbortController: controller });
      return controller;
    });
    const args = {
      ...createArgs(),
      refreshSession,
      beginAioExecution,
      getAuthToken: vi.fn(() => null),
    };
    mockProcessSingleAioAiImage.mockImplementation(
      () => new Promise<never>(() => undefined),
    );

    const { result } = renderHook(() => useAioAiPipelineExecution(args), {
      wrapper: I18nProvider,
    });

    await act(async () => {
      await result.current.processAioAi();
    });
    expect(beginAioExecution).not.toHaveBeenCalled();

    act(() => {
      void result.current.processAioAi();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(beginAioExecution).toHaveBeenCalledTimes(1);
    vi.mocked(ensureStageModelReadiness).mockReturnValue({
      ok: true,
      modelKey: 'local_image_edit:flux2_klein_4b_gguf_q2',
      useCloud: false,
      useLlmSettings: false,
      customProfile: null,
    });
  });
});
