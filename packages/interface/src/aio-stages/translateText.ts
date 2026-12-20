/** Free-text translation stage-run behind the shared transport seam. */
import type {
  TranslationApiResponse,
  TranslatorTextRequestRegion,
} from '../types/dashboard.types';
import type { CustomLlmRequestProfile, LlmRequestSettings } from '../utils/customLlm';
import { appendTranslationSettings, translationTimeout } from './getTranslations';
import { runStageForm, type StageRunOptions } from './transport';
import type { FinishedStageRun, StageRuntime } from './types';

export interface TranslateTextStageArgs {
  modelKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  requestRegions: readonly TranslatorTextRequestRegion[];
  glossary?: LlmRequestSettings['glossary'];
  llmSettings?: LlmRequestSettings | null;
  customProfile?: CustomLlmRequestProfile | null;
}

/** POST /translate for free-text / structured text documents (no image). */
export function runTranslateTextStage(
  args: TranslateTextStageArgs,
  runtime: StageRuntime,
  options: StageRunOptions,
): Promise<FinishedStageRun<TranslationApiResponse>> {
  const form = new FormData();
  form.append('model_key', args.modelKey);
  form.append('source_language', args.sourceLanguage);
  form.append('target_language', args.targetLanguage);
  form.append('regions', JSON.stringify(args.requestRegions));
  appendTranslationSettings(form, args);

  return runStageForm(runtime, options, {
    path: '/translate',
    form,
    timeoutMs: translationTimeout(args.modelKey),
    parse: async (response) =>
      (await response.json()) as TranslationApiResponse,
  });
}
