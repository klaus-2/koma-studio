// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';
import { setDesktopBridgeProvider } from '../../lib/desktop-bridge';
import type { DesktopModelsApi } from '@shared/desktop-api';
import type { DiskSpaceInfo } from '../../models/types';
import { getLocalAioModelById } from '../../models/translation-models-registry';
import { modelStore } from '../../stores/model-store';
import { createDesktopBridgeStub } from '../../testing/desktop-bridge-stub';
import { DiskSpaceIndicatorClassic } from './DiskSpaceIndicatorClassic';
import { DiskSpaceIndicatorNoir } from './noir/DiskSpaceIndicatorNoir';

const GIB = 1024 * 1024 * 1024;

const makeDiskSpace = (path: string, freeBytes: number): DiskSpaceInfo => ({
  freeBytes,
  totalBytes: 500 * GIB,
  path,
});

const createModelsBridgeMock = () => {
  const defaultConfig = {
    path: 'C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models',
    defaultPath: 'C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models',
    isCustom: false,
  };
  const customConfig = {
    path: 'D:\\KomaModels',
    defaultPath: 'C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models',
    isCustom: true,
  };
  let currentConfig = defaultConfig;

  const chooseStorageDir = vi.fn(async () => {
    currentConfig = customConfig;
    return {
      cancelled: false,
      changed: true,
      config: currentConfig,
      sidecarRestarted: true,
    };
  });

  const resetStorageDir = vi.fn(async () => {
    currentConfig = defaultConfig;
    return {
      cancelled: false,
      changed: true,
      config: currentConfig,
      sidecarRestarted: true,
    };
  });

  const models: DesktopModelsApi = {
    listInstalled: vi.fn(async () => []),
    getDiskSpace: vi.fn(async () => makeDiskSpace('D:\\KomaModels', 200 * GIB)),
    checkUpdates: vi.fn(async () => []),
    download: vi.fn(async () => ({ queued: true, queueLength: 1 })),
    importOnnx: vi.fn(async () => ({
      modelId: 'mock',
      version: '1.0.0',
      installedAt: '2026-12-01T00:00:00Z',
      checksumSHA256: '',
      status: 'installed' as const,
      modelDir: '',
      manifestPath: '',
      sizeBytes: 0,
    })),
    cancel: vi.fn(async () => undefined),
    cancelAll: vi.fn(async () => undefined),
    uninstall: vi.fn(async () => undefined),
    listActive: vi.fn(async () => ({ known: true, activeModelIds: [] })),
    getStorageConfig: vi.fn(async () => currentConfig),
    chooseStorageDir,
    resetStorageDir,
    on: vi.fn(async () => true),
    off: vi.fn(),
  };

  return { models, chooseStorageDir, resetStorageDir };
};

describe.each([
  ['Classic', DiskSpaceIndicatorClassic],
  ['Noir', DiskSpaceIndicatorNoir],
] as const)('DiskSpaceIndicator (%s) custom storage folder', (_label, Component) => {
  beforeEach(() => {
    window.localStorage.setItem('koma-studio.locale.v1', 'en');
    modelStore.reset();
  });

  it('shows storage path, custom badge, and triggers choose and reset', async () => {
    const { models, chooseStorageDir, resetStorageDir } = createModelsBridgeMock();
    setDesktopBridgeProvider({ desktop: createDesktopBridgeStub(models) });

    modelStore.setState({
      storageConfig: {
        path: 'C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models',
        defaultPath: 'C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models',
        isCustom: false,
      },
    });

    render(
      <I18nProvider>
        <Component
          diskSpace={makeDiskSpace('C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models', 10 * GIB)}
          installedCount={0}
          totalCount={10}
          installedSizeBytes={0}
        />
      </I18nProvider>,
    );

    const changeBtn = screen.getByRole('button', { name: 'Change folder' });
    fireEvent.click(changeBtn);

    await waitFor(() => expect(chooseStorageDir).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Custom')).toBeInTheDocument());
    expect(screen.getByText('D:\\KomaModels')).toBeInTheDocument();

    const resetBtn = screen.getByRole('button', { name: 'Default' });
    fireEvent.click(resetBtn);
    await waitFor(() => expect(resetStorageDir).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('Custom')).not.toBeInTheDocument());
  });

  it('disables folder changes while a download is active', () => {
    const { models } = createModelsBridgeMock();
    setDesktopBridgeProvider({ desktop: createDesktopBridgeStub(models) });

    const sampleModel = getLocalAioModelById('easyocr');
    if (!sampleModel) {
      throw new Error('missing easyocr model');
    }

    modelStore.setState({
      storageConfig: {
        path: 'D:\\KomaModels',
        defaultPath: 'C:\\Users\\Test\\AppData\\Roaming\\koma-studio\\models',
        isCustom: true,
      },
      entries: {
        easyocr: {
          model: sampleModel,
          status: 'downloading',
          errorCode: null,
          installedVersion: null,
          availableVersion: sampleModel.version,
          installedAt: null,
          checksumSHA256: null,
          updateAvailable: false,
          error: null,
          progress: null,
          incomplete: false,
        },
      },
    });

    render(
      <I18nProvider>
        <Component
          diskSpace={makeDiskSpace('D:\\KomaModels', 200 * GIB)}
          installedCount={0}
          totalCount={10}
          installedSizeBytes={0}
        />
      </I18nProvider>,
    );

    expect(screen.getByRole('button', { name: 'Change folder' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Default' })).toBeDisabled();
  });

  it('hides folder controls when desktop bridge is unavailable', () => {
    setDesktopBridgeProvider({ desktop: null });

    render(
      <I18nProvider>
        <Component
          diskSpace={null}
          installedCount={0}
          totalCount={10}
          installedSizeBytes={0}
        />
      </I18nProvider>,
    );

    expect(screen.queryByRole('button', { name: 'Change folder' })).not.toBeInTheDocument();
  });
});
