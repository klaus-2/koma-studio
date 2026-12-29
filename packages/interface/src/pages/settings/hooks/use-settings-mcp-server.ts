import { useCallback, useEffect, useState } from 'react';

import { buildUrl } from '../../../config/api';
import type { useI18n } from '../../../i18n';
import type { BloggerFeedbackState } from '../settings.types';

type TranslationFn = ReturnType<typeof useI18n>['t'];

const MCP_ENABLED_STORAGE_KEY = 'koma.mcpServer.enabled';
const FALLBACK_MCP_ENDPOINT = 'http://127.0.0.1:8001/mcp';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const resolveMcpEndpoint = (): string => {
  try {
    return buildUrl('localUrl', '/mcp');
  } catch {
    return FALLBACK_MCP_ENDPOINT;
  }
};

const writeStoredMcpEnabled = (enabled: boolean): void => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MCP_ENABLED_STORAGE_KEY, String(enabled));
  } catch {
    return;
  }
};

export interface UseSettingsMcpServerArgs {
  readonly t: TranslationFn;
}

export interface UseSettingsMcpServerReturn {
  readonly mcpEnabled: boolean;
  readonly mcpEndpoint: string;
  readonly mcpPending: boolean;
  readonly mcpFeedback: BloggerFeedbackState;
  readonly toggleMcpEnabled: (enabled: boolean) => Promise<void>;
}

/**
 * Loads and updates the live sidecar MCP configuration (`/mcp/config`) and
 * derives the displayed loopback endpoint from the active runtime `localUrl`
 * (the desktop shell attaches `x-koma-local-session` automatically via fetch).
 */
export const useSettingsMcpServer = ({
  t,
}: UseSettingsMcpServerArgs): UseSettingsMcpServerReturn => {
  const [mcpEnabled, setMcpEnabled] = useState<boolean>(false);
  const [mcpEndpoint, setMcpEndpoint] = useState<string>(resolveMcpEndpoint);
  const [mcpPending, setMcpPending] = useState<boolean>(true);
  const [mcpFeedback, setMcpFeedback] = useState<BloggerFeedbackState>(null);

  useEffect(() => {
    let cancelled = false;
    setMcpEndpoint(resolveMcpEndpoint());
    setMcpPending(true);
    void (async () => {
      try {
        const response = await fetch(buildUrl('localUrl', '/mcp/config'));
        if (!response.ok) {
          throw new Error(`mcp config HTTP ${response.status}`);
        }
        const data: unknown = await response.json();
        if (!isRecord(data) || typeof data.enabled !== 'boolean') {
          throw new Error('invalid mcp config payload');
        }
        if (cancelled) return;
        setMcpEnabled(data.enabled);
        writeStoredMcpEnabled(data.enabled);
        setMcpFeedback(null);
      } catch {
        if (!cancelled) {
          setMcpEnabled(false);
          setMcpFeedback({
            type: 'error',
            message: t('settings.integrations.mcp.loadError'),
          });
        }
      } finally {
        if (!cancelled) {
          setMcpPending(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const toggleMcpEnabled = useCallback(
    async (nextEnabled: boolean): Promise<void> => {
      setMcpEndpoint(resolveMcpEndpoint());
      setMcpPending(true);
      setMcpFeedback(null);
      try {
        const response = await fetch(buildUrl('localUrl', '/mcp/config'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: nextEnabled }),
        });
        if (!response.ok) {
          throw new Error(`mcp config update HTTP ${response.status}`);
        }
        const data: unknown = await response.json();
        if (!isRecord(data) || typeof data.enabled !== 'boolean') {
          throw new Error('invalid mcp config update payload');
        }
        setMcpEnabled(data.enabled);
        writeStoredMcpEnabled(data.enabled);
      } catch {
        setMcpFeedback({
          type: 'error',
          message: t('settings.integrations.mcp.syncError'),
        });
      } finally {
        setMcpPending(false);
      }
    },
    [t],
  );

  return {
    mcpEnabled,
    mcpEndpoint,
    mcpPending,
    mcpFeedback,
    toggleMcpEnabled,
  };
};
