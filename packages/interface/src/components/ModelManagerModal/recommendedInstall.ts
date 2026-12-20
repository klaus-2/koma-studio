import type {
  AioLocalModelStage,
  InstallAllSummary,
  ModelInstallState,
  TranslationModel,
} from '../../models/types';
import {
  AIO_LOCAL_MODELS_BY_STAGE,
  LOCAL_AIO_MODELS_BY_ID,
  TRANSLATION_MODELS_BY_ID,
  isDownloadOnlyModel,
  listRegistryLanguages,
  modelSupportsLanguage,
  normalizeLanguage,
} from '../../models/translation-models-registry';
import {
  evaluateAndRankStageModels,
  evaluateKomaModel,
  type HardwareInfo,
} from '../../models/hardware-compatibility';

export const ELIGIBLE_INSTALL_STATUSES = new Set<ModelInstallState['status']>([
  'not_installed',
  'update_available',
  'failed',
  'cancelled',
  'incomplete',
]);

const STAGE_RECOMMENDED_MODEL_IDS: Partial<Record<AioLocalModelStage, string[]>> = {
  detectText: ['font_rtdetr_v2'],
  segmentText: ['ctd_text_seg'],
  cleanImage: ['lama_manga'],
  imageEdit: ['flux2_klein_4b_gguf_q4'],
};

const RECOGNIZE_TEXT_RECOMMENDED_BY_LANGUAGE: Record<string, string[]> = {
  ja: ['hayai_ocr_v2_7'],
  ko: ['pororo'],
  en: ['baberu_ocr_v1_2'],
  zh: ['paddleocr_ch_v5'],
  'zh-cn': ['paddleocr_ch_v5'],
  'zh-tw': ['ppocr_v6_medium'],
  ru: ['paddleocr'],
  ar: ['easyocr'],
  th: ['easyocr'],
  fr: ['paddleocr_latin_v5'],
  de: ['paddleocr_latin_v5'],
  nl: ['paddleocr_latin_v5'],
  es: ['paddleocr_latin_v5'],
  it: ['paddleocr_latin_v5'],
  pt: ['paddleocr_latin_v5'],
  'pt-br': ['paddleocr_latin_v5'],
  tr: ['paddleocr_latin_v5'],
  pl: ['paddleocr_latin_v5'],
  vi: ['paddleocr_latin_v5'],
  id: ['paddleocr_latin_v5'],
  hu: ['paddleocr_latin_v5'],
  fi: ['paddleocr_latin_v5'],
};

const RECOGNIZE_TEXT_HARDWARE_FALLBACKS: Record<string, string[]> = {
  ja: ['baberu_ocr_v1_2'],
};

const TRANSLATION_RECOMMENDED_BY_LANGUAGE: Record<string, string[]> = {
  en: ['m2m100_1_2b_ct2'],
  de: ['m2m100_1_2b_ct2'],
  es: ['nllb-200-600m-int8'],
};

const JAPANESE_TRANSLATION_RECOMMENDED_BY_TARGET: Record<string, string[]> = {
  zh: ['sakura_1_5b_qwen2_5_v1_0'],
  'zh-cn': ['sakura_1_5b_qwen2_5_v1_0'],
  en: ['sugoi_v4_ja_en_ct2'],
};

const KNOWN_LANGUAGE_SET = new Set(listRegistryLanguages());

const getRecognizeTextRecommendation = (language: string): string[] => {
  const source = normalizeLanguage(language);
  if (!source) return [];
  return RECOGNIZE_TEXT_RECOMMENDED_BY_LANGUAGE[source] ?? [];
};

const getTranslationRecommendation = (
  language: string,
  targetLanguage: string | undefined,
): string[] => {
  const source = normalizeLanguage(language);
  if (!source || !KNOWN_LANGUAGE_SET.has(source)) return [];

  const target = normalizeLanguage(targetLanguage ?? '');
  if (!target) {
    if (source === 'ja') return ['sakura_1_5b_qwen2_5_v1_0'];
    if (source === 'ko') return ['hy_mt3_7b'];
    return TRANSLATION_RECOMMENDED_BY_LANGUAGE[source] ?? [];
  }

  const preferred = source === 'ja'
    ? JAPANESE_TRANSLATION_RECOMMENDED_BY_TARGET[target]
    : TRANSLATION_RECOMMENDED_BY_LANGUAGE[source];
  const candidates = [...(preferred ?? []), 'hy_mt3_7b', 'm2m100_1_2b_ct2'];
  const supportsPair = (model: TranslationModel | undefined) =>
    model !== undefined && !isDownloadOnlyModel(model) && modelSupportsLanguage(model, source, target);
  const match = candidates.map((id) => TRANSLATION_MODELS_BY_ID[id]).find(supportsPair)
    ?? AIO_LOCAL_MODELS_BY_STAGE.translation.find(supportsPair);
  return match ? [match.id] : [];
};

function adaptRecommendedIdsForHardware(
  stage: AioLocalModelStage,
  curatedIds: string[],
  language: string,
  targetLanguage: string | undefined,
  hardware: HardwareInfo | null | undefined,
  fallbackIds: readonly string[] = [],
): string[] {
  if (!hardware || hardware.source === 'unknown' || curatedIds.length === 0) {
    return curatedIds;
  }

  const fitsHardware = (id: string): boolean => {
    const model = LOCAL_AIO_MODELS_BY_ID[id];
    if (!model) return true;
    const ev = evaluateKomaModel(model, hardware);
    return !ev.aboveHardware && ev.status !== 'cannot-run';
  };
  if (curatedIds.every(fitsHardware)) return curatedIds;

  const curatedFallback = fallbackIds.find((id) => {
    const model = LOCAL_AIO_MODELS_BY_ID[id];
    return model !== undefined && !isDownloadOnlyModel(model) && !model.nonCommercial && fitsHardware(id);
  });
  if (curatedFallback) return [curatedFallback];

  const source = normalizeLanguage(language);
  const target = normalizeLanguage(targetLanguage ?? '');
  const stageModels = AIO_LOCAL_MODELS_BY_STAGE[stage] ?? [];
  const languageMatched = stageModels.filter((model) => {
    if (isDownloadOnlyModel(model) || model.nonCommercial) return false;
    if (stage === 'translation') {
      if (!source || source === 'all') return true;
      return modelSupportsLanguage(model, source, target || '*');
    }
    if (stage === 'recognizeText') {
      if (!source || source === 'all') return true;
      return modelSupportsLanguage(model, source, '*');
    }
    return true;
  });

  const evaluations = evaluateAndRankStageModels(languageMatched, hardware);
  const best = languageMatched
    .filter((model) => {
      const ev = evaluations.get(model.id);
      return ev !== undefined && !ev.aboveHardware && ev.status !== 'cannot-run';
    })
    .sort((a, b) => (evaluations.get(b.id)?.rank ?? 0) - (evaluations.get(a.id)?.rank ?? 0))[0];

  return best ? [best.id] : curatedIds;
}

export const getRecommendedModelIdsForStage = (
  stage: AioLocalModelStage,
  language: string,
  targetLanguage?: string,
  hardware?: HardwareInfo | null,
): string[] | null => {
  const stageWideIds = STAGE_RECOMMENDED_MODEL_IDS[stage];
  if (stageWideIds) {
    return adaptRecommendedIdsForHardware(stage, stageWideIds, language, targetLanguage, hardware);
  }

  if (stage === 'recognizeText') {
    const source = normalizeLanguage(language);
    return adaptRecommendedIdsForHardware(
      stage,
      getRecognizeTextRecommendation(language),
      language,
      targetLanguage,
      hardware,
      RECOGNIZE_TEXT_HARDWARE_FALLBACKS[source] ?? [],
    );
  }

  if (stage === 'translation') {
    return adaptRecommendedIdsForHardware(
      stage,
      getTranslationRecommendation(language, targetLanguage),
      language,
      targetLanguage,
      hardware,
    );
  }

  return null;
};

export const buildScopedInstallSummary = (
  entries: Record<string, ModelInstallState>,
  localStageFilter: AioLocalModelStage | null,
  languageFilter: string,
  targetLanguage: string | undefined,
  fallbackSummary: InstallAllSummary,
  estimateBytes: (model: TranslationModel) => number,
  hardware?: HardwareInfo | null,
): InstallAllSummary => {
  if (!localStageFilter) {
    return fallbackSummary;
  }

  const recommendedModelIds = getRecommendedModelIdsForStage(
    localStageFilter,
    languageFilter,
    targetLanguage,
    hardware,
  );
  const recommendedIdSet =
    recommendedModelIds === null ? null : new Set(recommendedModelIds);

  const eligible = Object.values(entries).filter((entry) => {
    if (entry.model.stage !== localStageFilter) {
      return false;
    }
    if (!ELIGIBLE_INSTALL_STATUSES.has(entry.status)) {
      return false;
    }
    if (recommendedIdSet === null) {
      return true;
    }
    return recommendedIdSet.has(entry.model.id);
  });

  const totalBytes = eligible.reduce(
    (accumulator, entry) => accumulator + estimateBytes(entry.model),
    0,
  );

  return {
    totalBytes,
    requiredBytes: totalBytes,
    eligibleModelIds: eligible.map((entry) => entry.model.id),
  };
};

export const ALL_AIO_LOCAL_STAGES: readonly AioLocalModelStage[] = [
  'translation',
  'detectText',
  'recognizeText',
  'segmentText',
  'cleanImage',
  'enhanceImage',
];

const EMPTY_SCOPED_SUMMARY: InstallAllSummary = {
  totalBytes: 0,
  requiredBytes: 0,
  eligibleModelIds: [],
};

export const buildMultiStageInstallSummary = (
  entries: Record<string, ModelInstallState>,
  stages: readonly AioLocalModelStage[],
  languageFilter: string,
  targetLanguage: string | undefined,
  estimateBytes: (model: TranslationModel) => number,
  hardware?: HardwareInfo | null,
): InstallAllSummary => {
  const seen = new Set<string>();
  const eligibleModelIds: string[] = [];
  let totalBytes = 0;

  for (const stage of stages) {
    const scoped = buildScopedInstallSummary(
      entries,
      stage,
      languageFilter,
      targetLanguage,
      EMPTY_SCOPED_SUMMARY,
      estimateBytes,
      hardware,
    );
    for (const modelId of scoped.eligibleModelIds) {
      if (seen.has(modelId)) continue;
      const entry = entries[modelId];
      if (!entry) continue;
      seen.add(modelId);
      eligibleModelIds.push(modelId);
      totalBytes += estimateBytes(entry.model);
    }
  }

  return { totalBytes, requiredBytes: totalBytes, eligibleModelIds };
};
