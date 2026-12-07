import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import DashboardFooterClassic from './DashboardFooterClassic';
import DashboardFooterNoir from './noir/DashboardFooterNoir';
import { useDeferredRange } from './render-text-preview/useDeferredRange';
import { I18nProvider } from '../../i18n';
import { setDesktopBridgeProvider } from '../../lib/desktop-bridge';
import type { DesktopMiniBackendRuntimeState } from '../../types';

const RUNTIME_FALLBACK: DesktopMiniBackendRuntimeState = {
  status: 'fallback',
  source: 'downloaded-runtime',
  requestedProfile: 'nvidia-tensorrt',
  activeProfile: 'nvidia-cuda',
  statusMessage: 'Using CUDA fallback',
  runtimeArtifactsUrl: null,
  runtimeManifestUrl: null,
  runtimeArchiveUrl: null,
  installDir: null,
  downloadCacheDir: null,
  version: null,
  lastError: null,
  attempt: 1,
  maxAttempts: 1,
  exitCode: null,
  lastStderr: null,
  crashLogPath: null,
  progress: null,
  updatedAt: null,
  gpuName: 'RTX 4070',
  vramGb: 12,
};

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null });
});

describe('Classic & Noir skin parity', () => {
  it('renders identical runtime badge, memory meter, and status message in Classic and Noir footers', () => {
    const props = {
      statusMessage: 'Ready to process',
      statusMessageTone: 'info' as const,
      miniBackendRuntimeState: RUNTIME_FALLBACK,
      openBugReportModal: vi.fn(),
      openProjectExternalLink: vi.fn(),
      projectDiscordUrl: 'https://discord.example',
      projectWebsiteUrl: 'https://koma.example',
      openSettingsOnRuntimeTab: vi.fn(),
      memoryStats: {
        ram: { used: 512, total: 16384 },
        vram: { used: 1200, total: 12288 },
      },
    };

    const classic = render(
      <I18nProvider>
        <DashboardFooterClassic {...props} />
      </I18nProvider>,
    );
    expect(classic.getByText('Ready to process')).toBeTruthy();
    expect(classic.getByText(/Fallback/i)).toBeTruthy();
    expect(classic.getByText(/1\.2 GB/)).toBeTruthy();
    classic.unmount();

    const noir = render(
      <I18nProvider>
        <DashboardFooterNoir {...props} />
      </I18nProvider>,
    );
    expect(noir.getByText('Ready to process')).toBeTruthy();
    expect(noir.getByText(/Fallback/i)).toBeTruthy();
    expect(noir.getByText(/1\.2 GB/)).toBeTruthy();
    noir.unmount();
  });

  it('defers range commits during pointer drag and commits on pointer release', () => {
    const onChange = vi.fn();
    const { result } = renderHook(() => useDeferredRange({ value: 24, onChange }));

    const TestSlider = () => {
      const range = useDeferredRange({ value: 24, onChange });
      return (
        <input
          type="range"
          min={8}
          max={160}
          value={range.draft}
          onPointerDown={range.onPointerDown}
          onPointerUp={range.onPointerUp}
          onPointerCancel={range.onPointerCancel}
          onChange={range.onChange}
        />
      );
    };

    render(<TestSlider />);
    const slider = screen.getByRole('slider') as HTMLInputElement;

    act(() => {
      fireEvent.pointerDown(slider);
      fireEvent.change(slider, { target: { value: '48' } });
    });
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      fireEvent.pointerUp(slider);
    });
    expect(onChange).toHaveBeenCalledWith(48);
    expect(result.current.draft).toBe(24);
  });
});
