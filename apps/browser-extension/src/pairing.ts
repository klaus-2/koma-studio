export interface LoopbackPairingConfig {
  readonly endpoint: string;
  readonly sessionToken: string;
}

export interface PairingStatusResult {
  readonly ok: boolean;
  readonly mcpEnabled: boolean;
  readonly error?: string;
}

export interface SendPagesResult {
  readonly ok: boolean;
  readonly sentCount: number;
  readonly error?: string;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const FAILED_TOOL_STATUSES = new Set(['failed', 'unimplemented', 'error']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const extractMcpToolText = (result: Record<string, unknown>): string | null => {
  const content = result.content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      return item.text;
    }
  }
  return null;
};

const parseToolJson = (text: string | null): Record<string, unknown> | null => {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const extractErrorMessage = (text: string | null, fallback: string): string => {
  const parsed = parseToolJson(text);
  if (parsed) {
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
  }
  if (text && text.trim()) {
    return text.trim();
  }
  return fallback;
};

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
    const payload: unknown = await resp.json();
    if (!isRecord(payload) || typeof payload.enabled !== 'boolean') {
      return { ok: false, mcpEnabled: false, error: 'Invalid MCP config payload' };
    }
    return { ok: true, mcpEnabled: payload.enabled };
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
): Promise<SendPagesResult> => {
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
  const requestId = 1;
  try {
    const resp = await fetchFn(`${base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method: 'tools/call',
        params: {
          name: 'koma_run_stage',
          arguments: { stage: 'ingest', urls: imageUrls },
        },
      }),
    });
    if (!resp.ok) {
      return { ok: false, sentCount: 0, error: `HTTP ${resp.status}` };
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      return {
        ok: false,
        sentCount: 0,
        error: 'Invalid JSON-RPC response from KŌMA MCP server',
      };
    }

    if (!isRecord(body) || body.jsonrpc !== '2.0') {
      return {
        ok: false,
        sentCount: 0,
        error: 'Invalid JSON-RPC envelope from KŌMA MCP server',
      };
    }

    if (body.id !== requestId) {
      return {
        ok: false,
        sentCount: 0,
        error: 'Mismatched JSON-RPC response ID from KŌMA MCP server',
      };
    }

    if (isRecord(body.error)) {
      const rpcError =
        typeof body.error.message === 'string' && body.error.message.trim()
          ? body.error.message.trim()
          : 'MCP RPC error';
      return { ok: false, sentCount: 0, error: rpcError };
    }

    if (!isRecord(body.result)) {
      return {
        ok: false,
        sentCount: 0,
        error: 'Missing result in MCP response',
      };
    }

    const toolText = extractMcpToolText(body.result);
    if (body.result.isError === true) {
      return {
        ok: false,
        sentCount: 0,
        error: extractErrorMessage(toolText, 'MCP ingest failed'),
      };
    }

    const toolPayload = parseToolJson(toolText);
    if (!toolPayload) {
      return {
        ok: false,
        sentCount: 0,
        error: 'KŌMA MCP server did not return a structured ingest confirmation',
      };
    }

    if (typeof toolPayload.error === 'string' && toolPayload.error.trim()) {
      return { ok: false, sentCount: 0, error: toolPayload.error.trim() };
    }

    if (
      typeof toolPayload.status === 'string' &&
      FAILED_TOOL_STATUSES.has(toolPayload.status.trim().toLowerCase())
    ) {
      return {
        ok: false,
        sentCount: 0,
        error: extractErrorMessage(toolText, 'MCP ingest is not implemented'),
      };
    }

    const confirmedCount =
      typeof toolPayload.ingestedCount === 'number'
        ? toolPayload.ingestedCount
        : typeof toolPayload.sentCount === 'number'
          ? toolPayload.sentCount
          : null;

    if (
      confirmedCount === null ||
      !Number.isInteger(confirmedCount) ||
      confirmedCount < 0
    ) {
      return {
        ok: false,
        sentCount: 0,
        error: 'KŌMA MCP server did not confirm page ingest',
      };
    }

    if (imageUrls.length > 0 && confirmedCount === 0) {
      return {
        ok: false,
        sentCount: 0,
        error: 'KŌMA MCP server ingested 0 pages',
      };
    }

    return { ok: true, sentCount: confirmedCount };
  } catch (err) {
    return {
      ok: false,
      sentCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};
