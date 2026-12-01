import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DesktopModelsApi } from '@shared/desktop-api';
import { setDesktopBridgeProvider } from '../lib/desktop-bridge';
import { createDesktopBridgeStub } from '../testing/desktop-bridge-stub';
import { releaseBackendExecutionResources } from './backendExecutionGuard';

const dummyModels: DesktopModelsApi = {
  listInstalled: async () => [],
  getDiskSpace: async () => ({ freeBytes: 0, totalBytes: 0, path: '' }),
  checkUpdates: async () => [],
  download: async () => ({ queued: false, queueLength: 0 }),
  importOnnx: async () => ({
    modelId: 'm',
    version: '1.0.0',
    installedAt: '',
    checksumSHA256: '',
    status: 'installed',
    modelDir: '',
    manifestPath: '',
    sizeBytes: 0,
  }),
  cancel: async () => undefined,
  cancelAll: async () => undefined,
  uninstall: async () => undefined,
  listActive: async () => ({ known: true, activeModelIds: [] }),
  on: async () => true,
  off: () => undefined,
};

describe('releaseBackendExecutionResources', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setDesktopBridgeProvider({ desktop: null });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('clears idle caches after normal completion without restarting backend', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ status: 'all_caches_cleared' }), { status: 200 });
    }) as typeof fetch;

    const result = await releaseBackendExecutionResources({
      localApiUrl: 'http://127.0.0.1:8001/',
      reason: 'completed',
    });

    expect(result).toEqual({ restarted: false, cleared: true });
    expect(calls).toEqual(['http://127.0.0.1:8001/memory/clear-caches?only_if_idle=true']);
  });

  it('cancels and clears caches on timeout when backend becomes idle in time', async () => {
    const calls: string[] = [];
    const restartLocalBackend = vi.fn(async () => true);
    const stub = createDesktopBridgeStub(dummyModels);
    setDesktopBridgeProvider({ desktop: { ...stub, restartLocalBackend } });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/execution/active')) {
        return new Response(JSON.stringify({ activeCount: 0, executions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const result = await releaseBackendExecutionResources({
      localApiUrl: 'http://127.0.0.1:8001',
      reason: 'timeout',
      cancelGraceWindowMs: 50,
      cancelPollIntervalMs: 10,
    });

    expect(result).toEqual({ restarted: false, cleared: true });
    expect(restartLocalBackend).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'http://127.0.0.1:8001/execution/cancel',
      'http://127.0.0.1:8001/execution/active',
      'http://127.0.0.1:8001/memory/clear-caches?only_if_idle=true',
    ]);
  });

  it('escalates to restartLocalBackend when a stuck GPU kernel stays active past grace window', async () => {
    const restartLocalBackend = vi.fn(async () => true);
    const onBackendRestarted = vi.fn();
    const stub = createDesktopBridgeStub(dummyModels);
    setDesktopBridgeProvider({ desktop: { ...stub, restartLocalBackend } });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/execution/active')) {
        return new Response(JSON.stringify({ activeCount: 1, executions: [{ executionId: 'x' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const result = await releaseBackendExecutionResources({
      localApiUrl: 'http://127.0.0.1:8001',
      reason: 'abort',
      cancelGraceWindowMs: 30,
      cancelPollIntervalMs: 10,
      onBackendRestarted,
    });

    expect(result).toEqual({ restarted: true, cleared: true });
    expect(restartLocalBackend).toHaveBeenCalledTimes(1);
    expect(onBackendRestarted).toHaveBeenCalledTimes(1);
  });
});
