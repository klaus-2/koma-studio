import { isDownloadOnlyModel, modelSupportsLanguage, normalizeLanguage } from "../models/translation-models-registry";
import type { TranslationModel } from "../models/types";

export const TRANSLATION_AUTO_MODEL_KEY = "__auto__";

export const isTranslationAutoSelectionKey = (value: string): boolean =>
  value === TRANSLATION_AUTO_MODEL_KEY;

export interface TranslationAutoDeviceInfo {
  readonly has_gpu: boolean;
  readonly vram_gb: number | null;
}

export interface TranslationAutoInstallEntryLike {
  readonly status: string;
}

export interface TranslationAutoResolutionInput {
  readonly registryModels: readonly TranslationModel[];
  readonly installEntries: Readonly<
    Record<string, TranslationAutoInstallEntryLike | undefined>
  >;
  readonly sourceLanguage: string;
  readonly targetLanguage: string;
  readonly deviceInfo: TranslationAutoDeviceInfo | null;
}

export interface TranslationAutoResolutionResult {
  readonly modelKey: string | null;
  readonly resolvedName: string;
  readonly resolvedFrom: "auto";
}

export interface TranslationAutoResolved {
  readonly key: string;
  readonly name: string;
}

const HIGH_VRAM_FLOOR_GB = 8.0;
const GPU_VRAM_FLOOR_GB = 3.5;

const JA_EN_HIGH_VRAM_PREFERENCE: readonly string[] = [
  "hy_mt3_1_8b",
  "index_translate_9b",
  "lfm2_350m_enjp_mt",
  "sugoi_v4_ja_en_ct2",
  "nllb-200-1.3b-int8-ct2",
  "m2m100_1_2b_ct2",
  "nllb-200-600m-int8",
];
const JA_EN_GPU_PREFERENCE: readonly string[] = [
  "hy_mt3_1_8b",
  "lfm2_350m_enjp_mt",
  "sugoi_v4_ja_en_ct2",
  "nllb-200-1.3b-int8-ct2",
  "m2m100_1_2b_ct2",
  "nllb-200-600m-int8",
];
const JA_EN_CPU_PREFERENCE: readonly string[] = [
  "hy_mt3_1_8b",
  "lfm2_350m_enjp_mt",
  "nllb-200-1.3b-int8-ct2",
  "m2m100_1_2b_ct2",
  "nllb-200-600m-int8",
];
const TO_EN_HIGH_VRAM_PREFERENCE: readonly string[] = [
  "hy_mt3_1_8b",
  "index_translate_9b",
  "m2m100_1_2b_ct2",
  "nllb-200-1.3b-int8-ct2",
  "nllb-200-600m-int8",
];
const PRIMARY_HIGH_VRAM_PREFERENCE: readonly string[] = [
  "index_translate_9b",
  "hy_mt3_1_8b",
  "m2m100_1_2b_ct2",
  "nllb-200-1.3b-int8-ct2",
  "nllb-200-600m-int8",
  "lfm2_350m_enjp_mt",
];
const OTHER_PAIRS_STANDARD_PREFERENCE: readonly string[] = [
  "hy_mt3_1_8b",
  "m2m100_1_2b_ct2",
  "nllb-200-1.3b-int8-ct2",
  "nllb-200-600m-int8",
  "lfm2_350m_enjp_mt",
];

const isInstalledEntry = (
  entry: TranslationAutoInstallEntryLike | undefined,
): boolean => entry?.status === "installed" || entry?.status === "update_available";

const preferenceTableFor = (
  sourceLanguage: string,
  targetLanguage: string,
  deviceInfo: TranslationAutoDeviceInfo | null,
): readonly string[] => {
  const src = normalizeLanguage(sourceLanguage);
  const tgt = normalizeLanguage(targetLanguage);
  const vram = deviceInfo?.has_gpu ? (deviceInfo.vram_gb ?? 0) : 0;
  const hasHighVram = vram >= HIGH_VRAM_FLOOR_GB;
  const hasMidGpu = vram >= GPU_VRAM_FLOOR_GB;

  if (src === "ja" && tgt === "en") {
    if (hasHighVram) return JA_EN_HIGH_VRAM_PREFERENCE;
    return hasMidGpu ? JA_EN_GPU_PREFERENCE : JA_EN_CPU_PREFERENCE;
  }
  if (hasHighVram) {
    return tgt === "en" ? TO_EN_HIGH_VRAM_PREFERENCE : PRIMARY_HIGH_VRAM_PREFERENCE;
  }
  return OTHER_PAIRS_STANDARD_PREFERENCE;
};

export function resolveTranslationAutoModel(
  input: TranslationAutoResolutionInput,
): TranslationAutoResolutionResult {
  const preference = preferenceTableFor(
    input.sourceLanguage,
    input.targetLanguage,
    input.deviceInfo,
  );
  const byId = new Map(
    input.registryModels.map((model) => [model.id, model] as const),
  );
  for (const modelId of preference) {
    const model = byId.get(modelId);
    if (!model || isDownloadOnlyModel(model)) {
      continue;
    }
    if (
      !modelSupportsLanguage(model, input.sourceLanguage, input.targetLanguage)
    ) {
      continue;
    }
    if (!isInstalledEntry(input.installEntries[modelId])) {
      continue;
    }
    return { modelKey: model.id, resolvedName: model.name, resolvedFrom: "auto" };
  }
  return { modelKey: null, resolvedName: "", resolvedFrom: "auto" };
}

export const toAutoResolvedBadge = (
  result: TranslationAutoResolutionResult,
): TranslationAutoResolved | null =>
  result.modelKey === null
    ? null
    : { key: result.modelKey, name: result.resolvedName };

export function resolveTranslationStageExecutionKey(
  selectionKey: string,
  input: TranslationAutoResolutionInput,
): string {
  if (!isTranslationAutoSelectionKey(selectionKey)) {
    return selectionKey;
  }
  return resolveTranslationAutoModel(input).modelKey ?? selectionKey;
}
