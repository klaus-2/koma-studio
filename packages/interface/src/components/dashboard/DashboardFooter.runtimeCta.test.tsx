// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { installJsdomBrowserStubs } from './renderTextPreviewTestSetup';
import { I18nProvider } from '../../i18n';
import type { AioDeviceInfo } from '../../models/aioStageCatalog';
import type { DesktopMiniBackendRuntimeState } from '../../types';
import {
  KNOWN_RUNTIME_PROFILES,
  formatRuntimeProfileCompactLabel,
} from '../runtime/runtime-profile-selection';
import DashboardFooterClassic from './DashboardFooterClassic';
import DashboardFooterNoir from './noir/DashboardFooterNoir';

const FALLBACK_STATE: DesktopMiniBackendRuntimeState = {
  status: 'fallback',
  statusMessage: null,
  requestedProfile: 'nvidia-cuda',
  activeProfile: 'cpu',
  source: 'bundled-core',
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
  gpuName: null,
  vramGb: null,
};

const GPU_DEVICE_INFO: AioDeviceInfo = {
  name: 'Discrete GPU',
  has_gpu: true,
  provider: 'cuda',
  vram_gb: 8,
};

const baseProps = {
  openBugReportModal: (): void => undefined,
  openProjectExternalLink: (): void => undefined,
  projectDiscordUrl: 'https://discord.example',
  projectWebsiteUrl: 'https://example.com',
};

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null });
});

beforeEach(() => {
  installJsdomBrowserStubs();
  window.sessionStorage.clear();
});

describe.each([
  ['classic', DashboardFooterClassic],
  ['noir', DashboardFooterNoir],
])('runtime CTA in the %s footer', (_name, Footer) => {
  it('offers a persistent CTA when the runtime is in fallback', () => {
    const openSettingsOnRuntimeTab = vi.fn();
    render(
      <I18nProvider>
        <Footer
          {...baseProps}
          miniBackendRuntimeState={FALLBACK_STATE}
          openSettingsOnRuntimeTab={openSettingsOnRuntimeTab}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByText('Fix configuration'));

    expect(openSettingsOnRuntimeTab).toHaveBeenCalledTimes(1);
  });

  it('surfaces the CPU-with-GPU alert from the device info already in the footer', async () => {
    render(
      <I18nProvider>
        <Footer
          {...baseProps}
          miniBackendRuntimeState={FALLBACK_STATE}
          aioDeviceInfo={GPU_DEVICE_INFO}
        />
      </I18nProvider>,
    );

    const badge = screen.getByTestId('dashboard-footer-runtime-badge');
    fireEvent.focus(badge);
    expect(await screen.findByText(/A GPU is available/)).toBeDefined();
  });

  it('keeps the generic fallback copy when no GPU is reported', () => {
    render(
      <I18nProvider>
        <Footer {...baseProps} miniBackendRuntimeState={FALLBACK_STATE} />
      </I18nProvider>,
    );

    expect(screen.getByTestId('dashboard-footer-runtime-badge')).toBeDefined();
  });

  it('derives badge labels for all eight official profiles from the centralized compact catalog', () => {
    for (const profile of KNOWN_RUNTIME_PROFILES) {
      const state: DesktopMiniBackendRuntimeState = {
        ...FALLBACK_STATE,
        status: 'ready',
        requestedProfile: profile,
        activeProfile: profile,
      };
      const { unmount } = render(
        <I18nProvider>
          <Footer {...baseProps} miniBackendRuntimeState={state} />
        </I18nProvider>,
      );
      expect(screen.getByTestId('dashboard-footer-runtime-badge').textContent).toContain(
        formatRuntimeProfileCompactLabel(profile),
      );
      unmount();
    }
  });

  it('displays AMD Windows as DirectML and Apple Silicon as Apple MPS when active', () => {
    const directmlState: DesktopMiniBackendRuntimeState = {
      ...FALLBACK_STATE,
      status: 'ready',
      requestedProfile: 'windows-directml',
      activeProfile: 'windows-directml',
      gpuName: 'AMD Radeon RX 7800 XT',
      vramGb: 16,
    };
    const { unmount } = render(
      <I18nProvider>
        <Footer {...baseProps} miniBackendRuntimeState={directmlState} />
      </I18nProvider>,
    );
    expect(screen.getByTestId('dashboard-footer-runtime-badge').textContent).toContain('DirectML');
    unmount();

    const mpsState: DesktopMiniBackendRuntimeState = {
      ...FALLBACK_STATE,
      status: 'ready',
      requestedProfile: 'apple-mps',
      activeProfile: 'apple-mps',
      gpuName: 'Apple M3 Pro',
      vramGb: null,
    };
    render(
      <I18nProvider>
        <Footer {...baseProps} miniBackendRuntimeState={mpsState} />
      </I18nProvider>,
    );
    expect(screen.getByTestId('dashboard-footer-runtime-badge').textContent).toContain('Apple MPS');
  });

  it('never turns an unknown active profile into CPU', () => {
    const unknownState: DesktopMiniBackendRuntimeState = {
      ...FALLBACK_STATE,
      status: 'ready',
      requestedProfile: 'vulkan-experimental',
      activeProfile: 'vulkan-experimental',
    };
    render(
      <I18nProvider>
        <Footer {...baseProps} miniBackendRuntimeState={unknownState} />
      </I18nProvider>,
    );

    const badgeText = screen.getByTestId('dashboard-footer-runtime-badge').textContent ?? '';
    expect(badgeText).toContain('vulkan-experimental');
    expect(badgeText).not.toContain('CPU');
  });

  it('omits 0 GB VRAM when memory is absent and does not deduce a GPU on forced CPU with installed EPs', async () => {
    const forcedCpuState: DesktopMiniBackendRuntimeState = {
      ...FALLBACK_STATE,
      status: 'ready',
      requestedProfile: 'cpu',
      activeProfile: 'cpu',
      gpuName: 'CPU',
      vramGb: 0,
    };
    const forcedCpuDeviceInfo: AioDeviceInfo = {
      name: 'CPU',
      has_gpu: false,
      provider: 'CPUExecutionProvider',
      vram_gb: null,
      profile: 'cpu',
      nvidia_cuda_available: true,
      available_providers: ['CUDAExecutionProvider', 'CPUExecutionProvider'],
    };
    render(
      <I18nProvider>
        <Footer
          {...baseProps}
          miniBackendRuntimeState={forcedCpuState}
          aioDeviceInfo={forcedCpuDeviceInfo}
        />
      </I18nProvider>,
    );

    const badge = screen.getByTestId('dashboard-footer-runtime-badge');
    expect(badge.textContent).toContain('CPU');
    fireEvent.focus(badge);
    expect(await screen.findByText('CPU active')).toBeDefined();
    expect(screen.queryByText(/0 GB VRAM/)).toBeNull();
    expect(screen.queryByText(/A GPU is available/)).toBeNull();
  });

  it('never claims GPU when backend device info reports CPU with fallback reason', async () => {
    const staleGpuState: DesktopMiniBackendRuntimeState = {
      ...FALLBACK_STATE,
      status: 'ready',
      requestedProfile: 'nvidia-cuda',
      activeProfile: 'nvidia-cuda',
      gpuName: null,
      vramGb: null,
    };
    const backendCpuInfo: AioDeviceInfo = {
      name: 'CPU',
      has_gpu: false,
      provider: 'CPUExecutionProvider',
      vram_gb: null,
      profile: 'nvidia-cuda',
      active_profile: 'cpu',
      fallback_reason: 'gpu_runtime_probe_failed_to_cpu',
    };
    render(
      <I18nProvider>
        <Footer
          {...baseProps}
          miniBackendRuntimeState={staleGpuState}
          aioDeviceInfo={backendCpuInfo}
        />
      </I18nProvider>,
    );

    const badge = screen.getByTestId('dashboard-footer-runtime-badge');
    expect(badge.textContent).toContain('Fallback');
    fireEvent.focus(badge);
    expect(await screen.findByText(/gpu_runtime_probe_failed_to_cpu/)).toBeDefined();
  });

  it('keeps mixed profile active label while exposing the partial fallback reason', async () => {
    const mixedState: DesktopMiniBackendRuntimeState = {
      ...FALLBACK_STATE,
      status: 'ready',
      requestedProfile: 'apple-mps',
      activeProfile: 'apple-mps',
      statusMessage: 'Apple MPS is active for PyTorch models; ONNX stages are running on CPU.',
      lastError: 'coreml_only_for_onnx',
      gpuName: 'Apple M2',
      vramGb: null,
    };
    render(
      <I18nProvider>
        <Footer {...baseProps} miniBackendRuntimeState={mixedState} />
      </I18nProvider>,
    );

    const badge = screen.getByTestId('dashboard-footer-runtime-badge');
    expect(badge.textContent).toContain('Apple MPS');
    fireEvent.focus(badge);
    expect(await screen.findByText(/coreml_only_for_onnx/)).toBeDefined();
  });
});
