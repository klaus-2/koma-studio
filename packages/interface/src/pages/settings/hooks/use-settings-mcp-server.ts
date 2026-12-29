import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';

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

const fetchLiveMcpEnabled = async (signal?: AbortSignal): Promise<boolean> => {
  const response = await fetch(
    buildUrl('localUrl', '/mcp/config'),
    signal ? { signal } : undefined,
  );
  if (!response.ok) {
    throw new Error(`mcp config HTTP ${response.status}`);
  }
  const data: unknown = await response.json();
  if (!isRecord(data) || typeof data.enabled !== 'boolean') {
    throw new Error('invalid mcp config payload');
  }
  return data.enabled;
};

const updateLiveMcpEnabled = async (nextEnabled: boolean): Promise<boolean> => {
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
  const queryClient = useQueryClient();
  const mcpEndpoint = resolveMcpEndpoint();
  const queryKey = useMemo(() => ['settings', 'mcp-config', mcpEndpoint] as const, [mcpEndpoint]);
  const [syncError, setSyncError] = useState<boolean>(false);

  const configQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchLiveMcpEnabled(signal),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  const { mutateAsync, isPending: isMutating } = useMutation({
    mutationFn: updateLiveMcpEnabled,
    onMutate: async () => {
      setSyncError(false);
      await queryClient.cancelQueries({ queryKey });
    },
    onSuccess: (enabled) => {
      queryClient.setQueryData(queryKey, enabled);
      setSyncError(false);
    },
    onError: async () => {
      setSyncError(true);
      try {
        const liveEnabled = await fetchLiveMcpEnabled();
        queryClient.setQueryData(queryKey, liveEnabled);
      } catch {
        // Keep the last known state when backend reconciliation is also unreachable.
      }
    },
  });

  const toggleMcpEnabled = useCallback(
    async (nextEnabled: boolean): Promise<void> => {
      try {
        await mutateAsync(nextEnabled);
      } catch {
        // Error state and backend reconciliation are handled in mutation onError.
      }
    },
    [mutateAsync],
  );

  const mcpFeedback = useMemo<BloggerFeedbackState>(() => {
    if (syncError) {
      return { type: 'error', message: t('settings.integrations.mcp.syncError') };
    }
    if (configQuery.isError) {
      return { type: 'error', message: t('settings.integrations.mcp.loadError') };
    }
    return null;
  }, [configQuery.isError, syncError, t]);

  return {
    mcpEnabled: configQuery.data ?? false,
    mcpEndpoint,
    mcpPending: configQuery.isLoading || isMutating,
    mcpFeedback,
    toggleMcpEnabled,
  };
};
