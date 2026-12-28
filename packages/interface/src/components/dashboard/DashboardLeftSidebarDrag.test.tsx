// @vitest-environment jsdom

import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import DashboardLeftSidebarClassic from '@/components/dashboard/DashboardLeftSidebarClassic';
import { useImageCollectionStore } from '@/pages/dashboard/stores/image-collection-store';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useExportStore } from '@/pages/dashboard/stores/export-store';
import { useUiShellStore } from '@/pages/dashboard/stores/ui-shell-store';
import { useRegionEditorStore } from '@/pages/dashboard/stores/region-editor-store';
import { useAioSnapshotNavigation } from '@/pages/dashboard/hooks/aio-snapshot.navigation';
import { resolveImageSnapshotMeta } from '@/pages/dashboard/hooks/aio-snapshot.queries';
import * as pageLinks from '@/pages/dashboard/hooks/aio-page-links';
import { createAioManualProgressForIndex } from '@/pages/dashboard/helpers';
import { getAioPipelineStageLabels } from '@/constants/dashboard.constants';
import type { SidebarChapterSelection } from '@/pages/dashboard/hooks/use-sidebar-chapter-selection';
import type {
  DashboardProcessingStatsSummary,
  LoadedImage,
} from '@/types/dashboard.types';
import { createDirectPageFile } from '@/utils/page-source';

const makeImage = (index: number): LoadedImage => ({
  id: `img-${index}`,
  file: createDirectPageFile(new File([`page-${index}`], `page-${index}.png`, {
    type: 'image/png',
  })),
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

const stats: DashboardProcessingStatsSummary = {
  daily: { key: 'daily', count: 0, resetInMs: 60_000 },
  weekly: { key: 'weekly', count: 0, resetInMs: 60_000 },
  monthly: { key: 'monthly', count: 0, resetInMs: 60_000 },
};

const chapterSelection = (active = false): SidebarChapterSelection => ({
  active,
  selectedIds: new Set<string>(),
  disabled: false,
  toggleMode: vi.fn(),
  toggleImage: vi.fn(),
  createChapter: vi.fn(),
  clearChapter: vi.fn(),
  cancel: vi.fn(),
});

const renderSidebar = (args: {
  images: LoadedImage[];
  processing?: boolean;
  isExtractingUploads?: boolean;
  chapterSelection?: SidebarChapterSelection;
}) => {
  const noop = vi.fn();
  return render(
    <I18nProvider>
      <DashboardLeftSidebarClassic
        mobileSidebarOpen
        isCompactViewport={false}
        desktopSidebarCollapsed={false}
        leftSidebarWidth={260}
        desktopSidebarToggleRef={{ current: null }}
        processingStats={stats}
        images={args.images}
        activeId={args.images[0]?.id ?? null}
        mode="aio"
        processing={args.processing ?? false}
        isExtractingUploads={args.isExtractingUploads ?? false}
        getRootProps={() => ({} as Record<string, unknown>)}
        getInputProps={() => ({} as Record<string, unknown>)}
        isDragActive={false}
        setImages={noop}
        setActiveId={noop}
        invalidateAioPipelineHistory={noop}
        setStatusMessage={noop}
        toggleDesktopSidebar={noop}
        startSidebarResize={noop}
        resetLeftSidebarWidth={noop}
        resizeLeftSidebarBy={noop}
        sidebarResizeStep={12}
        getRotatedDims={(image) => ({ width: image.width, height: image.height })}
        rewindAioPipelineForImage={noop}
        forwardAioPipelineForImage={noop}
        rotateImage={noop}
        moveImage={noop}
        removeImage={noop}
        chapterSelection={args.chapterSelection ?? chapterSelection()}
      />
    </I18nProvider>,
  );
};

const fireDragEvent = (
  element: Element,
  type: 'dragstart' | 'dragover' | 'drop' | 'dragend',
): void => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
    },
  });
  fireEvent(element, event);
};

const findItem = (name: string): HTMLElement => {
  const item = screen.getByTitle(name).closest('li');
  if (item === null) throw new Error(`item not found: ${name}`);
  return item;
};

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null });
});

beforeEach(() => {
  useImageCollectionStore.setState({
    images: [0, 1, 2, 3].map(makeImage),
    activeId: 'img-0',
    isExtractingUploads: false,
  });
});

describe('AIO page links', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAioPipelineStore.getState().invalidateAioPipelineHistory();
    useRegionEditorStore.getState().clearAioRegionMaps();
    useUiShellStore.setState({ subMode: 'auto' });
  });

  it('links a pointer range once and ignores a cancelled drag without starting a row reorder', () => {
    const link = vi.spyOn(pageLinks, 'changePageLinks').mockResolvedValue(undefined);
    const { images } = useImageCollectionStore.getState();
    renderSidebar({ images });
    const source = findItem('page-0.png').querySelector('button[data-aio-link]');
    if (!(source instanceof HTMLButtonElement)) throw new Error('Missing page link');
    const target = findItem('page-2.png');
    source.setPointerCapture = vi.fn();
    const previous = document.elementFromPoint;
    document.elementFromPoint = () => target;
    const pointer = (type: string, clientY: number) => fireEvent(source, Object.assign(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY }),
      { pointerId: 1, isPrimary: true },
    ));
    try {
      pointer('pointerdown', 10);
      pointer('pointermove', 160);
      pointer('pointercancel', 160);
      pointer('pointerup', 160);
      expect(link).not.toHaveBeenCalled();
      pointer('pointerdown', 10);
      pointer('pointermove', 160);
      pointer('pointerup', 160);
      fireEvent.click(source, { detail: 1 });
      expect(link).toHaveBeenCalledTimes(1);
      expect(link.mock.calls[0]?.[0]).toEqual(images.slice(0, 3));
      expect(useImageCollectionStore.getState().images).toBe(images);
      fireEvent.click(source, { detail: 0 });
      expect(link.mock.calls[1]?.[0]).toEqual(images.slice(0, 2));
    } finally {
      document.elementFromPoint = previous;
    }
  });

  it('keeps replacement pages pending through global history and manual mode changes', () => {
    const labels = getAioPipelineStageLabels((key) => key);
    useUiShellStore.setState({ mode: 'aio', subMode: 'auto', processing: false });
    useAioPipelineStore.setState({
      aioPipelineSnapshotIndex: 2,
      aioAutoHistoryAvailable: true,
      aioImageSnapshotIndexById: { 'img-0': -1, 'img-1': 2 },
      aioManualProgressByImage: { 'img-0': createAioManualProgressForIndex(0) },
      aioAutoProcessedImageById: { 'img-1': true },
      aioPipelineSnapshots: (['detectText', 'recognizeText', 'getTranslations'] as const).map((key) => ({
        key, label: labels[key], detectionsByImage: { 'img-1': [] }, selectedRegionByImage: {}, aioDownloads: [],
      })),
    });
    const { result } = renderHook(() => useAioSnapshotNavigation(labels, 'img-0'), { wrapper: I18nProvider });
    renderSidebar({ images: useImageCollectionStore.getState().images });
    const forward = (index: number) => within(findItem('page-' + index + '.png')).getByTitle('Forward this image only');
    expect(forward(1)).toBeDisabled();
    act(() => result.current.rewindAioPipeline());
    expect(useAioPipelineStore.getState().aioImageSnapshotIndexById).toMatchObject({ 'img-0': -1, 'img-1': 1 });
    expect(forward(0)).toBeDisabled();
    expect(forward(1)).toBeEnabled();
    act(() => result.current.handleAioSubModeChange('manual'));
    expect(useAioPipelineStore.getState().aioManualProgressByImage['img-1']?.statusByStage.recognizeText).toBe('done');
    act(() => result.current.handleAioSubModeChange('auto'));
    const auto = useAioPipelineStore.getState();
    const shell = useUiShellStore.getState();
    expect(resolveImageSnapshotMeta('img-0', auto, shell)).toMatchObject({ index: -1, canForward: false, key: null });
    expect(resolveImageSnapshotMeta('img-1', auto, shell)).toMatchObject({ index: 1, canForward: true, key: 'recognizeText' });
    expect(forward(0)).toBeDisabled();
    expect(forward(1)).toBeEnabled();
    act(() => result.current.forwardAioPipelineForImage('img-0'));
    expect(useAioPipelineStore.getState().aioImageSnapshotIndexById).toBe(auto.aioImageSnapshotIndexById);
    act(() => result.current.handleAioSubModeChange('manual'));
    const state = useAioPipelineStore.getState();
    expect(state.aioManualProgressByImage['img-0']).toEqual(createAioManualProgressForIndex(0));
    expect(state.aioAutoProcessedImageById['img-0']).toBeUndefined();
  });

  it('blocks global history, per-image history, and submode changes while an AIO export is active', () => {
    const labels = getAioPipelineStageLabels((key) => key);
    useUiShellStore.setState({ mode: 'aio', subMode: 'auto', processing: false });
    useAioPipelineStore.setState({
      aioPipelineSnapshotIndex: 1,
      aioAutoHistoryAvailable: true,
      aioImageSnapshotIndexById: { 'img-0': 1 },
      aioAutoProcessedImageById: { 'img-0': true },
      aioPipelineSnapshots: (['detectText', 'recognizeText'] as const).map((key) => ({
        key, label: labels[key], detectionsByImage: { 'img-0': [] }, selectedRegionByImage: {}, aioDownloads: [],
      })),
    });
    useExportStore.setState({ aioExporting: true });
    try {
      const { result } = renderHook(() => useAioSnapshotNavigation(labels, 'img-0'), { wrapper: I18nProvider });
      act(() => result.current.rewindAioPipeline());
      act(() => result.current.rewindAioPipelineForImage('img-0'));
      act(() => result.current.handleAioSubModeChange('manual'));
      expect(useAioPipelineStore.getState().aioPipelineSnapshotIndex).toBe(1);
      expect(useAioPipelineStore.getState().aioImageSnapshotIndexById['img-0']).toBe(1);
      expect(useUiShellStore.getState().subMode).toBe('auto');
    } finally {
      useExportStore.setState({ aioExporting: false });
    }
  });
});

describe('DashboardLeftSidebarClassic drag reorder', () => {
  it('drops one page before the hovered item through moveImagesTo', () => {
    renderSidebar({ images: useImageCollectionStore.getState().images });
    const source = findItem('page-1.png');
    const target = findItem('page-3.png');

    fireDragEvent(source, 'dragstart');
    fireDragEvent(target, 'dragover');
    expect(
      within(target).getByTestId('page-drop-guide'),
    ).toBeDefined();
    fireDragEvent(target, 'drop');

    expect(
      useImageCollectionStore.getState().images.map((image) => image.id),
    ).toEqual(['img-0', 'img-2', 'img-1', 'img-3']);
  });

  it('shows no guide and ignores drops while processing is active', () => {
    renderSidebar({
      images: useImageCollectionStore.getState().images,
      processing: true,
    });
    const source = findItem('page-2.png');
    const target = findItem('page-3.png');

    fireDragEvent(source, 'dragstart');
    fireDragEvent(target, 'dragover');
    expect(screen.queryByTestId('page-drop-guide')).toBeNull();
    fireDragEvent(target, 'drop');
    expect(
      useImageCollectionStore.getState().images.map((image) => image.id),
    ).toEqual(['img-0', 'img-1', 'img-2', 'img-3']);
  });

  it('is inert while uploads are being extracted', () => {
    renderSidebar({
      images: useImageCollectionStore.getState().images,
      isExtractingUploads: true,
    });
    const target = findItem('page-1.png');
    fireDragEvent(target, 'dragover');
    expect(screen.queryByTestId('page-drop-guide')).toBeNull();
  });
});
