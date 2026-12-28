import { fireEvent, render, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { useUiShellStore } from '@/pages/dashboard/stores/ui-shell-store';
import { useCleanerStore } from '@/pages/dashboard/stores/cleaner-store';
import WatermarkWorkspace from '../watermark/WatermarkWorkspace';
import DewatermarkWorkspaceClassic from './DewatermarkWorkspaceClassic';
import DewatermarkWorkspaceNoir from '../noir/DewatermarkWorkspaceNoir';
import type {
  DewatermarkController,
  DewatermarkEstimateResult,
  DewatermarkPageStatus,
  DewatermarkRestoreSettings,
  DewatermarkResultEntry,
} from './dewatermarkTypes';

const controllerRef = vi.hoisted((): { current: DewatermarkController | null } => ({
  current: null,
}));

vi.mock('@/pages/dashboard/context/DashboardActionsContext', () => ({
  useDashboardShellActions: () => ({ handleModeChange: vi.fn() }),
}));

vi.mock('./useDewatermarkController', () => ({
  useDewatermarkController: () => {
    if (!controllerRef.current) {
      throw new Error('Dewatermark controller mock is not initialized');
    }
    return controllerRef.current;
  },
}));

const baseProps = {
  images: [],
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

const skins = [
  ['classic', DewatermarkWorkspaceClassic],
  ['noir', DewatermarkWorkspaceNoir],
] as const;

const estimateFixture = (): DewatermarkEstimateResult => ({
  templateId: 'tpl-1',
  bbox: { x: 10, y: 20, width: 80, height: 40 },
  sampleCount: 4,
  referenceWidth: 800,
  referenceHeight: 1200,
  coverageRatio: 0.1,
  meanAlpha: 0.4,
  maxAlpha: 0.7,
  confidence: 0.82,
  alphaPreviewDataUrl: 'data:image/png;base64,aaa',
  colorPreviewDataUrl: 'data:image/png;base64,bbb',
  offsets: [],
  skippedPages: [2],
  warnings: ['low_sample_count'],
});

const resultEntry = (
  id: string,
  status: DewatermarkPageStatus,
  matchScore: number,
): DewatermarkResultEntry => ({
  sourceImageId: id,
  name: `${id}.png`,
  blob: new Blob(['x'], { type: 'image/png' }),
  previewUrl: `blob:${id}`,
  status,
  matches: status === 'cleaned' ? 1 : 0,
  offsetX: 0,
  offsetY: 0,
  matchScore,
});

const createController = (
  overrides: Partial<DewatermarkController> = {},
): DewatermarkController => {
  const restoreSettings: DewatermarkRestoreSettings = {
    strength: 1,
    alphaThreshold: 0.03,
    dehalo: 0.25,
    fillOpaque: true,
    offsetX: 0,
    offsetY: 0,
  };
  return {
    activeImage: null,
    activeImageId: 'page-1',
    activeImageUrl: null,
    setActiveImageId: vi.fn(),
    goToAdjacentPage: vi.fn(),
    selectedSampleIds: ['page-1', 'page-2'],
    selectedSampleIdSet: new Set(['page-1', 'page-2']),
    toggleSampleId: vi.fn(),
    selectAllSamples: vi.fn(),
    boxesByImage: { 'page-1': [{ x: 1, y: 2, width: 30, height: 20 }] },
    totalBoxCount: 2,
    boxedPageCount: 2,
    addBox: vi.fn(),
    removeBox: vi.fn(),
    undoLastBox: vi.fn(),
    clearPageBoxes: vi.fn(),
    clearAllBoxes: vi.fn(),
    alignment: 'fixed',
    setAlignment: vi.fn(),
    searchRadius: 64,
    setSearchRadius: vi.fn(),
    minMatchScore: 0.18,
    setMinMatchScore: vi.fn(),
    maxAlpha: 0.78,
    setMaxAlpha: vi.fn(),
    neutralColor: true,
    setNeutralColor: vi.fn(),
    restoreSettings,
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
    handleDiscardRepair: vi.fn(),
    handleApplyBatch: vi.fn(async () => undefined),
    handleCancel: vi.fn(),
    handleResetTemplate: vi.fn(),
    handleDownloadZip: vi.fn(async () => undefined),
    handleSendToWorkspace: vi.fn(),
    ...overrides,
  };
};

const renderSkin = (Component: (typeof skins)[number][1], hostId: string) => {
  const host = document.createElement('div');
  host.id = hostId;
  document.body.appendChild(host);
  const rendered = render(
    <I18nProvider>
      <Component {...baseProps} toolboxHostId={hostId} />
    </I18nProvider>,
  );
  return {
    host,
    rendered,
    cleanup: () => {
      rendered.unmount();
      host.remove();
    },
  };
};

beforeAll(() => setDesktopBridgeProvider({ desktop: null }));

beforeEach(() => {
  useUiShellStore.setState({ watermarkSubMode: 'apply', dewatermarkReturnMode: null });
  controllerRef.current = createController();
});

describe('DewatermarkWorkspace Classic/Noir parity', () => {
  it.each(skins)('%s renders the empty state and toolbox controls via portal', (_skin, Component) => {
    const view = renderSkin(Component, `test-dw-toolbox-${_skin}`);
    expect(view.host.querySelectorAll('button').length).toBeGreaterThan(0);
    expect(view.rendered.container.querySelectorAll('button').length).toBeGreaterThan(0);
    view.cleanup();
  });

  it.each(skins)('%s exposes the five alignment modes and match controls', (_skin, Component) => {
    const view = renderSkin(Component, `test-dw-align-${_skin}`);
    const scope = within(view.host);
    const select = scope.getByLabelText('Watermark position');
    expect(select).toBeInstanceOf(HTMLSelectElement);
    if (!(select instanceof HTMLSelectElement)) {
      view.cleanup();
      return;
    }
    expect([...select.options].map((option) => option.value)).toEqual([
      'fixed',
      'nearby',
      'vertical',
      'anywhere',
      'manual',
    ]);
    expect(scope.getByText('Same coordinates on every page.')).toBeTruthy();
    expect(scope.getByLabelText(/Minimum match score/)).toBeTruthy();
    expect(scope.queryByLabelText(/Shift search radius/)).toBeNull();
    expect(scope.getByText('Boxes 2 · Pages 2')).toBeTruthy();
    expect(scope.getByRole('button', { name: 'Clear page boxes' })).toBeTruthy();
    expect(scope.getByRole('button', { name: 'Clear all boxes' })).toBeTruthy();
    view.cleanup();
  });

  it.each(skins)(
    '%s shows the search radius only for nearby and keeps the score available in manual',
    (_skin, Component) => {
      controllerRef.current = createController({ alignment: 'nearby' });
      const nearby = renderSkin(Component, `test-dw-nearby-${_skin}`);
      expect(within(nearby.host).getByLabelText(/Shift search radius/)).toBeTruthy();
      expect(within(nearby.host).getByText('Moves a little between pages.')).toBeTruthy();
      nearby.cleanup();

      controllerRef.current = createController({ alignment: 'manual', totalBoxCount: 1 });
      const manual = renderSkin(Component, `test-dw-manual-${_skin}`);
      const fill = within(manual.host).getByRole('button', { name: 'Fill selected areas with Cleaner' });
      expect(fill).toHaveProperty('disabled', false);
      fireEvent.click(fill);
      expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('cleaner');
      const qwen = within(manual.host).getByRole('button', { name: /Qwen-Image/ });
      expect(qwen).toHaveProperty('disabled', false);
      fireEvent.click(qwen);
      expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('qwen');
      const selected = useCleanerStore.getState().cleanerAiModelKey;
      fireEvent.click(within(manual.host).getByRole('button', { name: 'Manage models' }));
      expect(useCleanerStore.getState().cleanerAiModelManagerOpen).toBe(true);
      expect(useCleanerStore.getState().cleanerAiModelKey).toBe(selected);
      useCleanerStore.getState().setCleanerAiModelManagerOpen(false);
      const repair = new File(['repair'], 'repair.png', { type: 'image/png' });
      const input = manual.host.querySelector('input[type="file"]');
      if (!(input instanceof HTMLInputElement)) throw new Error('Missing repair input');
      fireEvent.change(input, { target: { files: [repair] } });
      expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith(repair);
      fireEvent.change(within(manual.host).getByLabelText(/Minimum match score/), { target: { value: '0.42' } });
      expect(controllerRef.current.setMinMatchScore).toHaveBeenCalledWith(0.42);
      expect(within(manual.host).queryByLabelText(/Shift search radius/)).toBeNull();
      expect(
        within(manual.host).getByText(
          'Mark the same logo twice to estimate it. For one mark, try Cleaner or Qwen-Image.',
        ),
      ).toBeTruthy();
      manual.cleanup();
    },
  );

  it.each(skins)('%s shows restore warnings, fill-opaque, and no auto-align toggle', (_skin, Component) => {
    controllerRef.current = createController({ estimate: estimateFixture() });
    const view = renderSkin(Component, `test-dw-restore-${_skin}`);
    const scope = within(view.host);
    expect(scope.getByText(/Fewer than 5 sample pages/)).toBeTruthy();
    expect(scope.getByText(/1 sample pages were skipped/)).toBeTruthy();
    expect(scope.getByLabelText('Fill near-opaque strokes')).toBeTruthy();
    expect(scope.getByText(/Inpaints watermark pixels/)).toBeTruthy();
    expect(scope.queryByLabelText(/Re-align per page/)).toBeNull();
    expect(scope.getByLabelText(/Removal strength/)).toBeTruthy();
    view.cleanup();
  });

  it.each(skins)(
    '%s lists status chips and disables send when nothing was cleaned',
    (_skin, Component) => {
      controllerRef.current = createController({
        results: [
          resultEntry('page-1', 'cleaned', 0.91),
          resultEntry('page-2', 'no_match', 0.12),
          resultEntry('page-3', 'skipped', 0),
        ],
        needsReviewCount: 2,
        cleanedCount: 1,
      });
      const cleaned = renderSkin(Component, `test-dw-results-${_skin}`);
      const output = within(cleaned.rendered.container);
      expect(output.getByText('2 pages need review')).toBeTruthy();
      expect(output.getByTitle('Match score 91%').textContent).toBe('Cleaned');
      expect(output.getByTitle('Match score 12%').textContent).toBe('Not matched');
      expect(output.getByTitle('Match score 0%').textContent).toBe('Skipped');
      expect(output.queryByText(/dx /)).toBeNull();
      expect(output.getByRole('button', { name: /Send to workspace/ })).toHaveProperty(
        'disabled',
        false,
      );
      cleaned.cleanup();

      controllerRef.current = createController({
        results: [resultEntry('page-2', 'no_match', 0.1)],
        needsReviewCount: 1,
        cleanedCount: 0,
      });
      const blocked = renderSkin(Component, `test-dw-nosend-${_skin}`);
      expect(
        within(blocked.rendered.container).getByRole('button', { name: /Send to workspace/ }),
      ).toHaveProperty('disabled', true);
      blocked.cleanup();
    },
  );

  it('switches between Apply Watermark and Remove Watermark tabs', () => {
    const host = document.createElement('div');
    host.id = 'test-wm-mode-host';
    document.body.appendChild(host);

    const rendered = render(
      <I18nProvider>
        <WatermarkWorkspace {...baseProps} toolboxHostId="test-wm-mode-host" />
      </I18nProvider>,
    );

    const tabs = rendered.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    if (tabs[1]) {
      fireEvent.click(tabs[1]);
    }
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

    rendered.unmount();
    host.remove();
  });

  it('keeps the apply workspace mounted while a batch is processing', () => {
    const host = document.createElement('div');
    host.id = 'test-wm-busy-host';
    document.body.appendChild(host);

    const rendered = render(
      <I18nProvider>
        <WatermarkWorkspace {...baseProps} processing toolboxHostId="test-wm-busy-host" />
      </I18nProvider>,
    );

    const tabs = rendered.getAllByRole('tab');
    expect(tabs[1]).toHaveProperty('disabled', true);
    if (tabs[1]) fireEvent.click(tabs[1]);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    rendered.unmount();
    host.remove();
  });
});
