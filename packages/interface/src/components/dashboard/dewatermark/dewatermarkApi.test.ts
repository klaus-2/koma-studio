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
  deduplicateOutputName,
  deleteDewatermarkTemplate,
  estimateDewatermark,
  normalizeOutputFormat,
  toBackendOutputQuality,
} from './dewatermarkApi';

const queueResponse = (response: Response): void => {
  fetchAndReadWithTimeoutAndRetryMock.mockImplementationOnce(
    async (_url: string, read: (response: Response) => Promise<unknown>) => read(response),
  );
};

afterEach(() => {
  fetchAndReadWithTimeoutAndRetryMock.mockReset();
});

describe('dewatermarkApi', () => {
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
    const responsePayload = {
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
      warnings: ['low_sample_count'],
    };
    queueResponse(
      new Response(JSON.stringify(responsePayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await estimateDewatermark(
      [
        { blob: new Blob(['a'], { type: 'image/png' }), name: '01.png' },
        { blob: new Blob(['b'], { type: 'image/png' }), name: '02.png' },
      ],
      {
        roi: null,
        alignment: 'fixed',
        searchRadius: 64,
        maxAlpha: 0.78,
        neutralColor: true,
      },
    );

    expect(result.templateId).toBe('tpl-123');
    expect(result.warnings).toEqual(['low_sample_count']);
    expect(fetchAndReadWithTimeoutAndRetryMock).toHaveBeenCalledTimes(1);
    expect(fetchAndReadWithTimeoutAndRetryMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:8001/dewatermark/estimate',
    );
  });

  it('rejects non-PNG preview data URLs in estimate response', async () => {
    queueResponse(
      new Response(
        JSON.stringify({
          templateId: 'tpl-bad',
          bbox: { x: 0, y: 0, width: 20, height: 20 },
          sampleCount: 2,
          referenceWidth: 100,
          referenceHeight: 100,
          coverageRatio: 0.1,
          meanAlpha: 0.2,
          maxAlpha: 0.4,
          confidence: 0.5,
          alphaPreviewDataUrl: 'javascript:alert(1)',
          colorPreviewDataUrl: 'data:image/png;base64,AA==',
          offsets: [],
          warnings: [],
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
        {
          roi: null,
          alignment: 'fixed',
          searchRadius: 64,
          maxAlpha: 0.78,
          neutralColor: false,
        },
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
        {
          roi: null,
          alignment: 'fixed',
          searchRadius: 64,
          maxAlpha: 0.78,
          neutralColor: false,
        },
      ),
    ).rejects.toThrow('No consistent repeating watermark was detected.');

    queueResponse(
      new Response(JSON.stringify({ detail: { error: 'Structured backend failure' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      applyDewatermark(
        { blob: new Blob(['a']), name: '01.png' },
        'tpl-123',
        {
          strength: 1,
          alphaThreshold: 0.03,
          dehalo: 0.25,
          autoAlign: false,
          searchRadius: 64,
          offsetX: 0,
          offsetY: 0,
        },
        'png',
        90,
      ),
    ).rejects.toThrow('Structured backend failure');
  });

  it('applies template and preserves numeric zero match scores from headers', async () => {
    queueResponse(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'X-Dewatermark-Offset-X': '-4',
          'X-Dewatermark-Offset-Y': '0',
          'X-Dewatermark-Match-Score': '0',
        },
      }),
    );

    const applied = await applyDewatermark(
      { blob: new Blob(['a']), name: '01.png' },
      'tpl-123',
      {
        strength: 1,
        alphaThreshold: 0.03,
        dehalo: 0.25,
        autoAlign: true,
        searchRadius: 64,
        offsetX: 0,
        offsetY: 0,
      },
      'png',
      92,
    );

    expect(applied.offsetX).toBe(-4);
    expect(applied.offsetY).toBe(0);
    expect(applied.matchScore).toBe(0);
    expect(applied.blob.size).toBe(4);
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
      {
        strength: 1,
        alphaThreshold: 0.03,
        dehalo: 0.25,
        autoAlign: false,
        searchRadius: 64,
        offsetX: 0,
        offsetY: 0,
      },
      'image/jpeg',
      0.9,
    );

    const init = fetchAndReadWithTimeoutAndRetryMock.mock.calls[0]?.[2] as RequestInit | undefined;
    const body = init?.body;
    expect(body).toBeInstanceOf(FormData);
    if (!(body instanceof FormData)) return;
    const rawOptions = body.get('options');
    expect(typeof rawOptions).toBe('string');
    if (typeof rawOptions !== 'string') return;
    const parsed: unknown = JSON.parse(rawOptions);
    expect(parsed).toEqual(expect.objectContaining({ outputQuality: 90, outputFormat: 'jpeg' }));
  });
});
