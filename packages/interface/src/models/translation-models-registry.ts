import type { AioLocalModelStage, ModelRuntimeSupport, TranslationModel } from "./types";

import {
  BASE_TRANSLATION_MODELS_REGISTRY,
  DETECT_TEXT_MODELS_REGISTRY,
  RECOGNIZE_TEXT_MODELS_REGISTRY,
} from "./translation-text-model-registry-data";
import {
  CLEAN_IMAGE_MODELS_REGISTRY,
  ENHANCE_IMAGE_MODELS_REGISTRY,
  IMAGE_EDIT_MODELS_REGISTRY,
  SEGMENT_TEXT_MODELS_REGISTRY,
} from "./translation-image-model-registry-data";

export {
  ENHANCE_IMAGE_MODELS_REGISTRY,
  IMAGE_EDIT_MODELS_REGISTRY,
} from "./translation-image-model-registry-data";

export const TRANSLATION_MODELS_REGISTRY: TranslationModel[] = BASE_TRANSLATION_MODELS_REGISTRY;

export const LOCAL_AIO_MODELS_REGISTRY: TranslationModel[] = [
  ...BASE_TRANSLATION_MODELS_REGISTRY,
  ...DETECT_TEXT_MODELS_REGISTRY,
  ...RECOGNIZE_TEXT_MODELS_REGISTRY,
  ...SEGMENT_TEXT_MODELS_REGISTRY,
  ...CLEAN_IMAGE_MODELS_REGISTRY,
  ...IMAGE_EDIT_MODELS_REGISTRY,
  ...ENHANCE_IMAGE_MODELS_REGISTRY,
];

export const LOCAL_AIO_MODELS_BY_ID: Record<string, TranslationModel> =
  Object.fromEntries(LOCAL_AIO_MODELS_REGISTRY.map((model) => [model.id, model]));

export const AIO_LOCAL_MODELS_BY_STAGE: Record<AioLocalModelStage, TranslationModel[]> = {
  translation: BASE_TRANSLATION_MODELS_REGISTRY,
  detectText: DETECT_TEXT_MODELS_REGISTRY,
  recognizeText: RECOGNIZE_TEXT_MODELS_REGISTRY,
  segmentText: SEGMENT_TEXT_MODELS_REGISTRY,
  cleanImage: CLEAN_IMAGE_MODELS_REGISTRY,
  imageEdit: IMAGE_EDIT_MODELS_REGISTRY,
  enhanceImage: ENHANCE_IMAGE_MODELS_REGISTRY,
};

export const TRANSLATION_MODELS_BY_ID: Record<string, TranslationModel> =
  Object.fromEntries(TRANSLATION_MODELS_REGISTRY.map((model) => [model.id, model]));

export const getTranslationModelById = (modelId: string): TranslationModel | null =>
  TRANSLATION_MODELS_BY_ID[modelId] ?? null;

export const getModelRuntimeSupport = (
  model: Readonly<Pick<TranslationModel, "runtimeSupport">>,
): ModelRuntimeSupport => model.runtimeSupport ?? "runnable";

export const isDownloadOnlyModel = (
  model: Readonly<Pick<TranslationModel, "runtimeSupport">>,
): boolean => getModelRuntimeSupport(model) === "download_only";

export const getLocalAioModelById = (modelId: string): TranslationModel | null =>
  LOCAL_AIO_MODELS_BY_ID[modelId] ?? null;

export const modelStageLabel = (stage: AioLocalModelStage): string => {
  if (stage === "translation") return "Translation";
  if (stage === "detectText") return "Detect Text";
  if (stage === "recognizeText") return "Recognize Text";
  if (stage === "segmentText") return "Segment Text";
  if (stage === "cleanImage") return "Clean Image";
  if (stage === "imageEdit") return "Image Edit (AI)";
  return "Enhance Image";
};

export const normalizeLanguage = (value: string): string => {
  const normalized = value.trim().toLowerCase().replace(/_/g, "-");
  if (normalized === "jp") return "ja";
  if (normalized === "zh-hant") return "zh-tw";
  if (normalized === "zh-hans") return "zh-cn";
  return normalized;
};

export const matchesLanguageSet = (supported: ReadonlySet<string>, code: string): boolean => {
  if (!code || code === "*" || code === "all") {
    return true;
  }
  if (code === "auto") {
    return supported.has("auto");
  }
  if (supported.has("*") || supported.has(code)) {
    return true;
  }
  const dashIdx = code.indexOf("-");
  if (dashIdx > 0) {
    const base = code.slice(0, dashIdx);
    if (supported.has(base)) {
      // Respect models that explicitly restrict regional variants (e.g. ["zh", "zh-cn"] without "zh-tw").
      const hasExplicitRegionalSibling = Array.from(supported).some(
        (entry) => entry.startsWith(`${base}-`) && entry !== code,
      );
      if (!hasExplicitRegionalSibling) {
        return true;
      }
    }
  } else {
    // Generic query (e.g. "zh" or "pt") matches models listing a regional variant like "zh-cn" or "pt-br".
    if (Array.from(supported).some((entry) => entry.startsWith(`${code}-`))) {
      return true;
    }
  }
  return false;
};

export const modelSupportsLanguage = (
  model: TranslationModel,
  sourceLanguage: string,
  targetLanguage: string,
): boolean => {
  const source = normalizeLanguage(sourceLanguage);
  const target = normalizeLanguage(targetLanguage);

  const sourceSet = new Set(model.sourceLanguages.map(normalizeLanguage));
  const targetSet = new Set(model.targetLanguages.map(normalizeLanguage));

  return matchesLanguageSet(sourceSet, source) && matchesLanguageSet(targetSet, target);
};

export const listRegistryLanguages = (): string[] => {
  const bucket = new Set<string>();
  LOCAL_AIO_MODELS_REGISTRY.forEach((model) => {
    model.sourceLanguages.forEach((language) => {
      const normalized = normalizeLanguage(language);
      if (normalized !== "*" && normalized !== "multi" && normalized !== "auto") {
        bucket.add(normalized);
      }
    });
  });
  return Array.from(bucket).sort((a, b) => a.localeCompare(b));
};
