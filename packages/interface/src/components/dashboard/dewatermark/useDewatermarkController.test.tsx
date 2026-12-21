import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  estimateDewatermarkMock,
  applyDewatermarkMock,
  deleteDewatermarkTemplateMock,
} = vi.hoisted(() => ({
  estimateDewatermarkMock: vi.fn(),
  applyDewatermarkMock: vi.fn(),
  deleteDewatermarkTemplateMock: vi.fn(),
}));

vi.mock('./dewatermarkApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dewatermarkApi')>();
  return {
    ...actual,
    estimateDewatermark: estimateDewatermarkMock,
    applyDewatermark: applyDewatermarkMock,
    deleteDewatermarkTemplate: deleteDewatermarkTemplateMock,
  };
});

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { useImageCollectionStore } from '@/pages/dashboard/stores/image-collection-store';
import { useCleanerStore } from '@/pages/dashboard/stores/cleaner-store';
import { useManualToolsStore } from '@/pages/dashboard/stores/manual-tools-store';
import { createDirectPageFile } from '@/utils/page-source';
import type { LoadedImage } from '@/types/dashboard.types';
import { useDewatermarkController } from './useDewatermarkController';
import type { DewatermarkWorkspaceProps } from './dewatermarkTypes';

const DEFAULT_FILTERS = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  sharpen: 0,
  levels: { black: 0, white: 255, gamma: 1 },
  grayscale: false,
  inverted: false,
};

const makeLoadedImage = (id: string, name: string, url: string): LoadedImage => ({
  id,
  file: createDirectPageFile(new File(['img'], name, { type: 'image/png' })),
  url,
  thumbnailUrl: url,
  width: 200,
  height: 300,
  rotation: 0,
  filters: DEFAULT_FILTERS,
});

const ESTIMATE_RESPONSE = {
  templateId: 'tpl-1',
  bbox: { x: 10, y: 10, width: 80, height: 40 },
  sampleCount: 2,
  referenceWidth: 200,
  referenceHeight: 300,
  coverageRatio: 0.2,
  meanAlpha: 0.35,
  maxAlpha: 0.7,
  confidence: 0.85,
  alphaPreviewDataUrl: 'data:image/png;base64,AA==',
  colorPreviewDataUrl: 'data:image/png;base64,AA==',
  offsets: [
    { pageIndex: 0, dx: 0, dy: 0, score: 1 },
    { pageIndex: 1, dx: 0, dy: 0, score: 1 },
  ],
  warnings: ['low_sample_count'],
};

const wrapper = ({ children }: { children: ReactNode }) => <I18nProvider>{children}</I18nProvider>;

let objectUrlCounter = 0;
let createUrlSpy: ReturnType<typeof vi.spyOn>;
let revokeUrlSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => setDesktopBridgeProvider({ desktop: null }));

beforeEach(() => {
  objectUrlCounter = 0;
  createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    objectUrlCounter += 1;
    return `blob:test-${objectUrlCounter}`;
  });
  revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  estimateDewatermarkMock.mockResolvedValue(ESTIMATE_RESPONSE);
  applyDewatermarkMock.mockResolvedValue({
    blob: new Blob(['clean'], { type: 'image/png' }),
    offsetX: 0,
    offsetY: 0,
    matchScore: 0.95,
  });
  deleteDewatermarkTemplateMock.mockResolvedValue(undefined);
});

afterEach(() => {
  createUrlSpy.mockRestore();
  revokeUrlSpy.mockRestore();
  estimateDewatermarkMock.mockReset();
  applyDewatermarkMock.mockReset();
  deleteDewatermarkTemplateMock.mockReset();
  useImageCollectionStore.getState().setImages([]);
  useCleanerStore.getState().clearCleanerPerImageMaps();
  useManualToolsStore.getState().setAioManualImageEditsByImage({});
});

describe('useDewatermarkController', () => {
  it('does not commit partial results or downloads when batch apply is cancelled mid-loop', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    const registerDownloads = vi.fn();
    const recordProcessedPages = vi.fn();

    let resolveSecond: (() => void) | null = null;
    let callCount = 0;
    applyDewatermarkMock.mockImplementation(
      async (_page: unknown, _tid: unknown, _settings: unknown, _fmt: unknown, _q: unknown, signal?: AbortSignal) => {
        callCount += 1;
        if (callCount === 2) {
          await new Promise<void>((resolve) => {
            resolveSecond = resolve;
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return {
          blob: new Blob(['clean'], { type: 'image/png' }),
          offsetX: 0,
          offsetY: 0,
          matchScore: 1,
        };
      },
    );

    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 90,
      processing: false,
      progress: 0,
      setProcessing: vi.fn(),
      setProgress: vi.fn(),
      setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: vi.fn(() => true),
      registerDownloads,
      recordProcessedPages,
      triggerBlobDownload: vi.fn(),
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });

    await act(async () => {
      await result.current.handleEstimate();
    });

    callCount = 0;
    let batchPromise: Promise<void> = Promise.resolve();
    act(() => {
      batchPromise = result.current.handleApplyBatch();
    });

    await vi.waitFor(() => {
      expect(callCount).toBe(2);
    });

    act(() => {
      result.current.handleCancel();
      resolveSecond?.();
    });

    await act(async () => {
      await batchPromise;
    });

    expect(result.current.results).toHaveLength(0);
    expect(registerDownloads).not.toHaveBeenCalled();
    expect(recordProcessedPages).not.toHaveBeenCalled();
  });

  it('revokes replaced blob URLs and resets template on send to workspace', async () => {
    const pages = [
      makeLoadedImage('p1', '表紙.png', 'blob:orig-1'),
      makeLoadedImage('p2', '裏表紙.png', 'blob:orig-2'),
    ];
    useImageCollectionStore.getState().setImages(pages);

    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 90,
      processing: false,
      progress: 0,
      setProcessing: vi.fn(),
      setProgress: vi.fn(),
      setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: vi.fn(() => true),
      registerDownloads: vi.fn(),
      recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });

    await act(async () => {
      await result.current.handleEstimate();
    });
    await act(async () => {
      await result.current.handleApplyBatch();
    });

    expect(result.current.results.map((entry) => entry.name)).toEqual([
      'page-clean.png',
      'page-clean-2.png',
    ]);

    act(() => {
      result.current.handleSendToWorkspace();
    });

    expect(result.current.estimate).toBeNull();
    expect(deleteDewatermarkTemplateMock).toHaveBeenCalledWith('tpl-1');
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:orig-1');
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:orig-2');
    expect(useImageCollectionStore.getState().images.map((img) => img.file.name)).toEqual([
      'page-clean.png',
      'page-clean-2.png',
    ]);
  });

  it('drops cleaner bases for replaced pages and keeps untouched pages', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    useImageCollectionStore.getState().setImages(pages);
    useCleanerStore.getState().setCleanerProcessedBaseByImage({
      p1: 'data:image/png;base64,old',
      keep: 'data:image/png;base64,keep',
    });

    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 90,
      processing: false,
      progress: 0,
      setProcessing: vi.fn(),
      setProgress: vi.fn(),
      setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: vi.fn(() => true),
      registerDownloads: vi.fn(),
      recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    await act(async () => {
      await result.current.handleEstimate();
    });
    await act(async () => {
      await result.current.handleApplyBatch();
    });
    act(() => {
      result.current.handleSendToWorkspace();
    });

    expect(useCleanerStore.getState().cleanerProcessedBaseByImage).toEqual({
      keep: 'data:image/png;base64,keep',
    });
  });

  it('drops AIO manual edits for replaced pages and keeps untouched pages', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    useImageCollectionStore.getState().setImages(pages);
    useManualToolsStore.getState().setAioManualImageEditsByImage({
      p1: {
        paintLayerDataUrl: null,
        baseImageDataUrl: 'data:image/png;base64,old',
        wandMaskDataUrl: null,
        segmentBrushDataUrl: null,
      },
      keep: {
        paintLayerDataUrl: null,
        baseImageDataUrl: 'data:image/png;base64,keep',
        wandMaskDataUrl: null,
        segmentBrushDataUrl: null,
      },
    });

    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 90,
      processing: false,
      progress: 0,
      setProcessing: vi.fn(),
      setProgress: vi.fn(),
      setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: vi.fn(() => true),
      registerDownloads: vi.fn(),
      recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    await act(async () => {
      await result.current.handleEstimate();
    });
    await act(async () => {
      await result.current.handleApplyBatch();
    });
    act(() => {
      result.current.handleSendToWorkspace();
    });

    expect(useManualToolsStore.getState().aioManualImageEditsByImage).toEqual({
      keep: {
        paintLayerDataUrl: null,
        baseImageDataUrl: 'data:image/png;base64,keep',
        wandMaskDataUrl: null,
        segmentBrushDataUrl: null,
      },
    });
  });

  it('fires only a single debounced preview request after estimate completes', async () => {
    vi.useFakeTimers();
    try {
      const pages = [
        makeLoadedImage('p1', '01.png', 'blob:orig-1'),
        makeLoadedImage('p2', '02.png', 'blob:orig-2'),
      ];
      const props: DewatermarkWorkspaceProps = {
        images: pages,
        outputType: 'png',
        outputQuality: 90,
        processing: false,
        progress: 0,
        setProcessing: vi.fn(),
        setProgress: vi.fn(),
        setStatusMessage: vi.fn(),
        ensureVerifiedEmailOrNotify: vi.fn(() => true),
        registerDownloads: vi.fn(),
        recordProcessedPages: vi.fn(),
        triggerBlobDownload: vi.fn(),
      };

      const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
      await act(async () => {
        await result.current.handleEstimate();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(applyDewatermarkMock).toHaveBeenCalledTimes(1);
      expect(result.current.previewImageId).toBe('p1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a manual sample selection after the user drops below two pages', () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
      makeLoadedImage('p3', '03.png', 'blob:orig-3'),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 90,
      processing: false,
      progress: 0,
      setProcessing: vi.fn(),
      setProgress: vi.fn(),
      setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: vi.fn(() => true),
      registerDownloads: vi.fn(),
      recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });

    act(() => {
      result.current.toggleSampleId('p3');
    });
    expect(result.current.selectedSampleIds).toEqual(['p1', 'p2']);

    act(() => {
      result.current.toggleSampleId('p2');
    });
    expect(result.current.selectedSampleIds).toEqual(['p1']);
  });

  it('selects every page up to the backend sample limit', () => {
    const pages = Array.from({ length: 21 }, (_, index) =>
      makeLoadedImage(`p${index + 1}`, `${index + 1}.png`, `blob:orig-${index + 1}`),
    );
    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 90,
      processing: false,
      progress: 0,
      setProcessing: vi.fn(),
      setProgress: vi.fn(),
      setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: vi.fn(() => true),
      registerDownloads: vi.fn(),
      recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    expect(result.current.selectedSampleIds).toHaveLength(20);
    act(() => {
      result.current.selectAllSamples();
    });
    expect(result.current.selectedSampleIds).toHaveLength(21);
  });
});
