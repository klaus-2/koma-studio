import { describe, expect, it } from 'bun:test';

import {
  pairWithKomaLocal,
  sendPagesToKomaWorkspace,
  type LoopbackPairingConfig,
} from '../src/pairing';

const CONFIG: LoopbackPairingConfig = {
  endpoint: 'http://127.0.0.1:49152',
  sessionToken: 'test-session-token',
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('sendPagesToKomaWorkspace', () => {
  it('returns failure when MCP returns HTTP 200 with result.isError=true', async () => {
    const fetchMock: typeof fetch = async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'koma_run_stage is not implemented',
                code: 'NOT_IMPLEMENTED',
                tool: 'koma_run_stage',
              }),
            },
          ],
          isError: true,
        },
      });

    const result = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png', 'https://example.invalid/02.png'],
      fetchMock,
    );

    expect(result.ok).toBe(false);
    expect(result.sentCount).toBe(0);
    expect(result.error).toContain('koma_run_stage is not implemented');
  });

  it('returns failure when MCP returns a JSON-RPC error object', async () => {
    const fetchMock: typeof fetch = async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' },
      });

    const result = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png'],
      fetchMock,
    );

    expect(result).toEqual({
      ok: false,
      sentCount: 0,
      error: 'Method not found',
    });
  });

  it('refuses legacy fake completed payload that does not confirm ingestedCount', async () => {
    const fetchMock: typeof fetch = async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                job_id: 'job-12345678',
                stage: 'ingest',
                status: 'completed',
                progress: 1.0,
              }),
            },
          ],
          isError: false,
        },
      });

    const result = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png'],
      fetchMock,
    );

    expect(result.ok).toBe(false);
    expect(result.sentCount).toBe(0);
    expect(result.error).toBe('KŌMA MCP server did not confirm page ingest');
  });

  it('returns failure on non-JSON HTTP 200 body or non-2xx status', async () => {
    const badJsonResult = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png'],
      async () => new Response('<html>oops</html>', { status: 200 }),
    );
    expect(badJsonResult.ok).toBe(false);
    expect(badJsonResult.sentCount).toBe(0);

    const forbiddenResult = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png'],
      async () => jsonResponse({ detail: 'MCP server is disabled' }, 403),
    );
    expect(forbiddenResult).toEqual({
      ok: false,
      sentCount: 0,
      error: 'HTTP 403',
    });
  });

  it('rejects non-loopback endpoints without issuing fetch', async () => {
    let called = false;
    const fetchMock: typeof fetch = async () => {
      called = true;
      return jsonResponse({});
    };

    const result = await sendPagesToKomaWorkspace(
      { endpoint: 'https://evil.example', sessionToken: 'tok' },
      ['https://example.invalid/01.png'],
      fetchMock,
    );

    expect(called).toBe(false);
    expect(result).toEqual({
      ok: false,
      sentCount: 0,
      error: 'Invalid loopback endpoint',
    });
  });

  it('reports success only when MCP explicitly confirms ingestedCount', async () => {
    const fetchMock: typeof fetch = async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ingestedCount: 2 }),
            },
          ],
          isError: false,
        },
      });

    const result = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png', 'https://example.invalid/02.png'],
      fetchMock,
    );

    expect(result).toEqual({ ok: true, sentCount: 2 });
  });

  it('rejects responses with missing or mismatched JSON-RPC id', async () => {
    const mismatched = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png'],
      async () =>
        jsonResponse({
          jsonrpc: '2.0',
          id: 999,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ingestedCount: 1 }) }],
            isError: false,
          },
        }),
    );

    expect(mismatched).toEqual({
      ok: false,
      sentCount: 0,
      error: 'Mismatched JSON-RPC response ID from KŌMA MCP server',
    });
  });

  it('treats ingestedCount=0 as failure when pages were submitted, but allows empty submission', async () => {
    const zeroReply: typeof fetch = async () =>
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ingestedCount: 0 }) }],
          isError: false,
        },
      });

    const nonEmpty = await sendPagesToKomaWorkspace(
      CONFIG,
      ['https://example.invalid/01.png'],
      zeroReply,
    );
    expect(nonEmpty).toEqual({
      ok: false,
      sentCount: 0,
      error: 'KŌMA MCP server ingested 0 pages',
    });

    const empty = await sendPagesToKomaWorkspace(CONFIG, [], zeroReply);
    expect(empty).toEqual({ ok: true, sentCount: 0 });
  });
});

describe('pairWithKomaLocal', () => {
  it('reads enabled boolean from /mcp/config and fails on malformed payload', async () => {
    const okFetch: typeof fetch = async () =>
      jsonResponse({ enabled: true, endpoint: '/mcp', tool_count: 9 });
    expect(await pairWithKomaLocal(CONFIG, okFetch)).toEqual({
      ok: true,
      mcpEnabled: true,
    });

    const malformedFetch: typeof fetch = async () =>
      jsonResponse({ enabled: 'yes' });
    expect(await pairWithKomaLocal(CONFIG, malformedFetch)).toEqual({
      ok: false,
      mcpEnabled: false,
      error: 'Invalid MCP config payload',
    });
  });
});
