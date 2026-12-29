import { useCallback, useEffect, useRef, useState } from 'react';

import { buildUrl } from '../../../config/api';
import type { useI18n } from '../../../i18n';
import type { BloggerFeedbackState } from '../settings.types';

type TranslationFn = ReturnType<typeof useI18n>['t'];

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

const fetchLiveMcpEnabled = async (): Promise<boolean> => {
  const response = await fetch(buildUrl('localUrl', '/mcp/config'));
  if (!response.ok) {
    throw new Error(`mcp config HTTP ${response.status}`);
  }
  const data: unknown = await response.json();
  if (!isRecord(data) || typeof data.enabled !== 'boolean') {
    throw new Error('invalid mcp config payload');
  }
  return data.enabled;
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
 * The toggle is intentionally session-scoped (sidecar restarts default to
 * `KOMA_MCP_ENABLED=false` unless explicitly configured via env).
 */
export const useSettingsMcpServer = ({
  t,
}: UseSettingsMcpServerArgs): UseSettingsMcpServerReturn => {
  const [mcpEnabled, setMcpEnabled] = useState<boolean>(false);
  const [mcpEndpoint, setMcpEndpoint] = useState<string>(resolveMcpEndpoint);
  const [mcpPending, setMcpPending] = useState<boolean>(true);
  const [mcpFeedback, setMcpFeedback] = useState<BloggerFeedbackState>(null);
  const isMountedRef = useRef<boolean>(true);
  const tRef = useRef<TranslationFn>(t);
  tRef.current = t;
  const requestSeqRef = useRef<number>(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    setMcpEndpoint(resolveMcpEndpoint());
    setMcpPending(true);
    void (async () => {
      try {
        const enabled = await fetchLiveMcpEnabled();
        if (cancelled || requestSeqRef.current !== seq) return;
        setMcpEnabled(enabled);
        setMcpFeedback(null);
      } catch {
        if (!cancelled && requestSeqRef.current === seq) {
          setMcpFeedback({
            type: 'error',
            message: tRef.current('settings.integrations.mcp.loadError'),
          });
        }
      } finally {
        if (!cancelled && requestSeqRef.current === seq) {
          setMcpPending(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleMcpEnabled = useCallback(async (nextEnabled: boolean): Promise<void> => {
    const seq = ++requestSeqRef.current;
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
      if (isMountedRef.current && requestSeqRef.current === seq) {
        setMcpEnabled(data.enabled);
      }
    } catch {
      if (isMountedRef.current && requestSeqRef.current === seq) {
        setMcpFeedback({
          type: 'error',
          message: tRef.current('settings.integrations.mcp.syncError'),
        });
      }
      try {
        const liveEnabled = await fetchLiveMcpEnabled();
        if (isMountedRef.current && requestSeqRef.current === seq) {
          setMcpEnabled(liveEnabled);
        }
      } catch {
        // Keep the last known state when backend reconciliation is also unreachable.
      }
    } finally {
      if (isMountedRef.current && requestSeqRef.current === seq) {
        setMcpPending(false);
      }
    }
  }, []);

  return {
    mcpEnabled,
    mcpEndpoint,
    mcpPending,
    mcpFeedback,
    toggleMcpEnabled,
  };
};
