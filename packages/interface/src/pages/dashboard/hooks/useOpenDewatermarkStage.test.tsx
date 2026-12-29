import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import type { ToolMode } from '@/types/dashboard.types';
import { useStatusStore } from '../stores/status-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import {
  useOpenDewatermarkStage,
  useReturnFromDewatermarkStage,
} from './useOpenDewatermarkStage';

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nProvider>{children}</I18nProvider>
);

const applyMode = (mode: ToolMode): void => {
  useUiShellStore.getState().setMode(mode);
};

beforeEach(() => {
  setDesktopBridgeProvider({ desktop: null });
  useUiShellStore.setState({
    mode: 'aio',
    watermarkSubMode: 'apply',
    dewatermarkReturnMode: null,
  });
  useStatusStore.setState({ statusMessage: 'Loaded 2 de-watermarked pages into the workspace.' });
});

describe('ui shell dewatermark session state', () => {
  it('stores the watermark tab and return mode without touching the aio sub-mode', () => {
    useUiShellStore.getState().setWatermarkSubMode('remove');
    useUiShellStore.getState().setDewatermarkReturnMode('cleaner');

    const state = useUiShellStore.getState();
    expect(state.watermarkSubMode).toBe('remove');
    expect(state.dewatermarkReturnMode).toBe('cleaner');
    expect(state.subMode).toBe('auto');
  });
});

describe('useOpenDewatermarkStage', () => {
  it('records the current mode, switches through handleModeChange, and selects Remove', () => {
    const handleModeChange = vi.fn(applyMode);
    const { result } = renderHook(() => useOpenDewatermarkStage(handleModeChange));

    act(() => {
      result.current();
    });

    expect(handleModeChange).toHaveBeenCalledWith('watermark');
    expect(useUiShellStore.getState().mode).toBe('watermark');
    expect(useUiShellStore.getState().watermarkSubMode).toBe('remove');
    expect(useUiShellStore.getState().dewatermarkReturnMode).toBe('aio');
  });

  it('does not replace the return mode when already on the watermark workspace', () => {
    useUiShellStore.setState({ mode: 'watermark', dewatermarkReturnMode: 'translator' });
    const handleModeChange = vi.fn(applyMode);
    const { result } = renderHook(() => useOpenDewatermarkStage(handleModeChange));

    act(() => {
      result.current();
    });

    expect(useUiShellStore.getState().dewatermarkReturnMode).toBe('translator');
    expect(useUiShellStore.getState().watermarkSubMode).toBe('remove');
  });

  it('restores the previous return mode when the mode switch is refused', () => {
    useUiShellStore.setState({ dewatermarkReturnMode: 'cleaner' });
    const handleModeChange = vi.fn();
    const { result } = renderHook(() => useOpenDewatermarkStage(handleModeChange));

    act(() => {
      result.current();
    });

    expect(handleModeChange).toHaveBeenCalledWith('watermark');
    expect(useUiShellStore.getState().mode).toBe('aio');
    expect(useUiShellStore.getState().watermarkSubMode).toBe('apply');
    expect(useUiShellStore.getState().dewatermarkReturnMode).toBe('cleaner');
  });
});

describe('useReturnFromDewatermarkStage', () => {
  it('drops a previous return destination when leaving the editor without sending', () => {
    useUiShellStore.setState({ mode: 'watermark', dewatermarkReturnMode: 'aio' });
    applyMode('cleaner');
    applyMode('watermark');
    expect(useUiShellStore.getState().dewatermarkReturnMode).toBeNull();
  });

  it('returns to the recorded mode and replaces the sent status', () => {
    useUiShellStore.setState({ mode: 'watermark', dewatermarkReturnMode: 'aio', dewatermarkBeforeAio: true });
    const handleModeChange = vi.fn(applyMode);
    const { result } = renderHook(() => useReturnFromDewatermarkStage(handleModeChange), {
      wrapper,
    });

    act(() => {
      result.current(3);
    });

    expect(handleModeChange).toHaveBeenCalledWith('aio');
    expect(useUiShellStore.getState().dewatermarkBeforeAio).toBe(false);
    expect(useUiShellStore.getState().mode).toBe('aio');
    expect(useUiShellStore.getState().dewatermarkReturnMode).toBeNull();
    expect(useStatusStore.getState().statusMessage).toBe(
      'Loaded 3 cleaned pages. Back to AIO — All in One.',
    );
  });

  it('leaves the sent status alone when no return mode is recorded', () => {
    useUiShellStore.setState({ mode: 'watermark', dewatermarkReturnMode: null });
    const handleModeChange = vi.fn(applyMode);
    const { result } = renderHook(() => useReturnFromDewatermarkStage(handleModeChange), {
      wrapper,
    });

    act(() => {
      result.current(2);
    });

    expect(handleModeChange).not.toHaveBeenCalled();
    expect(useUiShellStore.getState().mode).toBe('watermark');
    expect(useStatusStore.getState().statusMessage).toBe(
      'Loaded 2 de-watermarked pages into the workspace.',
    );
  });
});
