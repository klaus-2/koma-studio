/** Get Translations stage-run. */
import { getTranslationModelById } from '../models/translation-models-registry';
import type { AioTextRegion, TranslationApiResponse } from '../types/dashboard.types';
import {
  toCustomLlmRequestPayload,
  type CustomLlmRequestProfile,
  type LlmRequestSettings,
} from '../utils/customLlm';
import { createStageForm } from './formPrep';
import { mergeTranslationIntoRegions } from './merge';
import { toTranslateRegionsJson } from './payloads';
import { STAGE_TIMEOUT_MS, runStageForm, type StageRunOptions } from './transport';
import type {
  FinishedStageRun,
  RegionList,
  StageImageRef,
  StageRuntime,
} from './types';

export interface GetTranslationsStageArgs {
  image: StageImageRef;
  modelKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  regions: RegionList;
  fallbackOcrModelKey: string;
  glossary?: LlmRequestSettings['glossary'];
  llmSettings?: LlmRequestSettings | null;
  customProfile?: CustomLlmRequestProfile | null;
  /** AI SFX mode: sets translation_mode + extra_context on the form. */
  sfx?: { extraContext: string };
  bypassCache?: boolean;
}

export function appendTranslationSettings(
  form: FormData,
  args: Pick<GetTranslationsStageArgs, 'modelKey' | 'glossary' | 'llmSettings' | 'customProfile'>,
  file?: File,
): void {
  if (args.modelKey === 'index_translate_9b') {
    const glossary = args.glossary ?? args.llmSettings?.glossary;
    if (glossary?.length) form.append('llm_settings', JSON.stringify({ glossary }));
    return;
  }
  if (!args.llmSettings) return;
  if (file) form.append('file', file);
  form.append('llm_settings', JSON.stringify(args.llmSettings));
  const customPayload = toCustomLlmRequestPayload(args.customProfile);
  if (customPayload) form.append('custom_llm', JSON.stringify(customPayload));
}

export function runGetTranslationsStage(
  args: GetTranslationsStageArgs,
  runtime: StageRuntime,
  options: StageRunOptions,
): Promise<FinishedStageRun<AioTextRegion[]>> {
  // file stays out of the shared prep: it is appended below, only in LLM mode.
  const form = createStageForm({ file: undefined, modelKey: args.modelKey });
  form.append('source_language', args.sourceLanguage);
  form.append('target_language', args.targetLanguage);
  if (args.sfx) {
    form.append('translation_mode', 'sfx');
    form.append('extra_context', args.sfx.extraContext);
  }
  appendTranslationSettings(form, args, args.image.file);
  form.append('regions', toTranslateRegionsJson(args.regions, args.fallbackOcrModelKey));
  if (args.bypassCache) {
    form.append('bypass_cache', 'true');
  }

  return runStageForm(runtime, options, {
    path: '/translate',
    form,
    timeoutMs: getTranslationModelById(args.modelKey)?.runtimeFamily === 'ctranslate2'
      ? STAGE_TIMEOUT_MS.ctranslate2
      : translationTimeout(args.modelKey),
    parse: async (response) => {
      const payload = (await response.json()) as TranslationApiResponse;
      return mergeTranslationIntoRegions(args.regions, payload);
    },
  });
}

export function translationTimeout(modelKey: string): number {
  return modelKey === 'index_translate_9b' ? 600_000 : STAGE_TIMEOUT_MS.getTranslations;
}
