import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDesktopBridgeProvider } from '../lib/desktop-bridge';
import {
  loadWebhookConfig,
  saveWebhookConfig,
  sendDiscordWebhookEvent,
} from './discordWebhook';

describe('sendDiscordWebhookEvent dedupe semantics', () => {
  beforeEach(() => {
    window.localStorage.clear();
    setDesktopBridgeProvider({});
    const defaults = loadWebhookConfig();
    saveWebhookConfig({
      ...defaults,
      enabled: true,
      url: 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456',
      events: {
        ...defaults.events,
        updateAvailable: true,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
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
