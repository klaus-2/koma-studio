import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FILTERS } from '@/constants/dashboard.constants';
import type { AioTextRegion, LoadedImage } from '@/types/dashboard.types';
import { createDirectPageFile } from '@/utils/page-source';
import { getManagedBlob, registerManagedBlobUrl, releaseManagedBlobUrl, retainManagedBlobUrl } from '@/utils/managedBlobUrl';
import { createAioManualProgressForIndex } from '../helpers';
import { collectPageSources, hasValidPageLayout, linkedPageRects, linkRange, PageLinkSizeError } from '../lib/aio-page-links';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useRegionEditorStore } from '../stores/region-editor-store';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';
import { useExportStore } from '../stores/export-store';
import { useManualToolsStore } from '../stores/manual-tools-store';
import { changePageLinks, hasPageResults } from './aio-page-links';
import { resolveImageSnapshotIndex } from './aio-snapshot.queries';
import { partitionLinkedRegions, splitLinkedEntry } from './export-linked-pages';

const { render, encode } = vi.hoisted(() => ({
  render: vi.fn(),
  encode: vi.fn((canvas: HTMLCanvasElement, type: string) =>
    Promise.resolve(new Blob([canvas.width + 'x' + canvas.height], { type }))),
}));
vi.mock('./export-download.encode', () => ({ encodeCanvasToBlob: encode }));
vi.mock('@/components/dashboard/stitch/stitchRender', () => ({
  buildRequestId: () => 'job',
  runRenderJob: render,
}));

const page = (id: string, width = 690, height = 1600): LoadedImage => ({
  id,
  file: createDirectPageFile(new File([id], id + '.jpg', { type: 'image/jpeg' })),
  width,
  height,
  rotation: 0,
  filters: DEFAULT_FILTERS,
  url: 'blob:' + id,
});

const region = (id: string, y1: number, y2: number): AioTextRegion => ({
  id, bbox: [316, y1, 588, y2], source: 'model', score: 1, modelKey: 'test', translatedText: id,
});

const result = (height: number) => ({ width: 690, height, blob: new Blob(['strip'], { type: 'image/png' }) });
const t = (key: string) => key;

beforeEach(() => {
  useUiShellStore.setState({ mode: 'aio', processing: false });
  useImageCollectionStore.setState({ images: [page('7'), page('8'), page('9')], activeId: '7' });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:combined');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  render.mockReturnValue({ promise: Promise.resolve(result(3200)) });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  encode.mockClear();
  render.mockReset();
  useImageCollectionStore.setState({ images: [], activeId: null });
  useRegionEditorStore.getState().clearAioRegionMaps();
  useAioPipelineStore.getState().invalidateAioPipelineHistory();
  useManualToolsStore.setState({ aioManualImageEditsByImage: {} });
  useExportStore.setState({ aioExporting: false });
});

describe('AIO page linking', () => {
  it('links a range in reading order and rejects missing, same-page and cross-chapter drops', () => {
    const images = useImageCollectionStore.getState().images;
    expect(linkRange(images, '9', '7').map((image) => image.id)).toEqual(['7', '8', '9']);
    expect(linkRange(images, '7', '7')).toEqual([]);
    expect(linkRange(images, '9', 'missing')).toEqual([]);
    expect(linkRange([page('7'), { ...page('8'), chapterId: 'other' }], '7', '8')).toEqual([]);
  });

  it('joins adjacent rows of one visible chapter even when other chapters are interleaved', async () => {
    const other = { ...page('8'), chapterId: 'B' };
    const images = [{ ...page('7'), chapterId: 'A' }, other, { ...page('9'), chapterId: 'A' }];
    useImageCollectionStore.setState({ images });
    await changePageLinks(linkRange(images, '9', '7'), t);
    const current = useImageCollectionStore.getState().images;
    expect(current[0]?.linkedPages?.map((item) => item.id)).toEqual(['7', '9']);
    expect(current[1]).toBe(other);
  });

  it('detects historical results and starts each new image at pending detection', async () => {
    const images = useImageCollectionStore.getState().images;
    const old = region('previous', 20, 100);
    useAioPipelineStore.setState({
      aioPipelineSnapshotIndex: 0,
      aioAutoHistoryAvailable: true,
      aioImageSnapshotIndexById: { '7': 0, '8': 0, '9': 0 },
      aioPipelineSnapshots: [{
        key: 'render', label: 'Render', selectedRegionByImage: {},
        detectionsByImage: { '7': [old], '9': [old] },
        aioDownloads: [{ sourceImageId: '8', fileName: '8.png', blob: new Blob() }],
      }],
    });
    expect(hasPageResults(images.slice(0, 1))).toBe(true);
    expect(hasPageResults(images.slice(1, 2))).toBe(true);
    await changePageLinks(images.slice(0, 2), t);
    const group = useImageCollectionStore.getState().images[0];
    if (!group) throw new Error('missing group');
    const state = useAioPipelineStore.getState();
    expect(resolveImageSnapshotIndex(group.id, state, useUiShellStore.getState())).toBe(-1);
    expect(state.aioManualProgressByImage[group.id]?.statusByStage.detectText).toBe('pending');
    expect(state.aioPipelineSnapshots[0]?.detectionsByImage).toEqual({ '9': [old] });
    await changePageLinks([group], t, 0);
    expect(useAioPipelineStore.getState().aioImageSnapshotIndexById).toEqual({ '7': -1, '8': -1, '9': 0 });
  });

  it('keeps edits made while composing a group', async () => {
    const { images } = useImageCollectionStore.getState();
    const pending = changePageLinks(images.slice(0, 2), t);
    const added = region('added', 80, 120);
    useRegionEditorStore.setState({ aioDetectionsByImage: { '7': [added] } });
    await pending;
    expect(useImageCollectionStore.getState().images).toBe(images);
    expect(useRegionEditorStore.getState().aioDetectionsByImage['7']).toEqual([added]);
  });

  it('releases only the active owner of an edit retained by undo history', async () => {
    vi.mocked(URL.createObjectURL).mockReturnValueOnce('blob:paint');
    const paint = registerManagedBlobUrl(new Blob(['layer']));
    retainManagedBlobUrl(paint);
    const images = useImageCollectionStore.getState().images;
    const pending = changePageLinks(images.slice(0, 2), t);
    const edit = { paintLayerDataUrl: paint, baseImageDataUrl: null, wandMaskDataUrl: null, segmentBrushDataUrl: null };
    useManualToolsStore.setState({ aioManualImageEditsByImage: { '7': edit } });
    await pending;
    expect(useImageCollectionStore.getState().images).toBe(images);
    await changePageLinks(images.slice(0, 2), t);
    expect(getManagedBlob(paint)).toBeDefined();
    releaseManagedBlobUrl(paint);
    expect(getManagedBlob(paint)).toBeUndefined();
  });

  it('preserves the collection when an export starts before or during linking', async () => {
    const { images } = useImageCollectionStore.getState();
    const pending = changePageLinks(images.slice(0, 2), t);
    useExportStore.setState({ aioExporting: true });
    await pending;
    await changePageLinks(images.slice(0, 2), t);
    expect(render).toHaveBeenCalledTimes(1);
    expect(useImageCollectionStore.getState().images).toBe(images);
  });

  it('renders a single lossless input, keeps unrelated results and restores the source files', async () => {
    const before = useImageCollectionStore.getState().images;
    const other = region('other', 0, 100);
    useRegionEditorStore.setState({ aioDetectionsByImage: { '7': [region('old', 10, 20)], '9': [other] } });
    await changePageLinks(before.slice(0, 2), t);
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ layoutMode: 'webtoon', gap: 0, mimeType: 'image/png' }));
    const { images, activeId } = useImageCollectionStore.getState();
    expect(images).toHaveLength(2);
    const group = images[0];
    if (!group) throw new Error('missing group');
    expect(activeId).toBe(group.id);
    expect(group.linkedPages?.map((source) => source.file.name)).toEqual(['7.jpg', '8.jpg']);
    expect(group.height).toBe(3200);
    expect(useRegionEditorStore.getState().aioDetectionsByImage).toEqual({ '9': [other] });
    await changePageLinks([group], t, 0);
    const restored = useImageCollectionStore.getState().images;
    expect(restored.map((item) => item.id)).toEqual(['7', '8', '9']);
    expect(await restored[0]?.file.toBlob()).toBe(await before[0]?.file.toBlob());
    expect(restored[2]).toBe(before[2]);
  });

  it('preserves each original across a second link and a partial unlink', async () => {
    await changePageLinks(useImageCollectionStore.getState().images.slice(0, 2), t);
    render.mockReturnValueOnce({ promise: Promise.resolve(result(4800)) });
    await changePageLinks(useImageCollectionStore.getState().images, t);
    const joined = useImageCollectionStore.getState().images;
    expect(joined[0]?.linkedPages?.map((item) => item.id)).toEqual(['7', '8', '9']);
    await changePageLinks(joined, t, 1);
    const images = useImageCollectionStore.getState().images;
    expect(images[0]?.id).toBe('7');
    expect(images[1]?.linkedPages?.map((item) => item.id)).toEqual(['8', '9']);
  });

  it('discards an in-flight result after a reorder and releases the processing lock', async () => {
    const before = useImageCollectionStore.getState();
    const pending = changePageLinks(before.images.slice(0, 2), t);
    before.moveImage(0, 'down');
    await pending;
    expect(useImageCollectionStore.getState().images.map((item) => item.id)).toEqual(['8', '7', '9']);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(useUiShellStore.getState().processing).toBe(false);
  });

  it('checks the padded raster area and the canvas axis before rendering', async () => {
    await expect(collectPageSources([page('7', 6000, 500), page('8', 500, 5000)])).rejects.toThrow(PageLinkSizeError);
    await expect(collectPageSources([page('7', 200, 16000), page('8')])).rejects.toThrow(PageLinkSizeError);
    expect(render).not.toHaveBeenCalled();
  });

  it('centers narrow pages, honors rotation and assigns a crossing text exactly once', async () => {
    const pages = await collectPageSources([page('7'), { ...page('8', 1600, 600), rotation: 90 }]);
    const rects = linkedPageRects(pages, 690);
    expect(rects).toEqual([
      { left: 0, top: 0, width: 690, height: 1600 },
      { left: 45, top: 1600, width: 600, height: 1600 },
    ]);
    const regions = [region('above', 1400, 1514), region('seam', 1569, 1737), region('below', 2168, 2333)];
    expect(partitionLinkedRegions(regions, rects)).toEqual([[regions[0]], [regions[1], regions[2]]]);
    const entries = await splitLinkedEntry(
      { ...page('joined', 690, 3200), linkedPages: pages },
      { fileName: 'joined', sourceImageId: 'joined', blob: new Blob() },
      { format: 'image/png', quality: 1, textOnly: true, regions },
    );
    expect(entries.map((entry) => entry.fileName)).toEqual(['7.txt', '8.txt']);
    expect(entries.flatMap((entry) => entry.linkedPage?.regions)).toEqual(regions);
  });

  it('crops rendered and clean layers at the same source boundaries and releases both bitmaps', async () => {
    const drawImage = vi.fn();
    const close = vi.fn();
    const bitmap = { width: 690, height: 3200, close };
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }) };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.stubGlobal('document', { createElement: () => canvas });
    const linkedPages = await collectPageSources([page('7'), page('8', 601)]);
    const entries = await splitLinkedEntry(
      { ...page('group', 690, 3200), linkedPages },
      { sourceImageId: 'group', fileName: 'group.png', blob: new Blob(['render']) },
      { format: 'image/jpeg', quality: 0.9, textOnly: false, regions: [], inpainted: new Blob(['clean']) },
    );
    expect(drawImage.mock.calls).toEqual([
      [bitmap, 0, 0, 690, 1600, 0, 0, 690, 1600],
      [bitmap, 45, 1600, 601, 1600, 0, 0, 601, 1600],
      [bitmap, 0, 0, 690, 1600, 0, 0, 690, 1600],
      [bitmap, 45, 1600, 601, 1600, 0, 0, 601, 1600],
    ]);
    expect(await Promise.all(entries.map((entry) => entry.blob.text()))).toEqual(['690x1600', '601x1600']);
    expect(entries.map((entry) => entry.linkedPage?.name)).toEqual(['7.jpg', '8.jpg']);
    expect(entries[1]?.linkedPage?.inpainted?.type).toBe('image/png');
    expect(close).toHaveBeenCalledTimes(2);
    expect(canvas.width).toBe(0);
  });

  it('keeps the originals and clears the busy state if the worker fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render.mockImplementationOnce(() => { throw new Error('worker failed'); });
    const { images } = useImageCollectionStore.getState();
    await changePageLinks(images, t);
    expect(useImageCollectionStore.getState().images).toBe(images);
    expect(useUiShellStore.getState().processing).toBe(false);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('detects per-image AIO progress, baked state, snapshot index, and manual progress in hasPageResults', () => {
    const [first] = useImageCollectionStore.getState().images;
    if (!first) throw new Error('missing page');

    useAioPipelineStore.setState({
      aioImageSnapshotIndexById: { [first.id]: 0 },
      aioManualProgressByImage: { [first.id]: createAioManualProgressForIndex(0) },
      aioAutoProcessedImageById: {},
      aioAiBakedImageIds: {},
    });
    expect(hasPageResults([first])).toBe(false);

    useAioPipelineStore.setState({ aioAutoProcessedImageById: { [first.id]: true } });
    expect(hasPageResults([first])).toBe(true);

    useAioPipelineStore.setState({ aioAutoProcessedImageById: {}, aioAiBakedImageIds: { [first.id]: true } });
    expect(hasPageResults([first])).toBe(true);

    useAioPipelineStore.setState({
      aioAiBakedImageIds: {},
      aioManualProgressByImage: {},
      aioImageSnapshotIndexById: { [first.id]: 0 },
    });
    expect(hasPageResults([first])).toBe(true);

    useAioPipelineStore.setState({
      aioImageSnapshotIndexById: { [first.id]: -1 },
      aioManualProgressByImage: { [first.id]: createAioManualProgressForIndex(1) },
    });
    expect(hasPageResults([first])).toBe(true);
  });

  it('rejects over-axis linked layouts before allocating export canvases', async () => {
    const createBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createBitmap);
    const overAxisPages = [
      { id: 'a', file: new File(['a'], 'a.png', { type: 'image/png' }), width: 500, height: 9000, rotation: 0, filters: DEFAULT_FILTERS },
      { id: 'b', file: new File(['b'], 'b.png', { type: 'image/png' }), width: 500, height: 9000, rotation: 0, filters: DEFAULT_FILTERS },
    ];
    const overAxisGroup: LoadedImage = { ...page('over', 500, 18000), linkedPages: overAxisPages };
    expect(hasValidPageLayout(overAxisGroup)).toBe(false);
    await expect(
      splitLinkedEntry(
        overAxisGroup,
        { sourceImageId: 'over', fileName: 'over.png', blob: new Blob(['strip']) },
        { format: 'image/png', quality: 1, textOnly: false, regions: [] },
      ),
    ).rejects.toThrow('Invalid linked page dimensions.');
    expect(createBitmap).not.toHaveBeenCalled();
  });
});
