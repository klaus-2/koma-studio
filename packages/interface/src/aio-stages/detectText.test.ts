import { describe, expect, it, vi } from 'vitest';

const { setMockPayload, runStageFormStub } = vi.hoisted(() => {
  let payload: unknown = { regions: [] };
  const stub = async <T>(
    _runtime: unknown,
    _options: unknown,
    spec: {
      readonly path: string;
      readonly form: FormData;
      readonly timeoutMs: number;
      readonly parse: (response: Response) => Promise<T>;
    },
  ) => {
    const response = new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    return {
      value: await spec.parse(response),
      notice: null,
    };
  };
  return {
    setMockPayload: (next: unknown) => {
      payload = next;
    },
    runStageFormStub: stub,
  };
});

vi.mock('./transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transport')>();
  return {
    ...actual,
    runStageForm: runStageFormStub,
  };
});

import {
  DEFAULT_DETECT_MAX_AREA_RATIO,
  runDetectTextStage,
} from './detectText';
import { DEFAULT_DETECT_MAX_AREA_RATIO as REEXPORTED_MAX_AREA_RATIO } from './index';

const image = {
  file: new File(['png'], 'page.png', { type: 'image/png' }),
  width: 1000,
  height: 1000,
};

const stageRuntime = {
  localApiUrl: 'http://127.0.0.1:8765',
  signal: null,
};

const stageOptions = {
  stageLabel: 'Detect Text',
  failurePrefix: 'Failed to detect text',
  parseApiError: async () => 'error',
};

describe('runDetectTextStage', () => {
  it('exports DEFAULT_DETECT_MAX_AREA_RATIO = 0.75 from detectText and index', () => {
    expect(DEFAULT_DETECT_MAX_AREA_RATIO).toBe(0.75);
    expect(REEXPORTED_MAX_AREA_RATIO).toBe(0.75);
  });

  it('rejects full-page detections (> 75% area) by default when maxAreaRatio is omitted', async () => {
    setMockPayload({
      image_width: 1000,
      image_height: 1000,
      detections: [
        // 900x900 = 810,000 / 1,000,000 = 0.81 > 0.75 with score < 0.9 (should be dropped)
        { id: 'full-page', bbox: [50, 50, 950, 950], score: 0.85, label: 'text_bubble' },
        // 200x100 = 20,000 / 1,000,000 = 0.02 <= 0.75 (should be kept)
        { id: 'normal-bubble', bbox: [100, 120, 300, 220], score: 0.85, label: 'text_bubble' },
      ],
    });

    const result = await runDetectTextStage(
      {
        image,
        modelKey: 'ctd',
        sourceLanguage: 'ja',
        minRegionSize: 24,
      },
      stageRuntime,
      stageOptions,
    );

    expect(result.value).toHaveLength(1);
    expect(result.value[0]?.id).toBe('normal-bubble');
    expect(result.value[0]?.bbox).toEqual([100, 120, 300, 220]);
  });

  it('respects an explicit maxAreaRatio override', async () => {
    setMockPayload({
      image_width: 1000,
      image_height: 1000,
      detections: [
        // 900x900 = 0.81 <= 0.95 (kept when caller explicitly raises threshold)
        { id: 'large-panel', bbox: [50, 50, 950, 950], score: 0.85, label: 'text_bubble' },
      ],
    });

    const result = await runDetectTextStage(
      {
        image,
        modelKey: 'ctd',
        sourceLanguage: 'ja',
        minRegionSize: 24,
        maxAreaRatio: 0.95,
      },
      stageRuntime,
      stageOptions,
    );

    expect(result.value).toHaveLength(1);
    expect(result.value[0]?.id).toBe('large-panel');
    expect(result.value[0]?.bbox).toEqual([50, 50, 950, 950]);
  });
});
