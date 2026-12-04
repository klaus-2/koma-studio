import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopModelsApi } from '@shared/desktop-api';

import { setDesktopBridgeProvider } from '../../../lib/desktop-bridge';
import { createDesktopBridgeStub } from '../../../testing/desktop-bridge-stub';
import { useWorkspacePersistenceStore } from '../stores/workspace-persistence-store';
import { flushWorkspaceBeforeClose } from './workspace-persistence';

const modelsStub: DesktopModelsApi = {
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
  on: async () => true,
  off: () => undefined,
};

describe('flushWorkspaceBeforeClose', () => {
  beforeEach(() => {
    setDesktopBridgeProvider({
      desktop: {
        ...createDesktopBridgeStub(modelsStub),
        workspace: {
          loadAutosave: vi.fn(async () => ({ found: false })),
          saveAutosave: vi.fn(async () => ({ saved: true, path: 'mock.koma' })),
          sendAutosave: vi.fn(),
          clearAutosave: vi.fn(async () => ({ cleared: true })),
          exportCurrent: vi.fn(async () => ({ cancelled: true })),
          importFile: vi.fn(async () => ({ cancelled: true })),
        },
      },
    });
    const store = useWorkspacePersistenceStore.getState();
    store.workspaceAutosaveDirty = false;
    store.workspaceAutosaveSaving = false;
    store.workspaceInFlightSavePromise = null;
    store.latestWorkspaceCaptureState = null;
    store.saveWorkspaceAutosaveImpl = async () => false;
  });

  afterEach(() => {
    setDesktopBridgeProvider(null);
  });

  it('resolves only after the save implementation finishes', async () => {
    const holder: { resolve?: (saved: boolean) => void } = {};
    const saveImpl = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          holder.resolve = resolve;
        }),
    );
    const store = useWorkspacePersistenceStore.getState();
    store.workspaceAutosaveDirty = true;
    store.saveWorkspaceAutosaveImpl = saveImpl;

    let settled = false;
    const flushPromise = flushWorkspaceBeforeClose({ timeoutMs: 2000 }).then((result) => {
      settled = true;
      return result;
    });

    await Promise.resolve();
    expect(saveImpl).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    holder.resolve?.(true);
    await expect(flushPromise).resolves.toBe(true);
  });

  it('awaits an already in-flight save without starting a duplicate', async () => {
    const holder: { resolve?: (saved: boolean) => void } = {};
    const inFlight = new Promise<boolean>((resolve) => {
      holder.resolve = resolve;
    });
    const saveImpl = vi.fn(async () => true);
    const store = useWorkspacePersistenceStore.getState();
    store.workspaceAutosaveDirty = true;
    store.workspaceAutosaveSaving = true;
    store.workspaceInFlightSavePromise = inFlight;
    store.saveWorkspaceAutosaveImpl = saveImpl;

    const flushPromise = flushWorkspaceBeforeClose({ timeoutMs: 2000 });
    expect(saveImpl).not.toHaveBeenCalled();

    holder.resolve?.(true);
    await expect(flushPromise).resolves.toBe(true);
  });

  it('returns false on timeout so close never deadlocks', async () => {
    const store = useWorkspacePersistenceStore.getState();
    store.workspaceAutosaveDirty = true;
    store.saveWorkspaceAutosaveImpl = () => new Promise<boolean>(() => undefined);

    await expect(flushWorkspaceBeforeClose({ timeoutMs: 30 })).resolves.toBe(false);
  });
});
