import { describe, expect, it, vi } from 'vitest';

const { capturedSpecs, runStageFormStub } = vi.hoisted(() => {
  const captured: Array<{
    readonly path: string;
    readonly form: FormData;
    readonly timeoutMs: number;
    readonly parse: (response: Response) => Promise<unknown>;
  }> = [];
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
    captured.push(spec);
    const headers = new Headers({
      'X-Aio-Ai-Model-Used': String(spec.form.get('model_key') ?? ''),
      'X-Aio-Ai-Segments': '1',
      'X-Aio-Ai-Skipped': 'empty_page',
    });
    const response = new Response(new Blob(['png'], { type: 'image/png' }), {
      status: 200,
      headers,
    });
    return {
      value: await spec.parse(response),
      notice: null,
    };
  };
  return { capturedSpecs: captured, runStageFormStub: stub };
});

vi.mock('./transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transport')>();
  return {
    ...actual,
    runStageForm: runStageFormStub,
  };
});

import { DEFAULT_AIO_AI_OPTIONS } from '../utils/imageEditModelConfig';
import { runAioAiStage } from './aioAi';
import { STAGE_TIMEOUT_MS } from './transport';

const image = {
  file: new File(['png'], 'page.png', { type: 'image/png' }),
  width: 100,
  height: 100,
};

const stageOptions = {
  stageLabel: 'AIO AI',
  failurePrefix: 'AIO AI failed',
  parseApiError: async () => 'error',
};

describe('runAioAiStage', () => {
  it('uses localImageEdit timeout for local_image_edit:* models and parses empty_page skip header', async () => {
    capturedSpecs.length = 0;

    const localResult = await runAioAiStage(
      {
        image,
        modelKey: 'local_image_edit:flux2_klein_4b_gguf_q2',
        sourceLanguage: 'ja',
        targetLanguage: 'pt-BR',
        options: DEFAULT_AIO_AI_OPTIONS,
        additionalInstructions: '',
      },
      { localApiUrl: 'http://127.0.0.1:8765' },
      stageOptions,
    );

    expect(capturedSpecs[0]?.timeoutMs).toBe(STAGE_TIMEOUT_MS.localImageEdit);
    expect(localResult.value.skipped).toBe(true);
    expect(localResult.value.modelUsed).toBe(
      'local_image_edit:flux2_klein_4b_gguf_q2',
    );

    await runAioAiStage(
      {
        image,
        modelKey: 'gemini_2_0_flash_ocr',
        sourceLanguage: 'ja',
        targetLanguage: 'pt-BR',
        options: DEFAULT_AIO_AI_OPTIONS,
        additionalInstructions: '',
      },
      { localApiUrl: 'http://127.0.0.1:8765' },
      stageOptions,
    );

    expect(capturedSpecs[1]?.timeoutMs).toBe(STAGE_TIMEOUT_MS.aioAi);
  });
});
