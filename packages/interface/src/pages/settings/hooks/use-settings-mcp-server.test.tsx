// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installJsdomBrowserStubs } from '@/components/dashboard/renderTextPreviewTestSetup';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { WEBHOOK_EVENT_OPTIONS } from '@/services/discordWebhook';
import type { BloggerConfig } from '@koma/types/blogger';
import type { ImgurConfig, ImgurRateLimitStatus } from '@koma/types/imgur';

import { I18nProvider, useI18n } from '../../../i18n';
import { translateMessage } from '../../../i18n/messages';
import { renderSettingsIntegrationsTab } from '../SettingsIntegrationsTab';
import { renderSettingsIntegrationsTabNoir } from '../noir/SettingsIntegrationsTabNoir';
import { useSettingsMcpServer } from './use-settings-mcp-server';

type TFn = ReturnType<typeof useI18n>['t'];
const t: TFn = (key, vars) => translateMessage('en', key, vars);

const jsonResponse = (body: object, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const bloggerConfig: BloggerConfig = {
  label: '',
  clientId: '',
  clientSecret: '',
  refreshToken: '',
  blogId: '',
  defaultLabels: [],
  optimizer: {
    enabled: false,
    provider: 'template',
    template: '',
    cloudinary: {
      cloudName: '',
      transformation: '',
      resourceType: 'image',
      deliveryType: 'fetch',
      encodeSourceUrl: false,
    },
  },
  preprocess: {
    enabled: false,
    maxWidth: 1600,
    maxHeight: 1600,
    outputFormat: 'jpeg',
    quality: 0.9,
    stripMetadata: true,
  },
};

const imgurConfig: ImgurConfig = { keys: [], rateLimitPerHour: 100, batchDelayMs: 0 };
const imgurRateLimit: ImgurRateLimitStatus = {
  limitPerHour: 100,
  usedThisHour: 0,
  remainingThisHour: 100,
  resetsAt: null,
};

const makeBaseArgs = () => ({
  t,
  webhook: {
    url: '',
    enabled: false,
    botName: '',
    events: Object.fromEntries(
      WEBHOOK_EVENT_OPTIONS.map((ev) => [ev.key, false]),
    ) as Record<(typeof WEBHOOK_EVENT_OPTIONS)[number]['key'], boolean>,
  },
  webhookTestStatus: 'idle' as const,
  updateWebhook: vi.fn(),
  testWebhook: vi.fn(async () => undefined),
  updateWebhookEvent: vi.fn(),
  webhookSaved: false,
  saveWebhook: () => undefined,
  webhookFeedback: null,
  user: null,
  bloggerConfig,
  updateBloggerConfig: vi.fn(),
  updateBloggerNestedConfig: vi.fn(),
  bloggerLabelsInput: '',
  setBloggerLabelsInput: vi.fn(),
  setBloggerSaved: vi.fn(),
  setBloggerFeedback: vi.fn(),
  bloggerSecureStorage: true,
  bloggerTesting: false,
  handleTestBloggerConnection: vi.fn(async () => undefined),
  handleSaveBloggerConfig: vi.fn(async () => undefined),
  bloggerSaved: false,
  bloggerFeedback: null,
  imgurConfig,
  imgurRateLimit,
  fmtDate: (value: number | string | null): string => String(value ?? ''),
  updateImgurConfig: vi.fn(),
  addImgurKey: vi.fn(),
  updateImgurKey: vi.fn(),
  removeImgurKey: vi.fn(),
  imgurSecureStorage: true,
  handleSaveImgurConfig: vi.fn(async () => undefined),
  imgurSaved: false,
  imgurFeedback: null,
  providers: { libretranslateUrl: '', libretranslateApiKey: '', deeplApiKey: '' },
  updateTranslationProvider: vi.fn(),
  providersSaved: false,
  saveTranslationProviders: vi.fn(async () => undefined),
  providersFeedback: null,
});

beforeEach(() => {
  window.localStorage.clear();
  setDesktopBridgeProvider({
    desktop: null,
    getRuntimeConfig: () => ({
      authApiUrl: 'http://127.0.0.1:3001',
      localApiUrl: 'http://127.0.0.1:54321',
      appPackaged: false,
    }),
  });
  installJsdomBrowserStubs();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { readonly children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe('useSettingsMcpServer', () => {
  it('derives the live loopback endpoint from runtime config and hydrates from GET /mcp/config', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ enabled: true, endpoint: '/mcp', tool_count: 9 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSettingsMcpServer({ t }), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.mcpPending).toBe(false);
    });

    expect(result.current.mcpEndpoint).toBe('http://127.0.0.1:54321/mcp');
    expect(result.current.mcpEnabled).toBe(true);
    expect(result.current.mcpFeedback).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:54321/mcp/config',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('persists toggles to POST /mcp/config and reflects backend-confirmed state', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ enabled: false, endpoint: '/mcp', tool_count: 9 }))
      .mockResolvedValueOnce(jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSettingsMcpServer({ t }), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.mcpPending).toBe(false));
    expect(result.current.mcpEnabled).toBe(false);

    await act(async () => {
      await result.current.toggleMcpEnabled(true);
    });

    expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:54321/mcp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(result.current.mcpEnabled).toBe(true);
    expect(result.current.mcpFeedback).toBeNull();
  });

  it('reconciles mcpEnabled with backend state when POST /mcp/config response fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ enabled: false, endpoint: '/mcp', tool_count: 9 }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'lost' }, 500))
      .mockResolvedValueOnce(jsonResponse({ enabled: true, endpoint: '/mcp', tool_count: 9 }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSettingsMcpServer({ t }), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.mcpPending).toBe(false));

    await act(async () => {
      await result.current.toggleMcpEnabled(true);
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.mcpEnabled).toBe(true);
    expect(result.current.mcpFeedback).toEqual({
      type: 'error',
      message: t('settings.integrations.mcp.syncError'),
    });
  });

  it('keeps previous mcpEnabled when POST and reconciliation GET both fail', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ enabled: false, endpoint: '/mcp', tool_count: 9 }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'denied' }, 500))
      .mockResolvedValueOnce(jsonResponse({ detail: 'down' }, 503));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSettingsMcpServer({ t }), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.mcpPending).toBe(false));

    await act(async () => {
      await result.current.toggleMcpEnabled(true);
    });

    expect(result.current.mcpEnabled).toBe(false);
    expect(result.current.mcpFeedback).toEqual({
      type: 'error',
      message: t('settings.integrations.mcp.syncError'),
    });
  });

  it('surfaces loadError when initial GET fails', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ detail: 'down' }, 503));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useSettingsMcpServer({ t }), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.mcpPending).toBe(false));

    expect(result.current.mcpEnabled).toBe(false);
    expect(result.current.mcpFeedback).toEqual({
      type: 'error',
      message: t('settings.integrations.mcp.loadError'),
    });
  });

  it('does not reload or overwrite a completed toggle when translation callback changes', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ enabled: false }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ enabled: true }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ translate }: { readonly translate: typeof t }) => useSettingsMcpServer({ t: translate }),
      { initialProps: { translate: t }, wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.mcpPending).toBe(false));

    const altTranslate: typeof t = (key, params) => t(key, params);
    await act(async () => {
      const pendingToggle = result.current.toggleMcpEnabled(true);
      rerender({ translate: altTranslate });
      await pendingToggle;
    });

    expect(result.current.mcpEnabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('MCP settings section (classic + noir parity)', () => {
  it('renders live endpoint, toggle, and error feedback in classic skin', () => {
    const onToggleMcpEnabled = vi.fn();
    render(
      <I18nProvider>
        {renderSettingsIntegrationsTab({
          ...makeBaseArgs(),
          mcpEnabled: false,
          mcpEndpoint: 'http://127.0.0.1:54321/mcp',
          mcpPending: false,
          mcpFeedback: { type: 'error', message: t('settings.integrations.mcp.syncError') },
          onToggleMcpEnabled,
        })}
      </I18nProvider>,
    );

    const endpointInput = screen.getByLabelText(t('settings.integrations.mcp.endpointLabel'));
    expect(endpointInput instanceof HTMLInputElement ? endpointInput.value : '').toBe(
      'http://127.0.0.1:54321/mcp',
    );
    expect(screen.getByText(t('settings.integrations.mcp.syncError'))).toBeDefined();

    const checkbox = screen.getByLabelText(t('settings.integrations.mcp.enableLabel'));
    fireEvent.click(checkbox);
    expect(onToggleMcpEnabled).toHaveBeenCalledWith(true);
  });

  it('renders live endpoint, toggle, and error feedback in noir skin', () => {
    const onToggleMcpEnabled = vi.fn();
    render(
      <I18nProvider>
        {renderSettingsIntegrationsTabNoir({
          ...makeBaseArgs(),
          mcpEnabled: true,
          mcpEndpoint: 'http://127.0.0.1:54321/mcp',
          mcpPending: false,
          mcpFeedback: { type: 'error', message: t('settings.integrations.mcp.loadError') },
          onToggleMcpEnabled,
        })}
      </I18nProvider>,
    );

    expect(screen.getByDisplayValue('http://127.0.0.1:54321/mcp')).toBeDefined();
    expect(screen.getByText(t('settings.integrations.mcp.loadError'))).toBeDefined();

    const toggle = screen.getByRole('switch', {
      name: t('settings.integrations.mcp.enableLabel'),
    });
    fireEvent.click(toggle);
    expect(onToggleMcpEnabled).toHaveBeenCalledWith(false);
  });
});
