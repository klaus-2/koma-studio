// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopModelsApi, IDesktopBridge } from '@shared/desktop-api';

import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { createDesktopBridgeStub } from '@/testing/desktop-bridge-stub';
import type {
  DesktopMiniBackendRuntimeArtifactOption,
  DesktopMiniBackendRuntimeState,
} from '@/types';
import { useSettingsRuntimeInstall } from './use-settings-runtime-install';

const MODELS_STUB: DesktopModelsApi = {
  listInstalled: async () => [],
  getDiskSpace: async () => ({ freeBytes: 1024 ** 3, totalBytes: 1024 ** 3, path: 'mock' }),
  checkUpdates: async () => [],
  download: async () => ({ queued: true, queueLength: 1 }),
  importOnnx: async () => {
    throw new Error('not used');
  },
  cancel: async () => undefined,
  cancelAll: async () => undefined,
  uninstall: async () => undefined,
  listActive: async () => ({ known: false }),
  on: () => Promise.resolve(true),
  off: () => undefined,
};

const BASE_RUNTIME_STATE: DesktopMiniBackendRuntimeState = {
  status: 'ready',
  statusMessage: null,
  requestedProfile: 'nvidia-cuda',
  activeProfile: 'cpu',
  source: 'downloaded-runtime',
  runtimeArtifactsUrl: 'https://releases.example.com/runtime',
  runtimeManifestUrl: null,
  runtimeArchiveUrl: null,
  installDir: null,
  downloadCacheDir: null,
  version: 'engine-v1-1.1.0',
  lastError: 'gpu_runtime_probe_failed_to_cpu',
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

const makeDesktopBridge = (overrides: Partial<IDesktopBridge>): IDesktopBridge => ({
  ...createDesktopBridgeStub(MODELS_STUB),
  getRuntimeConfig: () => ({
    authApiUrl: 'https://auth.example',
    localApiUrl: 'http://127.0.0.1:8000',
    runtimeArtifactsUrl: 'https://releases.example.com/runtime',
    appPackaged: true,
  }),
  getMiniBackendRuntimeState: vi.fn().mockResolvedValue(BASE_RUNTIME_STATE),
  onMiniBackendRuntimeState: vi.fn(),
  offMiniBackendRuntimeState: vi.fn(),
  ...overrides,
});

const identityT = (key: string): string => key;

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('useSettingsRuntimeInstall', () => {
  it('never starts a download when Settings opens', async () => {
    const installProfile = vi.fn();
    const installRecommended = vi.fn();
    const listArtifacts = vi.fn<() => Promise<DesktopMiniBackendRuntimeArtifactOption[]>>().mockResolvedValue([
      {
        profile: 'windows-directml',
        version: '1.1.0',
        size: 500_000_000,
        installed: false,
        recommended: true,
      },
      {
        profile: 'cpu',
        version: '1.1.0',
        size: 300_000_000,
        installed: true,
        recommended: false,
      },
    ]);

    setDesktopBridgeProvider({
      desktop: makeDesktopBridge({
        listMiniBackendRuntimeArtifacts: listArtifacts,
        installMiniBackendRuntimeProfile: installProfile,
        installRecommendedMiniBackendRuntime: installRecommended,
      }),
    });

    const { result } = renderHook(() => useSettingsRuntimeInstall({ t: identityT }));

    await waitFor(() => {
      expect(result.current.runtimeArtifactOptions).toHaveLength(2);
    });

    expect(installProfile).not.toHaveBeenCalled();
    expect(installRecommended).not.toHaveBeenCalled();
    expect(result.current.recommendedRuntimeProfile).toBe('windows-directml');
    expect(result.current.selectedRuntimeArtifactProfile).toBe('windows-directml');
  });

  it('prevents installing a phantom profile when the artifact list is empty', async () => {
    const installProfile = vi.fn();
    const listArtifacts = vi.fn<() => Promise<DesktopMiniBackendRuntimeArtifactOption[]>>().mockResolvedValue([]);

    setDesktopBridgeProvider({
      desktop: makeDesktopBridge({
        listMiniBackendRuntimeArtifacts: listArtifacts,
        installMiniBackendRuntimeProfile: installProfile,
      }),
    });

    const { result } = renderHook(() => useSettingsRuntimeInstall({ t: identityT }));

    await waitFor(() => {
      expect(listArtifacts).toHaveBeenCalledTimes(1);
      expect(result.current.runtimeInstallError).toBe('settings.runtime.artifactsEmpty');
    });

    expect(result.current.selectedRuntimeArtifactProfile).toBe('');

    await act(async () => {
      await result.current.handleInstallSelectedRuntimeProfile();
    });

    expect(installProfile).not.toHaveBeenCalled();
    expect(result.current.runtimeInstallError).toBe('settings.runtime.selectValidProfile');
  });

  it('surfaces a network error and blocks phantom install when listing artifacts fails', async () => {
    const installProfile = vi.fn();
    const listArtifacts = vi.fn<() => Promise<DesktopMiniBackendRuntimeArtifactOption[]>>().mockRejectedValue(
      new Error('network timeout'),
    );

    setDesktopBridgeProvider({
      desktop: makeDesktopBridge({
        listMiniBackendRuntimeArtifacts: listArtifacts,
        installMiniBackendRuntimeProfile: installProfile,
      }),
    });

    const { result } = renderHook(() => useSettingsRuntimeInstall({ t: identityT }));

    await waitFor(() => {
      expect(result.current.runtimeInstallError).toBe('settings.runtime.artifactsLoadError');
    });

    expect(result.current.selectedRuntimeArtifactProfile).toBe('');

    await act(async () => {
      await result.current.handleInstallSelectedRuntimeProfile();
    });

    expect(installProfile).not.toHaveBeenCalled();
  });
});
