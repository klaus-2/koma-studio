// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AioExecuteActionsRow from './AioExecuteActionsRow';
import { DEFAULT_FILTERS } from '@/constants/dashboard.constants';
import { createDirectPageFile } from '@/utils/page-source';
import * as stitch from '@/components/dashboard/stitch/stitchRender';
import { changePageLinks } from '../hooks/aio-page-links';
import { useAioBatchPauseStore } from '../stores/aio-batch-pause-store';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useUiShellStore } from '../stores/ui-shell-store';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

describe('AioExecuteActionsRow', () => {
  beforeEach(() => {
    useAioBatchPauseStore.getState().reset();
    useUiShellStore.setState({ processing: false });
    useAioPipelineStore.setState({ aioAbortController: new AbortController() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAioPipelineStore.getState().clearAioExecutionState();
    useAioPipelineStore.getState().invalidateAioPipelineHistory();
    useImageCollectionStore.setState({ images: [], activeId: null });
  });

  it('keeps pause and stop out of page composition and allows the next batch', async () => {
    useAioPipelineStore.getState().clearAioExecutionState();
    const images = ['7', '8'].map((id) => ({
      id, url: '', file: createDirectPageFile(new File([id], id + '.png')),
      width: 40, height: 30, rotation: 0, filters: DEFAULT_FILTERS,
    }));
    useImageCollectionStore.setState({ images });
    const promise = Promise.resolve({ blob: new Blob(['group']), width: 40, height: 60 });
    vi.spyOn(stitch, 'runRenderJob').mockReturnValue({ promise, cancel: vi.fn() });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:strip');
    const pending = changePageLinks(images, (key) => key);
    const { container } = render(<AioExecuteActionsRow subMode="auto" runActive onStop={vi.fn()} />);
    expect(useUiShellStore.getState().processing).toBe(true);
    const controls = container.querySelectorAll('button');
    await act(async () => { await pending; });
    expect(controls).toHaveLength(0);
    expect(useImageCollectionStore.getState().images[0]?.linkedPages).toHaveLength(2);
    expect(useAioBatchPauseStore.getState().pausePhase).toBe('idle');
    expect(useUiShellStore.getState().processing).toBe(false);
    act(() => { useAioPipelineStore.getState().beginAioExecution('auto', 1, ['detectText'], 'Run'); });
    expect(screen.getByRole('button', { name: /dashboard.dashboardExecute.stop/ })).toBeInTheDocument();
  });

  it('places pause before stop inside the execute row while a run is active', () => {
    useUiShellStore.setState({ processing: true });
    const { container } = render(
      <AioExecuteActionsRow subMode="auto" runActive onStop={() => {}} />,
    );
    const row = container.querySelector('.koma-aio-execute__row');
    expect(row).not.toBeNull();
    const pause = screen.getByRole('button', { name: 'dashboard.aio.pause' });
    const stop = screen.getByRole('button', {
      name: /dashboard.dashboardExecute.stop/,
    });
    expect(row?.contains(pause)).toBe(true);
    expect(row?.contains(stop)).toBe(true);
    expect(
      pause.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('renders only the pause control when no cloud run is active', () => {
    useUiShellStore.setState({ processing: true });
    const { container } = render(
      <AioExecuteActionsRow subMode="auto" runActive={false} onStop={() => {}} />,
    );
    expect(
      screen.getByRole('button', { name: 'dashboard.aio.pause' }),
    ).toBeInTheDocument();
    expect(
      container.querySelector('.koma-aio-execute__btn--stop'),
    ).toBeNull();
  });

  it('renders only the stop control in the manual sub-mode', () => {
    useUiShellStore.setState({ processing: true });
    const { container } = render(
      <AioExecuteActionsRow subMode="manual" runActive onStop={() => {}} />,
    );
    expect(
      container.querySelector('.koma-aio-execute__btn--pause'),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: /dashboard.dashboardExecute.stop/ }),
    ).toBeInTheDocument();
  });

  it('renders an empty row when neither control applies', () => {
    const { container } = render(
      <AioExecuteActionsRow subMode="auto" runActive={false} onStop={() => {}} />,
    );
    const row = container.querySelector('.koma-aio-execute__row');
    expect(row).not.toBeNull();
    expect(row?.childElementCount).toBe(0);
  });

  it('forwards the stop click to the handler', () => {
    useUiShellStore.setState({ processing: true });
    const onStop = vi.fn();
    render(
      <AioExecuteActionsRow subMode="auto" runActive onStop={onStop} />,
    );
    fireEvent.click(
      screen.getByRole('button', { name: /dashboard.dashboardExecute.stop/ }),
    );
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('keeps resume beside stop while the run is paused', () => {
    useUiShellStore.setState({ processing: true });
    useAioBatchPauseStore.getState().requestPause();
    useAioBatchPauseStore.getState().markPaused();
    useUiShellStore.setState({ processing: false });
    render(
      <AioExecuteActionsRow subMode="auto" runActive onStop={() => {}} />,
    );
    expect(
      screen.getByRole('button', { name: 'dashboard.aio.resume' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /dashboard.dashboardExecute.stop/ }),
    ).toBeInTheDocument();
  });
});
