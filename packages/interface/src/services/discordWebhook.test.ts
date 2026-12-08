import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDesktopBridgeProvider } from '../lib/desktop-bridge';
import { createDesktopBridgeStub } from '../testing/desktop-bridge-stub';
import {
  loadWebhookConfig,
  loadWebhookConfigAsync,
  resetWebhookConfigCacheForTests,
  saveWebhookConfig,
  sendDiscordWebhookEvent,
  waitForWebhookConfigSave,
} from './discordWebhook';

const modelsStub: Parameters<typeof createDesktopBridgeStub>[0] = {
  listInstalled: async () => [],
  getDiskSpace: async () => ({ freeBytes: 1024 ** 3, totalBytes: 1024 ** 3, path: 'mock' }),
  checkUpdates: async () => [],
  download: async () => ({ queued: true, queueLength: 1 }),
  importOnnx: async () => {
    throw new Error('not used in this suite');
  },
  cancel: async () => undefined,
  cancelAll: async () => undefined,
  uninstall: async () => undefined,
  listActive: async () => ({ known: false }),
  on: async () => true,
  off: () => undefined,
};

const WEBHOOK_URL = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456';

describe('sendDiscordWebhookEvent dedupe semantics', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetWebhookConfigCacheForTests();
    setDesktopBridgeProvider({});
    const defaults = loadWebhookConfig();
    saveWebhookConfig({
      ...defaults,
      enabled: true,
      url: WEBHOOK_URL,
      events: {
        ...defaults.events,
        updateAvailable: true,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetWebhookConfigCacheForTests();
  });

  it('does not record dedupe when POST fails, allowing retry, and dedupes after success', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const first = await sendDiscordWebhookEvent('updateAvailable', {
      version: '9.9.9',
    });
    expect(first.sent).toBe(false);

    const second = await sendDiscordWebhookEvent('updateAvailable', {
      version: '9.9.9',
    });
    expect(second.sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const third = await sendDiscordWebhookEvent('updateAvailable', {
      version: '9.9.9',
    });
    expect(third.sent).toBe(false);
    expect(third.reason).toBe('deduped');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('desktop webhook secret storage', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetWebhookConfigCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetWebhookConfigCacheForTests();
  });

  it('migrates a legacy plaintext URL to the keychain and scrubs localStorage', async () => {
    const saveSecretUrl = vi.fn(async () => undefined);
    setDesktopBridgeProvider({
      desktop: createDesktopBridgeStub(modelsStub, {
        discordWebhook: {
          send: async () => ({ ok: true, status: 204, via: "desktop-bridge" }),
          loadSecretUrl: async () => null,
          saveSecretUrl,
          clearSecretUrl: async () => undefined,
        },
      }),
    });
    window.localStorage.setItem(
      'koma-webhook',
      JSON.stringify({ enabled: true, botName: '', events: {}, url: WEBHOOK_URL }),
    );

    const config = await loadWebhookConfigAsync();

    expect(config.url).toBe(WEBHOOK_URL);
    expect(saveSecretUrl).toHaveBeenCalledWith(WEBHOOK_URL);
    expect(JSON.parse(window.localStorage.getItem('koma-webhook') ?? '{}').url).toBe('');
  });

  it('keeps the URL out of localStorage for new desktop saves', async () => {
    const saveSecretUrl = vi.fn(async () => undefined);
    const clearSecretUrl = vi.fn(async () => undefined);
    setDesktopBridgeProvider({
      desktop: createDesktopBridgeStub(modelsStub, {
        discordWebhook: {
          send: async () => ({ ok: true, status: 204, via: "desktop-bridge" }),
          loadSecretUrl: async () => null,
          saveSecretUrl,
          clearSecretUrl,
        },
      }),
    });

    const config = saveWebhookConfig({ ...loadWebhookConfig(), enabled: true, url: WEBHOOK_URL });
    await waitForWebhookConfigSave();

    expect(config.url).toBe(WEBHOOK_URL);
    expect(saveSecretUrl).toHaveBeenCalledWith(WEBHOOK_URL);
    expect(clearSecretUrl).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem('koma-webhook') ?? '{}').url).toBe('');
  });

  it('keeps the legacy URL in localStorage if keychain migration fails', async () => {
    const saveSecretUrl = vi.fn(async () => {
      throw new Error('keychain locked');
    });
    setDesktopBridgeProvider({
      desktop: createDesktopBridgeStub(modelsStub, {
        discordWebhook: {
          send: async () => ({ ok: true, status: 204, via: "desktop-bridge" }),
          loadSecretUrl: async () => null,
          saveSecretUrl,
          clearSecretUrl: async () => undefined,
        },
      }),
    });
    window.localStorage.setItem(
      'koma-webhook',
      JSON.stringify({ enabled: true, botName: '', events: {}, url: WEBHOOK_URL }),
    );

    const config = await loadWebhookConfigAsync();

    expect(config.url).toBe(WEBHOOK_URL);
    expect(saveSecretUrl).toHaveBeenCalledWith(WEBHOOK_URL);
    expect(JSON.parse(window.localStorage.getItem('koma-webhook') ?? '{}').url).toBe(WEBHOOK_URL);
  });

  it('hydrates the keychain URL on cold boot when sending a background event before Settings opens', async () => {
    const send = vi.fn(async (_payload: { url: string; body: unknown }) => ({
      ok: true,
      status: 204,
      via: "desktop-bridge" as const,
    }));
    const loadSecretUrl = vi.fn(async () => WEBHOOK_URL);
    setDesktopBridgeProvider({
      desktop: createDesktopBridgeStub(modelsStub, {
        discordWebhook: {
          send,
          loadSecretUrl,
          saveSecretUrl: async () => undefined,
          clearSecretUrl: async () => undefined,
        },
      }),
    });
    window.localStorage.setItem(
      'koma-webhook',
      JSON.stringify({
        enabled: true,
        botName: '',
        events: { processComplete: true },
        url: '',
      }),
    );

    const outcome = await sendDiscordWebhookEvent('processComplete', { mode: 'aio', pages: 3 });

    expect(loadSecretUrl).toHaveBeenCalledTimes(1);
    expect(outcome.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ url: WEBHOOK_URL }));
  });
});
