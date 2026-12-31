import { act, fireEvent, render, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { useUiShellStore } from '@/pages/dashboard/stores/ui-shell-store';
import { modelStore } from '@/stores/model-store';
import { buildModelInstallStates } from '@/models/model-storage';
import { IMAGE_EDIT_MODELS_REGISTRY } from '@/models/translation-models-registry';
import { QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';
import { createDirectPageFile } from '@/utils/page-source';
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

const install = vi.fn<(id: string) => Promise<void>>();
const cancel = vi.fn<(id: string) => Promise<void>>();
const available = vi.hoisted(() => vi.fn<(id: string, signal: AbortSignal) => Promise<boolean>>());
vi.mock('./dewatermarkApi', () => ({ checkQwenAvailability: available }));

vi.mock('@/pages/dashboard/context/DashboardActionsContext', () => ({
  useDashboardModelsActions: () => ({ installTranslationModel: install, cancelTranslationModel: cancel }),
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
    selectSampleRange: vi.fn(),
    selectAllSamples: vi.fn(),
    clearSamples: vi.fn(),
    batchIncludedIds: ['page-1', 'page-2'],
    batchIncludedIdSet: new Set(['page-1', 'page-2']),
    toggleBatchIncluded: vi.fn(),
    selectBatchRange: vi.fn(),
    allBoxed: false, largeCleanerBatch: false, toggleAllBoxedPages: vi.fn(),
    clearBatchIncluded: vi.fn(),
    batchSuggestedPages: 0,
    stripSelection: 'samples',
    setStripSelection: vi.fn(),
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
    pendingByModel: { cleaner: 0, qwen: 0 },
    handleLocateAreas: vi.fn(),
    resolvePrevious: vi.fn(),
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
  install.mockReset().mockResolvedValue(undefined);
  cancel.mockReset().mockResolvedValue(undefined);
  available.mockReset().mockResolvedValue(true);
  modelStore.setState({ entries: buildModelInstallStates(IMAGE_EDIT_MODELS_REGISTRY, []) });
});

describe('DewatermarkWorkspace Classic/Noir parity', () => {
  it.each(skins)('%s renders the empty state and toolbox controls via portal', (_skin, Component) => {
    const view = renderSkin(Component, `test-dw-toolbox-${_skin}`);
    expect(view.host.querySelectorAll('button').length).toBeGreaterThan(0);
    expect(view.rendered.container.querySelectorAll('button').length).toBeGreaterThan(0);
    view.cleanup();
  });

  it.each(skins)('%s freezes the selections while an estimate is running', (skin, Component) => {
    controllerRef.current = createController({ estimating: true });
    const view = renderSkin(Component, 'busy-' + skin);
    const scope = within(view.host);
    for (const name of ['Clear page boxes', 'Clear all boxes', 'Use all pages']) {
      expect(scope.getByRole('button', { name })).toBeDisabled();
    }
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
      expect(within(manual.host).getByRole('button', { name: 'Find matching areas' })).toBeDisabled();
      fireEvent.change(within(manual.host).getByLabelText('Repair model'), { target: { value: 'qwen' } });
      const qwen = within(manual.host).getByRole('button', { name: /Install Qwen-Image/ });
      expect(qwen).toHaveProperty('disabled', false);
      expect(within(manual.host).queryByText('Manage models')).toBeNull();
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

  it.each(skins)('%s installs only Qwen, reports progress, supports cancellation and checks readiness', async (skin, Component) => {
    controllerRef.current = createController({ alignment: 'manual', totalBoxCount: 1 });
    const view = renderSkin(Component, 'qwen-' + skin);
    const scope = within(view.host);
    const entry = modelStore.getState().entries[QWEN_TURBO_ID];
    if (!entry) throw new Error('Missing Qwen registry entry');
    fireEvent.change(scope.getByLabelText('Repair model'), { target: { value: 'qwen' } });
    await act(async () => { fireEvent.click(scope.getByRole('button', { name: /Install Qwen-Image/ })); });
    expect(install.mock.calls).toEqual([[QWEN_TURBO_ID]]);
    expect(controllerRef.current.handleRepairPage).not.toHaveBeenCalled();
    act(() => modelStore.setState({ entries: { [QWEN_TURBO_ID]: {
      ...entry, status: 'downloading', progress: {
        modelId: QWEN_TURBO_ID, percent: 52, bytesDownloaded: 52, totalBytes: 100, speedBytesPerSecond: 4, attempt: 1,
      },
    } } }));
    expect(scope.getByRole('progressbar')).toHaveProperty('value', 52);
    await act(async () => { fireEvent.click(scope.getByRole('button', { name: 'Cancel' })); });
    expect(cancel.mock.calls).toEqual([[QWEN_TURBO_ID]]);
    act(() => modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'failed', error: 'Disk full' } } }));
    expect(scope.getByRole('alert').textContent).toBe('Disk full');
    available.mockResolvedValueOnce(false);
    act(() => modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'installed' } } }));
    const complete = await scope.findByRole('button', { name: 'Complete Qwen-Image installation' });
    await act(async () => { fireEvent.click(complete); });
    expect(install).toHaveBeenCalledTimes(2);
    act(() => modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'queued' } } }));
    act(() => modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'installed' } } }));
    fireEvent.click(await scope.findByRole('button', { name: 'Repair with Qwen-Image' }));
    expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('qwen');
    view.cleanup();
  });

  it.each(skins)('%s exposes Qwen search and batch repair in Anywhere mode', async (skin, Component) => {
    const entry = modelStore.getState().entries[QWEN_TURBO_ID];
    if (!entry) throw new Error('Missing Qwen registry entry');
    modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'installed' } } });
    controllerRef.current = createController({
      alignment: 'anywhere', estimate: estimateFixture(), boxedPageCount: 3, pendingByModel: { cleaner: 2, qwen: 2 },
    });
    const view = renderSkin(Component, 'anywhere-' + skin);
    const scope = within(view.host);
    fireEvent.click(await scope.findByRole('button', { name: 'Find matching areas' }));
    expect(controllerRef.current.handleLocateAreas).toHaveBeenCalledOnce();
    fireEvent.click(scope.getByRole('button', { name: 'Repair pending pages with Cleaner (2)' }));
    expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('cleaner', true);
    fireEvent.change(scope.getByLabelText('Repair model'), { target: { value: 'qwen' } });
    fireEvent.click(await scope.findByRole('button', { name: 'Repair pending pages with Qwen (2)' }));
    expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('qwen', true);
    expect(scope.getByRole('checkbox', { name: 'Include all pages with boxes' })).toBeTruthy();
    expect(scope.getByText('Ctrl-click a thumbnail to toggle it in the active list. Shift-click to select a range.')).toBeTruthy();
    expect(scope.getByRole('button', { name: 'Repair with Qwen-Image' })).toBeTruthy();
    view.cleanup();
  });

  it.each(skins)('%s keeps the Qwen resume action when one included page remains', async (skin, Component) => {
    const entry = modelStore.getState().entries[QWEN_TURBO_ID];
    if (!entry) throw new Error('Missing Qwen registry entry');
    modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'installed' } } });
    controllerRef.current = createController({
      alignment: 'anywhere',
      estimate: estimateFixture(),
      boxedPageCount: 5,
      batchIncludedIds: ['page-1', 'page-2', 'page-3', 'page-4', 'page-5'],
      pendingByModel: { cleaner: 1, qwen: 1 },
      batchSuggestedPages: 0,
    });
    const view = renderSkin(Component, 'resume-' + skin);
    const scope = within(view.host);
    fireEvent.change(scope.getByLabelText('Repair model'), { target: { value: 'qwen' } });
    fireEvent.click(await scope.findByRole('button', { name: 'Repair pending pages with Qwen (1)' }));
    expect(scope.getByText('5 included · 4 done · 1 pending')).toBeTruthy();
    expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('qwen', true);
    view.cleanup();
  });

  it.each(skins)('%s asks before filling a large area with Cleaner', (skin, Component) => {
    controllerRef.current = createController({
      alignment: 'manual', activeImage: {
        id: 'page-1', file: createDirectPageFile(new File(['image'], 'face.png')), url: 'blob:input',
        width: 566, height: 566, rotation: 0,
        filters: { brightness: 1, contrast: 1, saturation: 1, sharpen: 0, levels: { black: 0, white: 255, gamma: 1 }, grayscale: false, inverted: false },
      },
      boxesByImage: { 'page-1': [{ x: 6, y: 0, width: 491, height: 149 }] },
    });
    const view = renderSkin(Component, 'cleaner-' + skin);
    const scope = within(view.host);
    fireEvent.click(scope.getByRole('button', { name: 'Fill selected areas with Cleaner' }));
    expect(scope.getByText(/erase faces/)).toBeTruthy();
    expect(controllerRef.current.handleRepairPage).not.toHaveBeenCalled();
    fireEvent.click(scope.getByRole('button', { name: 'Fill anyway' }));
    expect(controllerRef.current.handleRepairPage).toHaveBeenCalledWith('cleaner');
    view.cleanup();
  });

  it.each(skins)('%s disables repair actions until the previous result is kept or discarded', async (skin, Component) => {
    const entry = modelStore.getState().entries[QWEN_TURBO_ID];
    if (!entry) throw new Error('Missing Qwen registry entry');
    modelStore.setState({ entries: { [QWEN_TURBO_ID]: { ...entry, status: 'installed' } } });
    controllerRef.current = createController({
      alignment: 'manual',
      reviewPending: true,
      pendingByModel: { cleaner: 1, qwen: 1 },
      results: [{ ...resultEntry('page-1', 'cleaned', 0), matchScore: null, previousResult: true, repairSource: 'qwen' }],
    });
    const view = renderSkin(Component, 'review-repair-' + skin);
    const toolbox = within(view.host);
    const output = within(view.rendered.container);
    expect(toolbox.getByRole('button', { name: 'Redo this page with Cleaner' })).toBeDisabled();
    fireEvent.change(toolbox.getByLabelText('Repair model'), { target: { value: 'qwen' } });
    expect(await toolbox.findByRole('button', { name: 'Redo this page with Qwen' })).toHaveProperty('disabled', true);
    expect(toolbox.getByRole('button', { name: 'Repair pending pages with Qwen (1)' })).toHaveProperty('disabled', true);
    expect(toolbox.queryByRole('button', { name: 'Fill selected areas with Cleaner' })).toBeNull();
    expect(toolbox.getByRole('button', { name: 'Import edited page' })).toHaveProperty('disabled', true);
    expect(output.getByRole('button', { name: 'Keep previous result' })).toHaveProperty('disabled', false);
    fireEvent.click(output.getByRole('button', { name: 'Keep previous result' }));
    expect(controllerRef.current.resolvePrevious).toHaveBeenCalledWith('page-1', true);
    view.cleanup();
  });

  it.each(skins)('%s requires a decision on a previous repair before exporting', (skin, Component) => {
    controllerRef.current = createController({
      results: [{ ...resultEntry('page-1', 'cleaned', 0), matchScore: null, previousResult: true, repairSource: 'cleaner' }],
      cleanedCount: 1, reviewPending: true,
    });
    const view = renderSkin(Component, 'review-' + skin);
    const output = within(view.rendered.container);
    expect(output.getByText(/last repair failed/)).toBeTruthy();
    expect(output.getByText('Cleaner')).toBeTruthy();
    expect(output.getByRole('button', { name: /Send to workspace/ })).toHaveProperty('disabled', true);
    expect(output.getByRole('button', { name: /ZIP/ })).toHaveProperty('disabled', true);
    fireEvent.click(output.getByRole('button', { name: 'Keep previous result' }));
    expect(controllerRef.current.resolvePrevious).toHaveBeenCalledWith('page-1', true);
    view.cleanup();
  });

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
