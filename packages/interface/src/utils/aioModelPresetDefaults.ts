import {
  AIO_MODEL_PRESET_STORAGE_KEY,
  type AioLanguageModelPreset,
  type AioModelPresetStateV2,
  type AioStageSelection,
} from "../types/aioModelPresets";

export const AIO_DEFAULT_PRESET_ID_PREFIX = "aio-preset-default-";
export const AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY = `${AIO_MODEL_PRESET_STORAGE_KEY}:defaults-seeded-v1`;
export const AIO_DEFAULT_PRESETS_REVISION_STORAGE_KEY = `${AIO_MODEL_PRESET_STORAGE_KEY}:defaults-revision-v1`;
export const AIO_DEFAULT_PRESETS_REVISION = "2";

const stages = (recognizeText: string, getTranslations = "google_translate"): AioStageSelection => ({
  detectText: "font_rtdetr_v2",
  recognizeText,
  getTranslations,
  segmentText: "ctd_text_seg",
  cleanImage: "lama_manga",
});

// Source languages already offered under defaults-seeded-v1; never recreate if deleted.
const LEGACY_SEEDED_SOURCE_LANGUAGES: ReadonlySet<string> = new Set([
  "de", "en", "es", "fr", "it", "ja", "ko", "nl", "ru",
]);

// Previous factory stage selections whose intact copies may upgrade safely in place.
const PREVIOUS_DEFAULT_STAGE_MODELS: Readonly<Record<string, AioStageSelection>> = {
  en: stages("paddleocr_en_v5"),
  ja: stages("meiki_ocr"),
};

const DEFAULT_PRESET_SPECS: ReadonlyArray<readonly [sourceLanguage: string, name: string, stageModels: AioStageSelection]> = [
  ["de", "German Default", stages("paddleocr_latin_v5")],
  ["en", "English Default", stages("baberu_ocr_v1_2")],
  ["es", "Spanish Default", stages("paddleocr_latin_v5")],
  ["fr", "French Default", stages("paddleocr_latin_v5")],
  ["id", "Indonesian Default", stages("paddleocr_latin_v5")],
  ["it", "Italian Default", stages("paddleocr_latin_v5")],
  ["ja", "Japanese Default", stages("hayai_ocr_v2_7")],
  ["ko", "Korean Default", stages("pororo", "nllb-200-1.3b-int8-ct2")],
  ["nl", "Dutch Default", stages("paddleocr_latin_v5")],
  ["pt-br", "Portuguese (Brazil) Default", stages("paddleocr_latin_v5")],
  ["ru", "Russian Default", stages("paddleocr")],
  ["zh-tw", "Chinese (Traditional) Default", stages("ppocr_v6_medium")],
];

export const aioDefaultPresetId = (sourceLanguage: string): string =>
  `${AIO_DEFAULT_PRESET_ID_PREFIX}${sourceLanguage}`;

export const DEFAULT_AIO_MODEL_PRESETS: readonly AioLanguageModelPreset[] = DEFAULT_PRESET_SPECS.map(
  ([sourceLanguage, name, stageModels]) => ({
    id: aioDefaultPresetId(sourceLanguage),
    name,
    description: "",
    sourceLanguage,
    stageModels,
    createdAt: 0,
    updatedAt: 0,
  }),
);

const clonePreset = (preset: AioLanguageModelPreset): AioLanguageModelPreset => ({
  ...preset,
  stageModels: { ...preset.stageModels },
});

export const buildDefaultAioPresetState = (): AioModelPresetStateV2 => ({
  version: 2,
  presets: DEFAULT_AIO_MODEL_PRESETS.map(clonePreset),
  activePresetBySourceLanguage: Object.fromEntries(
    DEFAULT_AIO_MODEL_PRESETS.map((preset) => [preset.sourceLanguage, preset.id]),
  ),
});

const stageModelsMatch = (left: AioStageSelection, right: AioStageSelection): boolean =>
  left.detectText === right.detectText &&
  left.recognizeText === right.recognizeText &&
  left.getTranslations === right.getTranslations &&
  left.segmentText === right.segmentText &&
  left.cleanImage === right.cleanImage;

const isIntactLegacyDefaultPreset = (
  preset: AioLanguageModelPreset,
  target: AioLanguageModelPreset,
  previousStageModels: AioStageSelection,
): boolean =>
  preset.id === target.id &&
  preset.sourceLanguage === target.sourceLanguage &&
  preset.name === target.name &&
  preset.description === "" &&
  preset.createdAt === 0 &&
  preset.updatedAt === 0 &&
  stageModelsMatch(preset.stageModels, previousStageModels);

export const seedDefaultAioPresets = (state: AioModelPresetStateV2): AioModelPresetStateV2 => {
  const coveredLanguages = new Set(state.presets.map((preset) => preset.sourceLanguage));
  const takenIds = new Set(state.presets.map((preset) => preset.id));
  const added = DEFAULT_AIO_MODEL_PRESETS
    .filter((preset) => !coveredLanguages.has(preset.sourceLanguage) && !takenIds.has(preset.id))
    .map(clonePreset);
  if (added.length === 0) return state;
  const activePresetBySourceLanguage = { ...state.activePresetBySourceLanguage };
  for (const preset of added) activePresetBySourceLanguage[preset.sourceLanguage] ??= preset.id;
  return { ...state, presets: [...state.presets, ...added], activePresetBySourceLanguage };
};

export const reconcileDefaultAioPresets = (state: AioModelPresetStateV2): AioModelPresetStateV2 => {
  const defaultsById = new Map(DEFAULT_AIO_MODEL_PRESETS.map((preset) => [preset.id, preset]));
  let updatedCount = 0;
  const updatedPresets = state.presets.map((preset) => {
    const target = defaultsById.get(preset.id);
    const previousStageModels = PREVIOUS_DEFAULT_STAGE_MODELS[preset.sourceLanguage];
    if (!target || !previousStageModels || !isIntactLegacyDefaultPreset(preset, target, previousStageModels)) {
      return preset;
    }
    updatedCount += 1;
    return { ...preset, stageModels: { ...target.stageModels } };
  });

  const coveredLanguages = new Set(updatedPresets.map((preset) => preset.sourceLanguage));
  const takenIds = new Set(updatedPresets.map((preset) => preset.id));
  const added = DEFAULT_AIO_MODEL_PRESETS
    .filter(
      (preset) =>
        !LEGACY_SEEDED_SOURCE_LANGUAGES.has(preset.sourceLanguage) &&
        !coveredLanguages.has(preset.sourceLanguage) &&
        !takenIds.has(preset.id),
    )
    .map(clonePreset);

  if (updatedCount === 0 && added.length === 0) return state;

  const activePresetBySourceLanguage = { ...state.activePresetBySourceLanguage };
  for (const preset of added) activePresetBySourceLanguage[preset.sourceLanguage] ??= preset.id;
  return {
    ...state,
    presets: [...updatedPresets, ...added],
    activePresetBySourceLanguage,
  };
};
