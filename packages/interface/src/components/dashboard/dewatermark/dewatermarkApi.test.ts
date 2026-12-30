import { afterEach, describe, expect, it, vi } from 'vitest';

const { fetchAndReadWithTimeoutAndRetryMock } = vi.hoisted(() => ({
  fetchAndReadWithTimeoutAndRetryMock: vi.fn(),
}));

vi.mock('../../../utils/http', () => ({
  fetchAndReadWithTimeoutAndRetry: fetchAndReadWithTimeoutAndRetryMock,
}));

vi.mock('../../../config/api', () => ({
  getApiConfig: () => ({
    authUrl: 'http://127.0.0.1:3001',
    localUrl: 'http://127.0.0.1:8001',
    environment: 'test',
  }),
}));

import {
  applyDewatermark,
  buildDewatermarkOutputName,
  checkQwenAvailability,
  deduplicateOutputName,
  deleteDewatermarkTemplate,
  estimateDewatermark,
  inpaintDewatermarkBoxes,
  locateDewatermarkAreas,
  normalizeOutputFormat,
  repairDewatermarkWithQwen,
  toBackendOutputQuality,
} from './dewatermarkApi';
import type { DewatermarkApplySettings, DewatermarkEstimateOptions } from './dewatermarkTypes';

const ESTIMATE_OPTIONS: DewatermarkEstimateOptions = {
  boxes: [{ pageIndex: 0, x: 4, y: 8, width: 40, height: 20 }],
  alignment: 'nearby',
  searchRadius: 64,
  minMatchScore: 0.18,
  maxAlpha: 0.78,
  neutralColor: true,
};

const APPLY_SETTINGS: DewatermarkApplySettings = {
  strength: 1,
  alphaThreshold: 0.03,
  dehalo: 0.25,
  fillOpaque: true,
  offsetX: 0,
  offsetY: 0,
  alignment: 'fixed',
  searchRadius: 64,
  minMatchScore: 0.18,
  anchors: [{ x: 4, y: 8, width: 40, height: 20 }],
};

const ESTIMATE_PAYLOAD = {
  templateId: 'tpl-123',
  bbox: { x: 10, y: 20, width: 200, height: 80 },
  sampleCount: 3,
  referenceWidth: 690,
  referenceHeight: 1600,
  coverageRatio: 0.25,
  meanAlpha: 0.34,
  maxAlpha: 0.72,
  confidence: 0.81,
  alphaPreviewDataUrl: 'data:image/png;base64,AA==',
  colorPreviewDataUrl: 'data:image/png;base64,AA==',
  offsets: [{ pageIndex: 0, dx: 0, dy: 0, score: 1 }],
  skippedPages: [1],
  warnings: ['low_sample_count'],
};

const queueResponse = (response: Response): void => {
  fetchAndReadWithTimeoutAndRetryMock.mockImplementationOnce(
    async <Result>(_url: string, read: (response: Response) => Promise<Result>) => read(response),
  );
};

it('checks the requested Qwen runtime separately from other installed editors', async () => {
  const signal = new AbortController().signal;
  for (const ready of [false, true]) {
    queueResponse(Response.json({ stages: { imageEdit: [{ key: 'other', available: true }, { key: 'test', available: ready }] } }));
    await expect(checkQwenAvailability('test', signal)).resolves.toBe(ready);
  }
  queueResponse(Response.json({ stages: { imageEdit: [{ key: 'test', available: 'false' }] } }));
  await expect(checkQwenAvailability('test', signal)).rejects.toThrow(/availability/);
});

it('returns only validated matching areas before Qwen runs', async () => {
  const page = { blob: new Blob(['page']), name: 'page.png' };
  const area = { x: 0, y: 12, width: 83, height: 40 };
  const signal = new AbortController().signal;
  queueResponse(Response.json([area]));
  await expect(locateDewatermarkAreas(page, 'template', { ...APPLY_SETTINGS, alignment: 'anywhere' }, signal)).resolves.toEqual([area]);
  expect(readPostedOptions()).toMatchObject({ templateId: 'template', alignment: 'anywhere', minMatchScore: 0.18 });
  queueResponse(Response.json([{ ...area, x: -1 }]));
  await expect(locateDewatermarkAreas(page, 'template', APPLY_SETTINGS, signal)).rejects.toThrow(/areas/);
});

const readPostedOptions = (): object | null => {
  const call = fetchAndReadWithTimeoutAndRetryMock.mock.calls[0];
  if (!Array.isArray(call)) return null;
  const init: unknown = call[2];
  if (typeof init !== 'object' || init === null || !('body' in init)) return null;
  const body = init.body;
  if (!(body instanceof FormData)) return null;
  const raw = body.get('options');
  if (typeof raw !== 'string') return null;
  const parsed: unknown = JSON.parse(raw);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null;
};

afterEach(() => {
  fetchAndReadWithTimeoutAndRetryMock.mockReset();
});

describe('dewatermarkApi', () => {
  it('sends only marked regions to the local Qwen route and never retries inference', async () => {
    const signal = new AbortController().signal;
    const blob = new Blob(['original'], { type: 'image/png' });
    queueResponse(new Response('repaired', { headers: { 'Content-Type': 'image/png' } }));
    const response = await repairDewatermarkWithQwen({ blob, name: 'p.png' }, APPLY_SETTINGS.anchors, signal);
    expect(await response.text()).toBe('repaired');
    expect(fetchAndReadWithTimeoutAndRetryMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8001/dewatermark/repair', expect.any(Function),
      { method: 'POST', signal, body: expect.any(FormData), headers: expect.objectContaining({
        'X-Koma-Execution-Id': expect.stringMatching(/^dewatermark-/),
      }) }, { timeoutMs: 125 * 60_000, retryCount: 0 },
    );
    const request: unknown = fetchAndReadWithTimeoutAndRetryMock.mock.calls[0]?.[2];
    if (!request || typeof request !== 'object' || !('body' in request) || !(request.body instanceof FormData)) {
      throw new Error('Missing Qwen form');
    }
    expect(request.body.get('boxes')).toEqual(JSON.stringify(APPLY_SETTINGS.anchors));
    expect(request.body.get('seed')).toBe('42');
    expect(request.body.get('file')).toHaveProperty('name', 'p.png');
    expect(request.body.has('model_key')).toBe(false);
  });

  it.each(['user', 'timeout'])('cancels only the current local repair on %s cancellation', async (reason) => {
    const controller = new AbortController();
    const failure = new DOMException('stopped', reason === 'user' ? 'AbortError' : 'TimeoutError');
    fetchAndReadWithTimeoutAndRetryMock.mockImplementationOnce(async () => {
      if (reason === 'user') controller.abort();
      throw failure;
    });
    queueResponse(new Response('{}', { status: 200 }));
    await expect(repairDewatermarkWithQwen(
      { blob: new Blob(['original']), name: 'p.png' }, APPLY_SETTINGS.anchors, controller.signal,
    )).rejects.toBe(failure);
    expect(fetchAndReadWithTimeoutAndRetryMock).toHaveBeenCalledTimes(2);
    const init: RequestInit = fetchAndReadWithTimeoutAndRetryMock.mock.calls[0]?.[2];
    const identifier = new Headers(init.headers).get('X-Koma-Execution-Id');
    expect(identifier).toMatch(/^dewatermark-[0-9a-f-]+$/);
    expect(fetchAndReadWithTimeoutAndRetryMock).toHaveBeenLastCalledWith(
      `http://127.0.0.1:8001/execution/cancel?execution_id=${identifier}`, expect.any(Function),
      { method: 'POST' }, { timeoutMs: 3_000, retryCount: 0 },
    );
  });

  it('keeps missing local runtime errors visible', async () => {
    queueResponse(new Response(JSON.stringify({ detail: 'Missing sd-cli' }), { status: 400 }));
    await expect(repairDewatermarkWithQwen(
      { blob: new Blob(['page']), name: 'page.png' }, APPLY_SETTINGS.anchors, new AbortController().signal,
    )).rejects.toThrow('Missing sd-cli');
  });

  it('sends only manual rectangles to the local Cleaner without dilation or automatic detection', async () => {
    const signal = new AbortController().signal;
    const source = new Blob(['page'], { type: 'image/png' });
    queueResponse(new Response('repaired', { headers: { 'Content-Type': 'image/png' } }));
    const output = await inpaintDewatermarkBoxes({ blob: source, name: '01.png' }, APPLY_SETTINGS.anchors, 'aot', signal);
    expect(await output.text()).toBe('repaired');
    const call = fetchAndReadWithTimeoutAndRetryMock.mock.calls[0];
    expect(call?.[0]).toBe('http://127.0.0.1:8001/inpaint');
    const init: unknown = call?.[2];
    if (!init || typeof init !== 'object' || !('body' in init) || !(init.body instanceof FormData)) {
      throw new Error('Missing Cleaner form');
    }
    expect(init).toMatchObject({ method: 'POST', signal });
    expect(init.body.get('model_key')).toBe('aot');
    expect(init.body.get('mask_dilation')).toBe('0');
    expect(init.body.get('regions')).toBe(JSON.stringify([{ id: '0', source: 'manual', bbox: [4, 8, 44, 28] }]));
    expect(call?.[3]).toEqual({ timeoutMs: 180_000, retryCount: 0 });
  });

  it('surfaces a Cleaner error without returning an edited page', async () => {
    queueResponse(new Response(JSON.stringify({ detail: 'Model unavailable' }), { status: 400 }));
    await expect(inpaintDewatermarkBoxes(
      { blob: new Blob(['page']), name: 'page.png' }, APPLY_SETTINGS.anchors, 'aot', new AbortController().signal,
    )).rejects.toThrow('Model unavailable');
  });

  it('normalizes output formats, filenames, and deduplicates collisions', () => {
    expect(normalizeOutputFormat('image/jpeg')).toBe('jpeg');
    expect(normalizeOutputFormat('webp')).toBe('webp');
    expect(normalizeOutputFormat('png')).toBe('png');
    expect(toBackendOutputQuality(0.9)).toBe(90);
    expect(toBackendOutputQuality(1)).toBe(100);
    expect(toBackendOutputQuality(92)).toBe(92);
    expect(buildDewatermarkOutputName('ch 01.02.jpg', 'image/jpeg')).toBe('ch-01-02-clean.jpg');
    expect(buildDewatermarkOutputName('page-09.png', 'webp')).toBe('page-09-clean.webp');

    const used = new Set<string>();
    const first = buildDewatermarkOutputName('表紙.png', 'png');
    const second = buildDewatermarkOutputName('裏表紙.png', 'png');
    expect(deduplicateOutputName(first, used)).toBe('page-clean.png');
    expect(deduplicateOutputName(second, used)).toBe('page-clean-2.png');
    expect(deduplicateOutputName(second, used)).toBe('page-clean-3.png');
  });

  it('posts multipart samples to /dewatermark/estimate and validates payload', async () => {
    queueResponse(
      new Response(JSON.stringify(ESTIMATE_PAYLOAD), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await estimateDewatermark(
      [
        { blob: new Blob(['a'], { type: 'image/png' }), name: '01.png' },
        { blob: new Blob(['b'], { type: 'image/png' }), name: '02.png' },
      ],
      ESTIMATE_OPTIONS,
    );

    expect(result.templateId).toBe('tpl-123');
    expect(result.skippedPages).toEqual([1]);
    expect(result.warnings).toEqual(['low_sample_count']);
    expect(fetchAndReadWithTimeoutAndRetryMock).toHaveBeenCalledTimes(1);
    expect(fetchAndReadWithTimeoutAndRetryMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:8001/dewatermark/estimate',
    );
    expect(readPostedOptions()).toEqual({
      boxes: ESTIMATE_OPTIONS.boxes,
      alignment: 'nearby',
      searchRadius: 64,
      minMatchScore: 0.18,
      maxAlpha: 0.78,
      neutralColor: true,
    });
  });

  it('requests memory-bounded estimation for every page of a long chapter', async () => {
    queueResponse(new Response(JSON.stringify(ESTIMATE_PAYLOAD), { status: 200 }));
    const samples = Array.from({ length: 100 }, (_, index) => ({
      blob: new Blob([String(index)], { type: 'image/png' }), name: index + '.png',
    }));
    await estimateDewatermark(samples, ESTIMATE_OPTIONS);
    const body = fetchAndReadWithTimeoutAndRetryMock.mock.calls[0]?.[2]?.body;
    if (!(body instanceof FormData)) throw new Error('Missing chapter upload');
    expect(body.get('chapter')).toBe('true');
    expect(body.getAll('files')).toHaveLength(100);
  });

  it('rejects estimate payloads that omit skippedPages', async () => {
    const { skippedPages: _skippedPages, ...withoutSkipped } = ESTIMATE_PAYLOAD;
    queueResponse(
      new Response(JSON.stringify(withoutSkipped), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      estimateDewatermark(
        [
          { blob: new Blob(['a']), name: '01.png' },
          { blob: new Blob(['b']), name: '02.png' },
        ],
        ESTIMATE_OPTIONS,
      ),
    ).rejects.toThrow('Unexpected response format from dewatermark estimation.');
  });

  it('rejects non-PNG preview data URLs in estimate response', async () => {
    queueResponse(
      new Response(
        JSON.stringify({
          ...ESTIMATE_PAYLOAD,
          templateId: 'tpl-bad',
          alphaPreviewDataUrl: 'javascript:alert(1)',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await expect(
      estimateDewatermark(
        [
          { blob: new Blob(['a']), name: '01.png' },
          { blob: new Blob(['b']), name: '02.png' },
        ],
        { ...ESTIMATE_OPTIONS, neutralColor: false },
      ),
    ).rejects.toThrow('Unexpected response format from dewatermark estimation.');
  });

  it('surfaces plain and structured backend detail messages on errors', async () => {
    queueResponse(
      new Response(JSON.stringify({ detail: 'No consistent repeating watermark was detected.' }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      estimateDewatermark(
        [
          { blob: new Blob(['a']), name: '01.png' },
          { blob: new Blob(['b']), name: '02.png' },
        ],
        ESTIMATE_OPTIONS,
      ),
    ).rejects.toThrow('No consistent repeating watermark was detected.');

    queueResponse(
      new Response(JSON.stringify({ detail: { error: 'Structured backend failure' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      applyDewatermark({ blob: new Blob(['a']), name: '01.png' }, 'tpl-123', APPLY_SETTINGS, 'png', 90),
    ).rejects.toThrow('Structured backend failure');
  });

  it('applies template and preserves numeric zero match scores from headers', async () => {
    queueResponse(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'X-Dewatermark-Status': 'no_match',
          'X-Dewatermark-Matches': '0',
          'X-Dewatermark-Offset-X': '-4',
          'X-Dewatermark-Offset-Y': '0',
          'X-Dewatermark-Match-Score': '0',
        },
      }),
    );

    const applied = await applyDewatermark(
      { blob: new Blob(['a']), name: '01.png' },
      'tpl-123',
      APPLY_SETTINGS,
      'png',
      92,
    );

    expect(applied.status).toBe('no_match');
    expect(applied.matches).toBe(0);
    expect(applied.offsetX).toBe(-4);
    expect(applied.offsetY).toBe(0);
    expect(applied.matchScore).toBe(0);
    expect(applied.blob.size).toBe(4);
    expect(readPostedOptions()).toEqual(
      expect.objectContaining({
        alignment: 'fixed',
        searchRadius: 64,
        minMatchScore: 0.18,
        anchors: APPLY_SETTINGS.anchors,
        fillOpaque: true,
      }),
    );
    expect(readPostedOptions()).not.toEqual(expect.objectContaining({ autoAlign: expect.anything() }));
  });

  it('falls back to cleaned only when the status header is absent', async () => {
    queueResponse(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );

    const applied = await applyDewatermark(
      { blob: new Blob(['a']), name: '01.png' },
      'tpl-123',
      APPLY_SETTINGS,
      'png',
      92,
    );
    expect(applied.status).toBe('cleaned');
    expect(applied.matches).toBe(0);
  });

  it('rejects an unknown page status header', async () => {
    queueResponse(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'X-Dewatermark-Status': 'partial',
        },
      }),
    );

    await expect(
      applyDewatermark({ blob: new Blob(['a']), name: '01.png' }, 'tpl-123', APPLY_SETTINGS, 'png', 92),
    ).rejects.toThrow('Unexpected dewatermark page status.');
  });

  it('swallows network errors on best-effort template deletion', async () => {
    fetchAndReadWithTimeoutAndRetryMock.mockRejectedValue(new Error('offline'));
    await expect(deleteDewatermarkTemplate('tpl-123')).resolves.toBeUndefined();
  });

  it('converts dashboard quality 0.9 to the backend 1-100 scale', async () => {
    queueResponse(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      }),
    );

    await applyDewatermark(
      { blob: new Blob(['a']), name: '01.jpg' },
      'tpl-123',
      APPLY_SETTINGS,
      'image/jpeg',
      0.9,
    );

    expect(readPostedOptions()).toEqual(expect.objectContaining({ outputQuality: 90, outputFormat: 'jpeg' }));
  });
});
