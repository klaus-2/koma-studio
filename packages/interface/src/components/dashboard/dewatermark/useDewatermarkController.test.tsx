import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  estimateDewatermarkMock,
  applyDewatermarkMock,
  deleteDewatermarkTemplateMock,
  cleanerMock,
  qwenMock,
  locateMock,
  composeBoxRepairMock,
} = vi.hoisted(() => ({
  estimateDewatermarkMock: vi.fn(),
  applyDewatermarkMock: vi.fn(),
  deleteDewatermarkTemplateMock: vi.fn(),
  cleanerMock: vi.fn(),
  qwenMock: vi.fn(),
  locateMock: vi.fn(),
  composeBoxRepairMock: vi.fn(),
}));

vi.mock('./dewatermarkRepair', () => ({ composeBoxRepair: composeBoxRepairMock }));

vi.mock('./dewatermarkApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dewatermarkApi')>();
  return {
    ...actual,
    estimateDewatermark: estimateDewatermarkMock,
    applyDewatermark: applyDewatermarkMock,
    deleteDewatermarkTemplate: deleteDewatermarkTemplateMock,
    repairDewatermarkWithQwen: qwenMock,
    inpaintDewatermarkBoxes: cleanerMock,
    locateDewatermarkAreas: locateMock,
  };
});

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { useDashboardImageCollection } from '@/pages/dashboard/hooks/image-collection';
import { useExportStore } from '@/pages/dashboard/stores/export-store';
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
  skippedPages: [],
  warnings: ['low_sample_count'],
};

const APPLY_OK = {
  blob: new Blob(['clean'], { type: 'image/png' }),
  status: 'cleaned' as const,
  matches: 1,
  offsetX: 0,
  offsetY: 0,
  matchScore: 0.95,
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
  applyDewatermarkMock.mockResolvedValue(APPLY_OK);
  deleteDewatermarkTemplateMock.mockResolvedValue(undefined);
});

afterEach(() => {
  createUrlSpy.mockRestore();
  revokeUrlSpy.mockRestore();
  estimateDewatermarkMock.mockReset();
  applyDewatermarkMock.mockReset();
  deleteDewatermarkTemplateMock.mockReset();
  qwenMock.mockReset();
  cleanerMock.mockReset();
  locateMock.mockReset();
  composeBoxRepairMock.mockReset();
  useImageCollectionStore.getState().setImages([]);
  useExportStore.getState().setDownloadItems([]);
  useExportStore.getState().setLastActionScope(null);
  useCleanerStore.getState().clearCleanerPerImageMaps();
  useManualToolsStore.getState().setAioManualImageEditsByImage({});
});

describe('useDewatermarkController', () => {
  it('never pairs a newly selected page with the previous page URL while loading', async () => {
    const pages = [
      makeLoadedImage('p1', 'strip.png', 'blob:strip'),
      makeLoadedImage('p2', 'square.png', ''),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages,
      outputType: 'png',
      outputQuality: 0.9,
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
    expect(result.current.activeImageUrl).toBe('blob:strip');
    act(() => result.current.setActiveImageId('p2'));
    expect(result.current.activeImageId).toBe('p2');
    expect(result.current.activeImageUrl).toBeNull();
    await vi.waitFor(() => expect(result.current.activeImageUrl).toBe('blob:test-1'));
    act(() => result.current.setActiveImageId('p1'));
    expect(result.current.activeImageUrl).toBe('blob:strip');
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:test-1');
  });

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
          status: 'cleaned',
          matches: 1,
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

  it('revokes replaced blob URLs and keeps the template on send to workspace', async () => {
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

    expect(result.current.estimate?.templateId).toBe('tpl-1');
    expect(deleteDewatermarkTemplateMock).not.toHaveBeenCalled();
    expect(result.current.results).toHaveLength(0);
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
      act(() => result.current.setAlignment('manual'));
      expect(result.current.previewUrl).toBeNull();
      expect(result.current.previewStatus).toBe('skipped');
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(applyDewatermarkMock).toHaveBeenCalledTimes(1);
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

  it.each([21, 99, 100])('uses hand-picked samples or all %i pages without cutting off late references', async (count) => {
    const pages = Array.from({ length: count }, (_, index) =>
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
    expect(result.current.selectedSampleIds).toEqual([]);
    const area = { x: 4, y: 6, width: 20, height: 12 };
    const finalId = 'p' + count;
    act(() => {
      result.current.addBox(finalId, area);
      result.current.addBox('p1', area);
    });
    expect(result.current.selectedSampleIdSet).toEqual(new Set(['p1', finalId]));
    await act(async () => { await result.current.handleEstimate(); });
    expect(result.current.estimateSampleIds).toEqual(['p1', finalId]);
    act(() => result.current.selectAllSamples());
    expect(result.current.selectedSampleIds).toEqual(pages.map((page) => page.id));
    await act(async () => { await result.current.handleEstimate(); });
    expect(result.current.estimateSampleIds).toHaveLength(count);
    expect(result.current.estimateSampleIds.slice(0, 2)).toEqual(['p1', finalId]);
    expect(estimateDewatermarkMock.mock.calls[1]?.[0]).toHaveLength(count);
    act(() => result.current.clearSamples());
    expect(result.current.selectedSampleIds).toEqual([]);
    expect(result.current.totalBoxCount).toBe(2);
    act(() => {
      result.current.toggleSampleId('p2');
      result.current.toggleSampleId(finalId);
    });
    await act(async () => { await result.current.handleEstimate(); });
    expect(result.current.estimateSampleIds).toEqual([finalId, 'p2']);
    expect(estimateDewatermarkMock.mock.calls[2]?.[1].boxes).toEqual([{ pageIndex: 0, ...area }]);
  });

  it('sends boxed pages first and only replaces cleaned pages', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
      makeLoadedImage('p3', '03.png', 'blob:orig-3'),
    ];
    useImageCollectionStore.getState().setImages(pages);
    const downloads = useExportStore.getState();
    downloads.setDownloadItems(pages.map((page) => ({
      name: page.file.name,
      scope: 'aio',
      blob: new Blob(['previous']),
      sourceImageId: page.id,
      previewUrl: 'blob:previous-' + page.id,
    })));
    const collection = renderHook(() => useDashboardImageCollection({
      setDownloadItems: downloads.setDownloadItems,
      setLastActionScope: downloads.setLastActionScope,
      invalidateAioPipelineHistory: vi.fn(),
      setAioDetectionsByImage: vi.fn(),
      setAioSelectedRegionByImage: vi.fn(),
      setCleanerDetectionsByImage: vi.fn(),
      setCleanerSelectedRegionByImage: vi.fn(),
      setCleanerProcessedBaseByImage: vi.fn(),
      setCleanerRunMetaByImage: vi.fn(),
      setCleanerManualImageEditsByImage: vi.fn(),
      setCleanerHealingBusyByImage: vi.fn(),
      setTranslatorDetectionsByImage: vi.fn(),
      setTranslatorSelectedRegionByImage: vi.fn(),
      setTranslatorRunMetaByImage: vi.fn(),
      setTranslatorProcessedBaseByImage: vi.fn(),
    }));
    const onSentToWorkspace = vi.fn();
    applyDewatermarkMock.mockImplementation(async (page: { name: string }) => ({
      ...APPLY_OK,
      status: page.name === '02.png' ? 'no_match' : 'cleaned',
      matches: page.name === '02.png' ? 0 : 1,
    }));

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
      registerDownloads: collection.result.current.registerDownloads,
      recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
      onSentToWorkspace,
    };

    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    act(() => {
      result.current.addBox('p3', { x: 4, y: 6, width: 20, height: 12 });
      result.current.addBox('p2', { x: 1, y: 2, width: 16, height: 10 });
    });

    await act(async () => {
      await result.current.handleEstimate();
    });

    expect(estimateDewatermarkMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        alignment: 'fixed',
        boxes: [
          { pageIndex: 0, x: 1, y: 2, width: 16, height: 10 },
          { pageIndex: 1, x: 4, y: 6, width: 20, height: 12 },
        ],
      }),
    );
    expect(result.current.estimateSampleIds.slice(0, 2)).toEqual(['p2', 'p3']);

    await act(async () => {
      await result.current.handleApplyBatch();
    });
    expect(result.current.statusByImageId.p2).toBe('no_match');
    expect(props.recordProcessedPages).toHaveBeenCalledWith(2);
    expect(result.current.needsReviewCount).toBe(1);
    expect(result.current.cleanedCount).toBe(2);
    expect(useExportStore.getState().downloadItems.filter((item) => item.scope === 'aio')).toHaveLength(3);

    act(() => {
      result.current.handleSendToWorkspace();
    });

    expect(onSentToWorkspace).toHaveBeenCalledWith(2);
    const retained = useExportStore.getState().downloadItems.filter((item) => item.scope === 'aio');
    expect(retained.map((item) => item.sourceImageId)).toEqual(['p2']);
    expect(revokeUrlSpy).not.toHaveBeenCalledWith('blob:previous-p2');
    expect(result.current.estimate?.templateId).toBe('tpl-1');
    expect(useImageCollectionStore.getState().images.map((img) => img.file.name)).toEqual([
      '01-clean.png',
      '02.png',
      '03-clean.png',
    ]);
  });

  it('can review and discard one Qwen result without replacing the original or other repairs', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages,
      initialAlignment: 'manual',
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
    const selection = { x: 8, y: 16, width: 80, height: 40 };
    const generated = new Blob(['local repair'], { type: 'image/png' });
    qwenMock.mockResolvedValue(generated);
    composeBoxRepairMock.mockResolvedValue(generated);
    act(() => {
      result.current.addBox('p1', selection);
      result.current.addBox('p2', selection);
    });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock).toHaveBeenCalledWith(expect.objectContaining({ name: '01.png' }), [selection], expect.any(AbortSignal), 42);
    expect(result.current.previewUrl).toBe('blob:test-1');
    expect(result.current.compareMode).toBe('split');
    expect(result.current.cleanedCount).toBe(1);
    expect(pages[0]?.url).toBe('blob:orig-1');
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock).toHaveBeenLastCalledWith(expect.objectContaining({ name: '01.png' }), [selection], expect.any(AbortSignal), 43);
    expect(result.current.cleanedCount).toBe(1);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:test-1');
    act(() => { result.current.setActiveImageId('p2'); });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(result.current.cleanedCount).toBe(2);
    act(() => { result.current.handleDiscardRepair(); });
    expect(result.current.cleanedCount).toBe(1);
    expect(result.current.results.map((item) => item.sourceImageId)).toEqual(['p1']);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:test-3');
    expect(props.registerDownloads).toHaveBeenLastCalledWith(
      [expect.objectContaining({ sourceImageId: 'p1' })], 'watermark', 'scope',
    );
    expect(props.recordProcessedPages).toHaveBeenCalledTimes(3);
  });

  it('reuses the latest page result for a second pass and keeps one undo without changing the chapter', async () => {
    const pages = Array.from({ length: 100 }, (_, index) => makeLoadedImage(String(index), index + '.png', 'blob:' + index));
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'anywhere', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 4, y: 17, width: 80, height: 40 };
    const textBox = { x: 6, y: 20, width: 50, height: 10 };
    const first = new Blob(['pass 1'], { type: 'image/png' });
    const second = new Blob(['pass 2'], { type: 'image/png' });
    qwenMock.mockResolvedValue(first);
    composeBoxRepairMock.mockResolvedValueOnce(first).mockResolvedValue(second);
    act(() => {
      for (const page of pages) result.current.addBox(page.id, area);
      result.current.protection.addBox('0', textBox);
    });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    act(() => result.current.setActiveImageId('99'));
    expect(result.current.previewUrl).toBeNull();
    act(() => result.current.setActiveImageId('0'));
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock).toHaveBeenCalledTimes(2);
    expect(qwenMock).toHaveBeenLastCalledWith({ name: '0.png', blob: first }, [area], expect.any(AbortSignal), 43);
    expect(composeBoxRepairMock).toHaveBeenLastCalledWith(first, first, [area], { source: first, boxes: [textBox] });
    expect(result.current.pendingByModel.qwen).toBe(99);
    expect(result.current.results[0]?.blob).toBe(second);
    act(() => result.current.handleUndoRepair());
    expect(result.current.results[0]?.blob).toBe(first);
    expect(result.current.results[0]?.undo).toBeUndefined();
    act(() => result.current.handleDiscardRepair());
    expect(result.current.results).toEqual([]);
    expect(result.current.pendingByModel.qwen).toBe(100);
    expect(result.current.protection.boxesByImage['0']).toEqual([textBox]);
    expect(result.current.activeImageUrl).toBe('blob:0');
    expect(props.recordProcessedPages).toHaveBeenCalledTimes(2);
    expect(props.registerDownloads).toHaveBeenLastCalledWith([], 'watermark', 'scope');
  });

  it('reviews matches from a full-page scan and resumes Qwen without repeating completed pages', async () => {
    const pages = ['p1', 'p2', 'p3', 'p4'].map((id) => makeLoadedImage(id, id + '.png', 'blob:' + id));
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'anywhere', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const first = { x: 4, y: 17, width: 80, height: 40 };
    const second = { x: 62, y: 200, width: 84, height: 41 };
    act(() => result.current.addBox('p1', first));
    await act(async () => { await result.current.handleEstimate(); });
    locateMock.mockResolvedValueOnce([{ ...first, x: 6 }]).mockResolvedValueOnce([first, second])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([second]);
    await act(async () => { await result.current.handleLocateAreas(); });
    expect(locateMock).toHaveBeenCalledTimes(4);
    expect(result.current.boxesByImage).toEqual({ p1: [first], p2: [first, second], p4: [second] });
    expect(result.current.batchIncludedIds).toEqual(['p1']);
    expect(qwenMock).not.toHaveBeenCalled();
    act(() => result.current.removeBox('p2', 0));
    act(() => result.current.toggleAllBoxedPages());
    const generated = new Blob(['local repair'], { type: 'image/png' });
    composeBoxRepairMock.mockResolvedValue(generated);
    qwenMock.mockResolvedValueOnce(generated).mockImplementationOnce(() => {
      result.current.handleCancel();
      return Promise.resolve(generated);
    });
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock).toHaveBeenCalledTimes(2);
    expect(qwenMock).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'p2.png' }), [second], expect.any(AbortSignal), 43);
    expect(result.current.results.map((entry) => entry.sourceImageId)).toEqual(['p1']);
    expect(result.current.pendingByModel.qwen).toBe(2);
    qwenMock.mockResolvedValue(generated);
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock.mock.calls.map((args) => args[0].name)).toEqual(['p1.png', 'p2.png', 'p2.png', 'p4.png']);
    expect(result.current.pendingByModel.qwen).toBe(0);
    expect(result.current.results.map((entry) => entry.sourceImageId)).toEqual(['p1', 'p2', 'p4']);
    expect(result.current.results.every((entry) => entry.repairSource === 'qwen')).toBe(true);
    expect(props.recordProcessedPages).toHaveBeenCalledTimes(3);
    act(() => result.current.addBox('p1', second));
    expect(result.current.pendingByModel.qwen).toBe(1);
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock).toHaveBeenCalledTimes(6);
    expect(result.current.pendingByModel.qwen).toBe(0);
    act(() => {
      result.current.toggleProtection();
      result.current.protection.addBox('p1', { x: 10, y: 26, width: 64, height: 14 });
    });
    expect(result.current.protecting).toBe(true);
    expect(result.current.pendingByModel.qwen).toBe(1);
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(composeBoxRepairMock).toHaveBeenLastCalledWith(generated, generated, [second], {
      source: expect.any(Blob), boxes: [{ x: 10, y: 26, width: 64, height: 14 }],
    });
    expect(result.current.protecting).toBe(false);
    expect(result.current.pendingByModel.qwen).toBe(0);
  });

  it('holds the previous edit out of exports until it is explicitly accepted or discarded', async () => {
    const page = makeLoadedImage('p1', 'face.png', 'blob:original');
    const props: DewatermarkWorkspaceProps = {
      images: [page], initialAlignment: 'manual', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(), onSentToWorkspace: vi.fn(),
    };
    useImageCollectionStore.getState().setImages([page]);
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    act(() => result.current.addBox('p1', { x: 8, y: 16, width: 80, height: 40 }));
    const previous = new File(['previous'], 'previous.png', { type: 'image/png' });
    composeBoxRepairMock.mockResolvedValue(previous);
    await act(async () => { await result.current.handleRepairPage(previous); });
    qwenMock.mockRejectedValue(new Error('Qwen failed'));
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(result.current.errorMessage).toBe('Qwen failed');
    expect(result.current.reviewPending).toBe(true);
    expect(result.current.results[0]).toMatchObject({ previousResult: true, repairSource: 'import', blob: previous });
    expect(result.current.cleanedCount).toBe(0);
    expect(result.current.statusByImageId.p1).toBeUndefined();
    expect(props.registerDownloads).toHaveBeenLastCalledWith([], 'watermark', 'scope');
    await act(async () => { await result.current.handleDownloadZip(); result.current.handleSendToWorkspace(); });
    expect(props.triggerBlobDownload).not.toHaveBeenCalled();
    expect(props.onSentToWorkspace).not.toHaveBeenCalled();
    expect(useImageCollectionStore.getState().images[0]).toBe(page);
    act(() => result.current.resolvePrevious('p1', true));
    expect(result.current.reviewPending).toBe(false);
    expect(result.current.cleanedCount).toBe(1);
    expect(props.registerDownloads).toHaveBeenLastCalledWith([expect.objectContaining({ blob: previous })], 'watermark', 'scope');
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    act(() => result.current.resolvePrevious('p1', false));
    expect(result.current.results).toEqual([]);
    expect(result.current.previewUrl).toBeNull();
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:test-1');
  });

  it('drops stale edits and aborts Qwen when a source file changes under its original id', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages,
      initialAlignment: 'manual',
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
    const { result, rerender } = renderHook(
      (params: DewatermarkWorkspaceProps) => useDewatermarkController(params),
      { wrapper, initialProps: props },
    );
    const box = { x: 8, y: 16, width: 80, height: 40 };
    act(() => {
      result.current.addBox('p1', box);
      result.current.addBox('p2', box);
    });
    const generated = new Blob(['repaired'], { type: 'image/png' });
    qwenMock.mockResolvedValue(generated);
    composeBoxRepairMock.mockResolvedValue(generated);
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    act(() => { result.current.setActiveImageId('p2'); });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    const thumbs = pages.map((page) => ({ ...page, thumbnailUrl: 'blob:thumb-' + page.id }));
    rerender({ ...props, images: thumbs });
    expect(result.current.cleanedCount).toBe(2);
    let finish: ((blob: Blob) => void) | undefined;
    const pending = new Promise<Blob>((resolve) => { finish = resolve; });
    const started = vi.fn<(signal: AbortSignal) => void>();
    qwenMock.mockImplementationOnce((_page: object, _boxes: object[], signal: AbortSignal) => {
      started(signal);
      return pending;
    });
    let request: Promise<void> | undefined;
    await act(async () => {
      request = result.current.handleRepairPage('qwen');
      await Promise.resolve();
    });
    expect(started).toHaveBeenCalledOnce();
    const updated = thumbs.map((page) => page.id === 'p2' ? makeLoadedImage('p2', '02.png', 'blob:new') : page);
    rerender({ ...props, images: updated });
    await act(async () => {
      if (!finish) throw new Error('Missing Qwen request');
      finish(generated);
      await request;
    });
    expect(started.mock.calls[0]?.[0].aborted).toBe(true);
    expect(result.current.results.map((entry) => entry.sourceImageId)).toEqual(['p1']);
    expect(result.current.previewUrl).toBeNull();
    expect(result.current.boxesByImage.p2).toBeUndefined();
    expect(result.current.boxesByImage.p1).toEqual([box]);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:test-2');
    expect(props.registerDownloads).toHaveBeenLastCalledWith(
      [expect.objectContaining({ sourceImageId: 'p1' })], 'watermark', 'scope',
    );
    expect(props.recordProcessedPages).toHaveBeenCalledTimes(2);
  });

  it('does not publish a Qwen result arriving after cancellation', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages,
      initialAlignment: 'manual',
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
    act(() => { result.current.addBox('p1', { x: 6, y: 12, width: 45, height: 45 }); });
    qwenMock.mockImplementation(async (_page: object, _boxes: object[], signal: AbortSignal) => {
      result.current.handleCancel();
      expect(signal.aborted).toBe(true);
      return new Blob(['late']);
    });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock).toHaveBeenCalledTimes(1);
    expect(composeBoxRepairMock).not.toHaveBeenCalled();
    expect(result.current.results).toEqual([]);
    expect(props.registerDownloads).not.toHaveBeenCalled();
    expect(props.recordProcessedPages).not.toHaveBeenCalled();
  });

  it('blocks manual estimate until two boxes are marked', async () => {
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
    act(() => {
      result.current.setAlignment('manual');
    });
    await act(async () => {
      await result.current.handleEstimate();
    });
    expect(estimateDewatermarkMock).not.toHaveBeenCalled();
    expect(result.current.errorMessage).toBeTruthy();
  });

  it('drops boxes for pages that leave the collection and clamps page navigation', () => {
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
    const { result, rerender } = renderHook(
      ({ images }) => useDewatermarkController({ ...props, images }),
      { wrapper, initialProps: { images: pages } },
    );

    act(() => {
      result.current.addBox('p1', { x: 1, y: 1, width: 10, height: 10 });
      result.current.addBox('p2', { x: 2, y: 2, width: 10, height: 10 });
      result.current.goToAdjacentPage(-1);
    });
    expect(result.current.activeImageId).toBe('p1');
    act(() => {
      result.current.goToAdjacentPage(1);
      result.current.goToAdjacentPage(1);
    });
    expect(result.current.activeImageId).toBe('p2');

    const firstPage = pages[0];
    if (firstPage === undefined) throw new Error('missing page');
    rerender({ images: [firstPage] });
    expect(result.current.boxesByImage.p2).toBeUndefined();
    expect(result.current.totalBoxCount).toBe(1);
  });

  it('repairs only included pages in a 100-page chapter and never expands an empty Qwen selection', async () => {
    const pages = Array.from({ length: 100 }, (_, index) =>
      makeLoadedImage(`p${index + 1}`, `${index + 1}.png`, `blob:orig-${index + 1}`),
    );
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'anywhere', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 4, y: 17, width: 80, height: 40 };
    const marked = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
    expect(result.current.selectedSampleIds).toEqual([]);
    expect(result.current.batchIncludedIds).toEqual([]);
    act(() => {
      for (const imageId of marked) result.current.toggleSampleId(imageId);
      result.current.addBox('p1', area);
    });
    expect(result.current.selectedSampleIds).toEqual(marked);
    await act(async () => { await result.current.handleEstimate(); });
    locateMock.mockImplementation(async (page: { name: string }) => {
      const pageNumber = Number(page.name.replace('.png', ''));
      return pageNumber <= 10 ? [area] : [];
    });
    await act(async () => { await result.current.handleLocateAreas(); });
    expect(result.current.boxedPageCount).toBe(10);
    expect(result.current.batchIncludedIds).toEqual(['p1']);
    expect(result.current.batchSuggestedPages).toBe(9);
    expect(result.current.pendingByModel.qwen).toBe(1);
    act(() => result.current.selectBatchRange('p1', 'p7', true));
    expect(result.current.pendingByModel.qwen).toBe(7);
    expect(result.current.batchIncludedIds).toEqual(marked);
    const generated = new Blob(['local repair'], { type: 'image/png' });
    qwenMock.mockResolvedValue(generated);
    composeBoxRepairMock.mockResolvedValue(generated);
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock.mock.calls.map((args) => args[0].name)).toEqual(marked.map((id) => id.replace('p', '') + '.png'));
    expect(result.current.results.map((entry) => entry.sourceImageId)).toEqual(marked);
    expect(result.current.pendingByModel.qwen).toBe(0);
    expect(result.current.batchSuggestedPages).toBe(3);
    act(() => result.current.toggleSampleId('p7'));
    expect(result.current.boxesByImage.p7).toEqual([area]);
    expect(result.current.selectedSampleIds.includes('p7')).toBe(false);
    expect(result.current.batchIncludedIds.includes('p7')).toBe(true);
    act(() => result.current.toggleBatchIncluded('p7'));
    expect(result.current.batchIncludedIds.includes('p7')).toBe(false);
    act(() => result.current.toggleAllBoxedPages());
    expect(result.current.pendingByModel.qwen).toBe(3);
    expect(result.current.batchIncludedIds).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10']);
    act(() => result.current.clearBatchIncluded());
    expect(result.current.pendingByModel.qwen).toBe(0);
    expect(result.current.boxesByImage.p8).toEqual([area]);
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock).toHaveBeenCalledTimes(7);
    act(() => {
      result.current.protection.addBox('p11', { x: 8, y: 20, width: 30, height: 12 });
    });
    expect(result.current.pendingByModel.qwen).toBe(0);
    expect(result.current.batchIncludedIds).toEqual([]);
  });

  it('runs three Qwen passes from the latest result without saving and can undo or restore', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'manual', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 8, y: 16, width: 80, height: 40 };
    const first = new Blob(['pass 1'], { type: 'image/png' });
    const second = new Blob(['pass 2'], { type: 'image/png' });
    const third = new Blob(['pass 3'], { type: 'image/png' });
    qwenMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    composeBoxRepairMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    act(() => result.current.addBox('p1', area));
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ name: '01.png' }));
    expect(qwenMock.mock.calls[1]?.[0]).toEqual({ name: '01.png', blob: first });
    expect(qwenMock.mock.calls[2]?.[0]).toEqual({ name: '01.png', blob: second });
    expect(result.current.results[0]?.blob).toBe(third);
    expect(result.current.results).toHaveLength(1);
    act(() => result.current.handleUndoRepair());
    expect(result.current.results[0]?.blob).toBe(second);
    act(() => result.current.handleDiscardRepair());
    expect(result.current.results).toEqual([]);
    expect(result.current.activeImageUrl).toBe('blob:orig-1');
    act(() => result.current.setActiveImageId('p2'));
    expect(result.current.previewUrl).toBeNull();
  });

  it('runs Cleaner only on the chosen matches and reuses the latest pixels across models', async () => {
    const images = ['p1', 'p2', 'p3'].map((id) => makeLoadedImage(id, id + '.png', 'blob:' + id));
    const props: DewatermarkWorkspaceProps = {
      images, initialAlignment: 'fixed', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const box = { x: 20, y: 10, width: 20, height: 30 };
    act(() => result.current.addBox('p1', box));
    await act(async () => { await result.current.handleEstimate(); });
    locateMock.mockResolvedValue([box]);
    act(() => result.current.setAlignment('manual'));
    await act(async () => { await result.current.handleLocateAreas(); });
    expect(locateMock).toHaveBeenCalledTimes(3);
    expect(locateMock.mock.calls[0]?.[2]).toMatchObject({ alignment: 'anywhere' });
    expect(result.current.batchIncludedIds).toEqual(['p1']);
    act(() => result.current.toggleAllBoxedPages());
    expect(result.current.pendingByModel.cleaner).toBe(3);
    act(() => result.current.toggleAllBoxedPages());
    expect(result.current.batchIncludedIds).toEqual(['p1']);
    act(() => result.current.setAlignment('anywhere'));
    const first = new Blob(['first']);
    const next = new Blob(['next']);
    cleanerMock.mockResolvedValue(first);
    composeBoxRepairMock.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    await act(async () => { await result.current.handleRepairPage('cleaner', true); });
    expect(cleanerMock).toHaveBeenCalledTimes(1);
    expect(result.current.pendingByModel).toEqual({ cleaner: 0, qwen: 1 });
    await act(async () => { await result.current.handleRepairPage('cleaner'); });
    expect(cleanerMock.mock.calls[1]?.[0].blob).toBe(first);
    qwenMock.mockResolvedValue(next);
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock.mock.calls[0]?.[0].blob).toBe(next);
  });

  it('keeps samples and the Qwen batch separate on a four-page chapter', async () => {
    const pages = ['p1', 'p2', 'p3', 'p4'].map((id) => makeLoadedImage(id, id + '.png', 'blob:' + id));
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'anywhere', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 4, y: 17, width: 80, height: 40 };
    expect(result.current.selectedSampleIds).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(result.current.batchIncludedIds).toEqual([]);
    expect(result.current.pendingByModel.qwen).toBe(0);
    act(() => {
      result.current.addBox('p1', area);
      result.current.addBox('p4', area);
    });
    expect(result.current.batchIncludedIds).toEqual(['p1', 'p4']);
    await act(async () => { await result.current.handleEstimate(); });
    locateMock.mockResolvedValue([area]);
    await act(async () => { await result.current.handleLocateAreas(); });
    expect(result.current.boxedPageCount).toBe(4);
    expect(result.current.batchIncludedIds).toEqual(['p1', 'p4']);
    expect(result.current.batchSuggestedPages).toBe(2);
    expect(result.current.pendingByModel.qwen).toBe(2);
    act(() => result.current.clearBatchIncluded());
    expect(result.current.batchIncludedIds).toEqual([]);
    act(() => result.current.selectAllSamples());
    expect(result.current.selectedSampleIds).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(result.current.batchIncludedIds).toEqual([]);
    act(() => result.current.clearSamples());
    expect(result.current.selectedSampleIds).toEqual([]);
    expect(result.current.batchIncludedIds).toEqual([]);
    act(() => result.current.toggleAllBoxedPages());
    expect(result.current.batchIncludedIds).toEqual(['p1', 'p2', 'p3', 'p4']);
    act(() => {
      result.current.removeBox('p2', 0);
    });
    expect(result.current.batchIncludedIds.includes('p2')).toBe(false);
    locateMock.mockResolvedValue([area]);
    await act(async () => { await result.current.handleLocateAreas(); });
    expect(result.current.boxesByImage.p2).toEqual([area]);
    expect(result.current.batchIncludedIds.includes('p2')).toBe(false);
    act(() => {
      result.current.clearPageBoxes('p3');
      result.current.protection.addBox('p3', { x: 8, y: 20, width: 30, height: 12 });
      result.current.toggleBatchIncluded('p3');
    });
    expect(result.current.batchIncludedIds.includes('p3')).toBe(false);
    const generated = new Blob(['local repair'], { type: 'image/png' });
    qwenMock.mockResolvedValue(generated);
    composeBoxRepairMock.mockResolvedValue(generated);
    act(() => result.current.setActiveImageId('p2'));
    const includedBefore = [...result.current.batchIncludedIds];
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(result.current.batchIncludedIds).toEqual(includedBefore);
  });

  it('resumes only the last remaining Qwen page after cancelling a four-page batch', async () => {
    const pages = ['p1', 'p2', 'p3', 'p4'].map((id) => makeLoadedImage(id, id + '.png', 'blob:' + id));
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'manual', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 8, y: 16, width: 80, height: 40 };
    const generated = new Blob(['local repair'], { type: 'image/png' });
    composeBoxRepairMock.mockResolvedValue(generated);
    act(() => {
      for (const page of pages) result.current.addBox(page.id, area);
    });
    qwenMock.mockResolvedValueOnce(generated).mockResolvedValueOnce(generated).mockResolvedValueOnce(generated)
      .mockImplementationOnce(() => {
        result.current.handleCancel();
        return Promise.resolve(generated);
      });
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock.mock.calls.map((args) => args[0].name)).toEqual(['p1.png', 'p2.png', 'p3.png', 'p4.png']);
    expect(result.current.results.map((entry) => entry.sourceImageId)).toEqual(['p1', 'p2', 'p3']);
    expect(result.current.pendingByModel.qwen).toBe(1);
    expect(result.current.batchSuggestedPages).toBe(0);
    qwenMock.mockResolvedValue(generated);
    await act(async () => { await result.current.handleRepairPage('qwen', true); });
    expect(qwenMock.mock.calls.map((args) => args[0].name)).toEqual(['p1.png', 'p2.png', 'p3.png', 'p4.png', 'p4.png']);
    expect(result.current.results.map((entry) => entry.sourceImageId)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(result.current.pendingByModel.qwen).toBe(0);
  });

  it('saves the current Qwen result before redo and undo, then restores the original', async () => {
    const pages = [
      makeLoadedImage('p1', '01.png', 'blob:orig-1'),
      makeLoadedImage('p2', '02.png', 'blob:orig-2'),
    ];
    const props: DewatermarkWorkspaceProps = {
      images: pages, initialAlignment: 'manual', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 8, y: 16, width: 80, height: 40 };
    const textBox = { x: 10, y: 20, width: 40, height: 12 };
    const first = new Blob(['pass 1'], { type: 'image/png' });
    const second = new Blob(['pass 2'], { type: 'image/png' });
    qwenMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    composeBoxRepairMock.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    act(() => {
      result.current.addBox('p1', area);
      result.current.protection.addBox('p1', textBox);
    });
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    act(() => result.current.handleSaveResult());
    expect(result.current.results[0]?.savedBase).toBe(first);
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock).toHaveBeenLastCalledWith({ name: '01.png', blob: first }, [area], expect.any(AbortSignal), 43);
    expect(result.current.results[0]?.blob).toBe(second);
    expect(result.current.results[0]?.savedBase).toBe(first);
    act(() => result.current.handleUndoRepair());
    expect(result.current.results[0]?.blob).toBe(first);
    expect(result.current.protection.boxesByImage.p1).toEqual([textBox]);
    act(() => result.current.handleDiscardRepair());
    expect(result.current.results).toEqual([]);
    expect(result.current.activeImageUrl).toBe('blob:orig-1');
    act(() => result.current.setActiveImageId('p2'));
    expect(result.current.previewUrl).toBeNull();
  });

  it('keeps the last Qwen result for review when a later pass fails', async () => {
    const page = makeLoadedImage('p1', '01.png', 'blob:orig-1');
    const props: DewatermarkWorkspaceProps = {
      images: [page], initialAlignment: 'manual', outputType: 'png', outputQuality: 1,
      processing: false, progress: 0, setProcessing: vi.fn(), setProgress: vi.fn(), setStatusMessage: vi.fn(),
      ensureVerifiedEmailOrNotify: () => true, registerDownloads: vi.fn(), recordProcessedPages: vi.fn(),
      triggerBlobDownload: vi.fn(),
    };
    const { result } = renderHook(() => useDewatermarkController(props), { wrapper });
    const area = { x: 8, y: 16, width: 80, height: 40 };
    const first = new Blob(['pass 1'], { type: 'image/png' });
    qwenMock.mockResolvedValueOnce(first);
    composeBoxRepairMock.mockResolvedValueOnce(first);
    act(() => result.current.addBox('p1', area));
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    qwenMock.mockRejectedValueOnce(new Error('Qwen failed'));
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(result.current.reviewPending).toBe(true);
    expect(result.current.results[0]).toMatchObject({ previousResult: true, blob: first });
    expect(result.current.previewUrl).toBe('blob:test-1');
    qwenMock.mockResolvedValueOnce(new Blob(['should not run'], { type: 'image/png' }));
    await act(async () => { await result.current.handleRepairPage('qwen'); });
    expect(qwenMock).toHaveBeenCalledTimes(2);
    expect(result.current.results[0]?.blob).toBe(first);
    act(() => result.current.resolvePrevious('p1', true));
    expect(result.current.reviewPending).toBe(false);
    expect(result.current.results[0]?.blob).toBe(first);
  });
});
