import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getPaletteActions } from '@/shortcuts/paletteActions';
import type { ToolMode } from '@/types/dashboard.types';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useCommandPaletteRegistration } from './use-command-palette-registration';

beforeEach(() => {
  useUiShellStore.setState({
    mode: 'cleaner',
    watermarkSubMode: 'apply',
    dewatermarkReturnMode: null,
  });
});

describe('useCommandPaletteRegistration', () => {
  it('registers Remove watermarks first next to the watermark mode action', () => {
    const handleModeChange = vi.fn((mode: ToolMode) => {
      useUiShellStore.getState().setMode(mode);
    });

    renderHook(() =>
      useCommandPaletteRegistration({
        handleModeChange,
        handleToolsToggle: vi.fn(),
        openShortcutCenter: vi.fn(),
      }),
    );

    const ids = getPaletteActions().map((action) => action.id);
    const watermarkIndex = ids.indexOf('mode.watermark');
    expect(watermarkIndex).toBeGreaterThanOrEqual(0);
    expect(ids[watermarkIndex + 1]).toBe('dewatermark.removeFirst');

    const action = getPaletteActions().find((entry) => entry.id === 'dewatermark.removeFirst');
    expect(action?.titleKey).toBe('dewatermark.entry.removeFirst');
    action?.run();

    expect(handleModeChange).toHaveBeenCalledWith('watermark');
    expect(useUiShellStore.getState().watermarkSubMode).toBe('remove');
    expect(useUiShellStore.getState().dewatermarkReturnMode).toBe('cleaner');
  });
});
