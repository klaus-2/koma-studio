export interface LoopbackPairingConfig {
  readonly endpoint: string;
  readonly sessionToken: string;
}

export interface PairingStatusResult {
  readonly ok: boolean;
  readonly mcpEnabled: boolean;
  readonly error?: string;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const isValidLoopbackEndpoint = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:') return false;
    return ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
};

export const normalizeLoopbackEndpoint = (port: number): string => {
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8001;
  return `http://127.0.0.1:${safePort}`;
};

export const pairWithKomaLocal = async (
  config: LoopbackPairingConfig,
  fetchFn: typeof fetch = fetch,
): Promise<PairingStatusResult> => {
  if (!isValidLoopbackEndpoint(config.endpoint)) {
    return {
      ok: false,
      mcpEnabled: false,
      error: 'Only loopback endpoints (127.0.0.1 / localhost) are permitted.',
    };
  }
  const base = config.endpoint.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (config.sessionToken.trim()) {
    headers['x-koma-local-session'] = config.sessionToken.trim();
  }
  try {
    const resp = await fetchFn(`${base}/mcp/config`, { method: 'GET', headers });
    if (!resp.ok) {
      return { ok: false, mcpEnabled: false, error: `HTTP ${resp.status}` };
    }
    const payload = (await resp.json()) as { enabled?: boolean };
    return { ok: true, mcpEnabled: Boolean(payload.enabled) };
  } catch (err) {
    return {
      ok: false,
      mcpEnabled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

export const sendPagesToKomaWorkspace = async (
  config: LoopbackPairingConfig,
  imageUrls: readonly string[],
  fetchFn: typeof fetch = fetch,
): Promise<{ readonly ok: boolean; readonly sentCount: number; readonly error?: string }> => {
  if (!isValidLoopbackEndpoint(config.endpoint)) {
    return { ok: false, sentCount: 0, error: 'Invalid loopback endpoint' };
  }
  const base = config.endpoint.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.sessionToken.trim()) {
    headers['x-koma-local-session'] = config.sessionToken.trim();
  }
  try {
    const resp = await fetchFn(`${base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'koma_run_stage',
          arguments: { stage: 'ingest', urls: imageUrls },
        },
      }),
    });
    return { ok: resp.ok, sentCount: resp.ok ? imageUrls.length : 0 };
  } catch (err) {
    return {
      ok: false,
      sentCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};
