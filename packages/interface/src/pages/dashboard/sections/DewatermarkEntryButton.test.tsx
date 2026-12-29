import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { createDirectPageFile } from '@/utils/page-source';
import type { LoadedImage, ToolMode } from '@/types/dashboard.types';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import DewatermarkEntryButton from './DewatermarkEntryButton';

const handleModeChange = vi.fn((mode: ToolMode) => {
  useUiShellStore.getState().setMode(mode);
});

vi.mock('../context/DashboardActionsContext', () => ({
  useDashboardShellActions: () => ({ handleModeChange }),
}));

const page: LoadedImage = {
  id: 'img-1',
  file: createDirectPageFile(new File([new Uint8Array([1])], 'page.png', { type: 'image/png' })),
  url: 'blob:page-1',
  width: 100,
  height: 100,
  rotation: 0,
  filters: {
    brightness: 1,
    contrast: 1,
    saturation: 1,
    sharpen: 0,
    levels: { black: 0, white: 255, gamma: 1 },
    grayscale: false,
    inverted: false,
  },
};

beforeEach(() => {
  setDesktopBridgeProvider({ desktop: null });
  handleModeChange.mockClear();
  useImageCollectionStore.setState({ images: [] });
  useUiShellStore.setState({
    mode: 'aio',
    subMode: 'auto',
    dewatermarkBeforeAio: false,
    processing: false,
    watermarkSubMode: 'apply',
    dewatermarkReturnMode: null,
  });
});

describe('DewatermarkEntryButton', () => {
  it('shows the disabled entry and explains how to start before loading pages', () => {
    const rendered = render(
      <I18nProvider>
        <DewatermarkEntryButton />
      </I18nProvider>,
    );
    expect(rendered.getByText('Remove watermarks first')).toBeTruthy();
    expect(rendered.getByText('Load a page or chapter to get started.')).toBeTruthy();
    expect(rendered.getByRole('button', { name: 'Select areas manually' })).toHaveProperty('disabled', true);
    expect(rendered.getByRole('checkbox')).toHaveProperty('disabled', true);
    rendered.unmount();
  });

  it('opts in only for an automatic run with multiple pages', () => {
    useImageCollectionStore.setState({ images: [page, { ...page, id: 'img-2' }] });
    const rendered = render(<I18nProvider><DewatermarkEntryButton /></I18nProvider>);
    const auto = rendered.getByRole('checkbox', { name: 'Automatically on the next run' });
    expect(useUiShellStore.getState().dewatermarkBeforeAio).toBe(false);
    fireEvent.click(auto);
    expect(useUiShellStore.getState().dewatermarkBeforeAio).toBe(true);
    expect(handleModeChange).not.toHaveBeenCalled();
    rendered.unmount();
  });

  it('opens the remove-watermark stage when pages are loaded', () => {
    useImageCollectionStore.setState({ images: [page] });
    const rendered = render(
      <I18nProvider>
        <DewatermarkEntryButton />
      </I18nProvider>,
    );

    expect(rendered.getByRole('checkbox').hasAttribute('disabled')).toBe(true);
    const button = rendered.getByRole('button', { name: 'Select areas manually' });
    expect(button.getAttribute('title')).toBe(
      'Clean repeated watermarks before running AIO, Cleaner or Translator.',
    );
    fireEvent.click(button);

    expect(handleModeChange).toHaveBeenCalledWith('watermark');
    expect(useUiShellStore.getState().watermarkSubMode).toBe('remove');
    expect(useUiShellStore.getState().dewatermarkReturnMode).toBe('aio');
    rendered.unmount();
  });
});
