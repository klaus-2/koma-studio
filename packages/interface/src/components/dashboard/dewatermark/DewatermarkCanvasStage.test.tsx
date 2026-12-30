import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { createDirectPageFile } from '@/utils/page-source';
import DewatermarkCanvasStage from './DewatermarkCanvasStage';
import type { DewatermarkController, DewatermarkRoi } from './dewatermarkTypes';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';

class MockPointerEvent extends MouseEvent {
  readonly pointerId: number;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}

beforeAll(() => setDesktopBridgeProvider({ desktop: null }));

const FRAME_RECT: DOMRect = {
  x: 0,
  y: 0,
  left: 0,
  top: 0,
  width: 100,
  height: 100,
  right: 100,
  bottom: 100,
  toJSON: () => ({}),
};

const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;

const makeImage = (id: string): WatermarkLoadedImage => ({
  id,
  file: createDirectPageFile(new File([new Uint8Array([137, 80, 78, 71])], `${id}.png`, { type: 'image/png' })),
  url: `blob:${id}`,
  width: 200,
  height: 200,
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

const images = [makeImage('page-1'), makeImage('page-2')];

const makeController = (overrides: Partial<DewatermarkController> = {}): DewatermarkController => ({
  activeImage: images[0] ?? null,
  activeImageId: 'page-1',
  activeImageUrl: 'blob:page-1',
  setActiveImageId: vi.fn(),
  goToAdjacentPage: vi.fn(),
  selectedSampleIds: ['page-1'],
  selectedSampleIdSet: new Set(['page-1']),
  toggleSampleId: vi.fn(),
  selectAllSamples: vi.fn(),
  clearSamples: vi.fn(),
  boxesByImage: {},
  totalBoxCount: 0,
  boxedPageCount: 0,
  addBox: vi.fn(),
  removeBox: vi.fn(),
  undoLastBox: vi.fn(),
  clearPageBoxes: vi.fn(),
  clearAllBoxes: vi.fn(),
  alignment: 'nearby',
  setAlignment: vi.fn(),
  searchRadius: 64,
  setSearchRadius: vi.fn(),
  minMatchScore: 0.18,
  setMinMatchScore: vi.fn(),
  maxAlpha: 0.95,
  setMaxAlpha: vi.fn(),
  neutralColor: false,
  setNeutralColor: vi.fn(),
  restoreSettings: {
    strength: 1,
    alphaThreshold: 0.03,
    dehalo: 0.25,
    fillOpaque: false,
    offsetX: 0,
    offsetY: 0,
  },
  setRestoreSettings: vi.fn(),
  estimate: null,
  estimating: false,
  estimateSampleIds: [],
  skippedSampleIds: [],
  detectedBoxesByImage: {},
  previewBusy: false,
  previewUrl: null,
  previewImageId: null,
  previewStatus: null,
  compareMode: 'split',
  setCompareMode: vi.fn(),
  compareSplit: 50,
  setCompareSplit: vi.fn(),
  results: [],
  statusByImageId: {},
  needsReviewCount: 0,
  cleanedCount: 0,
  errorMessage: null,
  handleEstimate: vi.fn(async () => undefined),
  handleRepairPage: vi.fn(async () => undefined),
  handleSaveResult: vi.fn(),
  handleUndoRepair: vi.fn(),
  handleDiscardRepair: vi.fn(),
  reviewPending: false,
  protecting: false,
  toggleProtection: vi.fn(),
  protection: {
    boxesByImage: {}, totalBoxCount: 0, boxedPageCount: 0, addBox: vi.fn(), addMatches: vi.fn(),
    removeBox: vi.fn(), undoLastBox: vi.fn(), clearPageBoxes: vi.fn(), clearAllBoxes: vi.fn(),
  },
  qwenPendingPages: 0,
  handleLocateAreas: vi.fn(),
  resolvePrevious: vi.fn(),
  handleApplyBatch: vi.fn(async () => undefined),
  handleCancel: vi.fn(),
  handleResetTemplate: vi.fn(),
  handleDownloadZip: vi.fn(async () => undefined),
  handleSendToWorkspace: vi.fn(),
  ...overrides,
});

const renderStage = (controller: DewatermarkController, variant: 'classic' | 'noir' = 'classic') =>
  render(
    <I18nProvider>
      <DewatermarkCanvasStage images={images} controller={controller} processing={false} variant={variant} />
    </I18nProvider>,
  );

const dragOnFrame = (frame: HTMLElement, from: [number, number], to: [number, number]): void => {
  fireEvent.pointerDown(frame, { button: 0, pointerId: 1, clientX: from[0], clientY: from[1] });
  fireEvent.pointerMove(frame, { pointerId: 1, clientX: to[0], clientY: to[1] });
  fireEvent.pointerUp(frame, { pointerId: 1, clientX: to[0], clientY: to[1] });
};

beforeEach(() => {
  vi.stubGlobal('PointerEvent', MockPointerEvent);
  Element.prototype.getBoundingClientRect = (): DOMRect => FRAME_RECT;
});

afterEach(() => {
  Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  vi.unstubAllGlobals();
});

describe('DewatermarkCanvasStage',
  () => {
    it('adds a natural-pixel box to the active page when the user drags on the canvas', () => {
      const controller = makeController();
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Drag to mark a watermark/ });

      dragOnFrame(frame, [10, 20], [40, 50]);

      const expected: DewatermarkRoi = { x: 20, y: 40, width: 60, height: 60 };
      expect(controller.addBox).toHaveBeenCalledWith('page-1', expected);
    });

    it('routes protection drags to separate boxes without adding repair targets', () => {
      const controller = makeController({ protecting: true });
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Draw green boxes/ });
      dragOnFrame(frame, [10, 20], [40, 50]);
      expect(controller.protection.addBox).toHaveBeenCalledWith('page-1', { x: 20, y: 40, width: 60, height: 60 });
      expect(controller.addBox).not.toHaveBeenCalled();
    });

    it.each([true, false])('locks gestures and both box layers while estimating (protection %s)', (protecting) => {
      const boxes = { 'page-1': [{ x: 20, y: 40, width: 60, height: 60 }] };
      const controller = makeController({ estimating: true, protecting, boxesByImage: boxes });
      controller.protection.boxesByImage = boxes;
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Drag to mark|Draw green/ });
      dragOnFrame(frame, [10, 15], [30, 45]);
      fireEvent.keyDown(frame, { key: 'z', ctrlKey: true });
      fireEvent.keyDown(frame, { key: 'ArrowRight' });
      expect(controller.goToAdjacentPage).toHaveBeenCalledWith(1);
      for (const layer of [controller, controller.protection]) {
        expect(layer.addBox).not.toHaveBeenCalled();
        expect(layer.undoLastBox).not.toHaveBeenCalled();
      }
      const buttons = within(frame).getAllByRole('button', { name: 'Remove box 1' });
      expect(buttons).toHaveLength(2);
      for (const button of buttons) expect(button).toBeDisabled();
    });

    it('ignores drags smaller than 12 natural pixels', () => {
      const controller = makeController();
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Drag to mark a watermark/ });

      dragOnFrame(frame, [10, 10], [14, 40]);

      expect(controller.addBox).not.toHaveBeenCalled();
    });

    it('renders user boxes with index labels and removes one through its button', () => {
      const controller = makeController({
        boxesByImage: {
          'page-1': [
            { x: 0, y: 0, width: 40, height: 40 },
            { x: 100, y: 100, width: 40, height: 40 },
          ],
        },
      });
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Drag to mark a watermark/ });

      expect(within(frame).getByText('1')).toBeInTheDocument();
      expect(within(frame).getByText('2')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Remove box 2' }));

      expect(controller.removeBox).toHaveBeenCalledWith('page-1', 1);
      expect(controller.addBox).not.toHaveBeenCalled();
    });

    it('shows the cleaned page without tint or boxes and ignores hidden drawing gestures', () => {
      const box = { x: 12, y: 14, width: 50, height: 55 };
      const controller = makeController({
        previewUrl: 'blob:cleaned', previewImageId: 'page-1', previewStatus: 'cleaned', compareMode: 'preview',
        boxesByImage: { 'page-1': [box] }, detectedBoxesByImage: { 'page-1': box },
      });
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Drag to mark a watermark/ });
      expect(within(frame).getByRole('img', { name: 'De-watermarked preview' })).toBeInTheDocument();
      expect(within(frame).queryByRole('img', { name: 'Detected watermark' })).not.toBeInTheDocument();
      expect(within(frame).queryByRole('button', { name: 'Remove box 1' })).not.toBeInTheDocument();
      dragOnFrame(frame, [10, 20], [40, 50]);
      fireEvent.keyDown(frame, { key: 'z', ctrlKey: true });
      expect(controller.addBox).not.toHaveBeenCalled();
      expect(controller.undoLastBox).not.toHaveBeenCalled();
    });

    it('shows the detected occurrence for the active page', () => {
      renderStage(
        makeController({ detectedBoxesByImage: { 'page-1': { x: 10, y: 10, width: 30, height: 30 } } }),
      );

      expect(screen.getByRole('img', { name: 'Detected watermark' })).toBeInTheDocument();
    });

    it('navigates pages with arrow keys and undoes the last box with Ctrl+Z', () => {
      const controller = makeController();
      renderStage(controller);
      const frame = screen.getByRole('group', { name: /Drag to mark a watermark/ });

      fireEvent.keyDown(frame, { key: 'ArrowRight' });
      fireEvent.keyDown(frame, { key: 'ArrowLeft' });
      fireEvent.keyDown(frame, { key: 'z', ctrlKey: true });

      expect(controller.goToAdjacentPage).toHaveBeenNthCalledWith(1, 1);
      expect(controller.goToAdjacentPage).toHaveBeenNthCalledWith(2, -1);
      expect(controller.undoLastBox).toHaveBeenCalledWith('page-1');
    });

    it.each([
      ['no_match', 'Watermark not found on this page'],
      ['skipped', 'No boxes on this page'],
    ] as const)('shows the %s badge for the active page preview', (status, text) => {
      renderStage(
        makeController({ previewUrl: 'blob:preview', previewImageId: 'page-1', previewStatus: status }),
      );

      expect(screen.getByRole('status')).toHaveTextContent(text);
    });

    it('hides the status badge when the preview belongs to another page', () => {
      renderStage(
        makeController({ previewUrl: 'blob:preview', previewImageId: 'page-2', previewStatus: 'no_match' }),
      );

      expect(screen.queryByRole('status')).toBeNull();
    });
  },
);

describe.each(['classic', 'noir'] as const)('DewatermarkThumbStrip (%s)', (variant) => {
  it('shows box counts, batch status glyphs and skipped-sample markers', () => {
    renderStage(
      makeController({
        boxesByImage: { 'page-2': [{ x: 0, y: 0, width: 20, height: 20 }, { x: 5, y: 5, width: 20, height: 20 }] },
        statusByImageId: { 'page-1': 'cleaned', 'page-2': 'no_match' },
        skippedSampleIds: ['page-2'],
      }),
      variant,
    );

    expect(screen.getByRole('img', { name: 'Cleaned' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Not matched' })).toBeInTheDocument();
    expect(
      screen.getByRole('img', { name: 'Not used: the watermark was not matched on this sample' }),
    ).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
  });
});
