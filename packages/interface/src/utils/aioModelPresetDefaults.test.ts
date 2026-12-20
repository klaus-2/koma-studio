import { beforeEach, describe, expect, it } from "vitest";
import { getRecommendedModelIdsForStage } from "../components/ModelManagerModal/recommendedInstall";
import { DEFAULT_AIO_STAGE_OPTIONS } from "../models/aioStageCatalog";
import {
  AIO_MODEL_PRESET_STORAGE_KEY,
  aioModelPresetStateV2Schema,
  type AioStageKey,
} from "../types/aioModelPresets";
import {
  AIO_DEFAULT_PRESETS_REVISION,
  AIO_DEFAULT_PRESETS_REVISION_STORAGE_KEY,
  AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY,
  DEFAULT_AIO_MODEL_PRESETS,
  aioDefaultPresetId,
  buildDefaultAioPresetState,
  reconcileDefaultAioPresets,
  seedDefaultAioPresets,
} from "./aioModelPresetDefaults";
import { applyPresetToStageSelection, deletePreset, loadPresetState } from "./aioModelPresets";

const MANAGED_MODEL_KEYS = new Set(["nllb-200-1.3b-int8-ct2"]);

const defaultIds = () => DEFAULT_AIO_MODEL_PRESETS.map((preset) => preset.id).sort();

describe("default AIO model presets", () => {
  beforeEach(() => window.localStorage.clear());

  it("passes the strict state schema", () => {
    expect(aioModelPresetStateV2Schema.safeParse(buildDefaultAioPresetState()).success).toBe(true);
  });

  it("ships exactly one active preset per language", () => {
    const state = buildDefaultAioPresetState();
    expect(new Set(state.presets.map((preset) => preset.sourceLanguage)).size).toBe(state.presets.length);
    for (const preset of state.presets) {
      expect(state.activePresetBySourceLanguage[preset.sourceLanguage]).toBe(preset.id);
    }
  });

  it("only references models known to the stage catalog", () => {
    for (const preset of DEFAULT_AIO_MODEL_PRESETS) {
      for (const [stage, model] of Object.entries(preset.stageModels)) {
        const keys = DEFAULT_AIO_STAGE_OPTIONS[stage as AioStageKey].map((option) => option.key);
        expect(keys.includes(model) || MANAGED_MODEL_KEYS.has(model), `${preset.id}.${stage} -> ${model}`).toBe(true);
      }
    }
  });

  it("seeds every default on a fresh install", () => {
    const state = loadPresetState();
    expect(state.presets.map((preset) => preset.id).sort()).toEqual(defaultIds());
    expect(window.localStorage.getItem(AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY)).not.toBeNull();
  });

  it("keeps existing user presets and only fills missing languages", () => {
    const japanese = DEFAULT_AIO_MODEL_PRESETS.find((preset) => preset.sourceLanguage === "ja")!;
    const mine = {
      ...japanese,
      id: "user-ja",
      name: "Mine",
      stageModels: { ...japanese.stageModels, recognizeText: "paddleocr" },
      createdAt: 5,
      updatedAt: 5,
    };
    window.localStorage.setItem(
      AIO_MODEL_PRESET_STORAGE_KEY,
      JSON.stringify({ version: 2, presets: [mine], activePresetBySourceLanguage: { ja: "user-ja" } }),
    );
    const state = loadPresetState();
    expect(state.activePresetBySourceLanguage.ja).toBe("user-ja");
    expect(state.presets.some((preset) => preset.id === aioDefaultPresetId("ja"))).toBe(false);
    expect(state.activePresetBySourceLanguage.en).toBe(aioDefaultPresetId("en"));
  });

  it("does not bring back a default the user deleted", () => {
    loadPresetState();
    deletePreset(aioDefaultPresetId("fr"));
    expect(loadPresetState().presets.some((preset) => preset.id === aioDefaultPresetId("fr"))).toBe(false);
  });

  it("is a no-op when every language is already covered", () => {
    const state = buildDefaultAioPresetState();
    expect(seedDefaultAioPresets(state)).toBe(state);
    expect(reconcileDefaultAioPresets(state)).toBe(state);
  });

  it("applies winners per tested source language and records the revision on a fresh install", () => {
    const state = loadPresetState();
    const byLang = new Map(state.presets.map((preset) => [preset.sourceLanguage, preset]));
    expect(byLang.get("en")?.stageModels.recognizeText).toBe("baberu_ocr_v1_2");
    expect(byLang.get("ja")?.stageModels.recognizeText).toBe("hayai_ocr_v2_7");
    expect(byLang.get("id")?.stageModels.recognizeText).toBe("paddleocr_latin_v5");
    expect(byLang.get("pt-br")?.stageModels.recognizeText).toBe("paddleocr_latin_v5");
    expect(byLang.get("zh-tw")?.stageModels.recognizeText).toBe("ppocr_v6_medium");
    expect(byLang.get("ko")?.stageModels.recognizeText).toBe("pororo");
    expect(byLang.get("ko")?.stageModels.getTranslations).toBe("google_translate");
    expect(byLang.get("ru")?.stageModels.recognizeText).toBe("paddleocr");
    for (const preset of state.presets) {
      expect(preset.stageModels.detectText).toBe("font_rtdetr_v2");
      expect(preset.stageModels.segmentText).toBe("ctd_text_seg");
      expect(preset.stageModels.cleanImage).toBe("lama_manga");
    }
    expect(window.localStorage.getItem(AIO_DEFAULT_PRESETS_REVISION_STORAGE_KEY)).toBe(
      AIO_DEFAULT_PRESETS_REVISION,
    );
  });

  it("upgrades intact legacy factory presets once without clobbering edits, duplicates, active custom presets, or deletions", () => {
    const oldEn = {
      id: aioDefaultPresetId("en"),
      name: "English Default",
      description: "",
      sourceLanguage: "en",
      stageModels: {
        detectText: "font_rtdetr_v2",
        recognizeText: "paddleocr_en_v5",
        getTranslations: "google_translate",
        segmentText: "ctd_text_seg",
        cleanImage: "lama_manga",
      },
      createdAt: 0,
      updatedAt: 0,
    };
    const editedJa = {
      id: aioDefaultPresetId("ja"),
      name: "Japanese Default",
      description: "",
      sourceLanguage: "ja",
      stageModels: {
        detectText: "font_rtdetr_v2",
        recognizeText: "meiki_ocr",
        getTranslations: "google_translate",
        segmentText: "ctd_text_seg",
        cleanImage: "lama_manga",
      },
      createdAt: 0,
      updatedAt: 42,
    };
    const duplicateNameEn = {
      ...oldEn,
      id: "custom-en-dup",
      createdAt: 10,
      updatedAt: 10,
    };
    const customPtBr = {
      id: "custom-pt-br",
      name: "My PT-BR",
      description: "",
      sourceLanguage: "pt-br",
      stageModels: {
        detectText: "font_rtdetr_v2",
        recognizeText: "custom_ocr:mine",
        getTranslations: "custom:mine",
        segmentText: "ctd_text_seg",
        cleanImage: "aot",
      },
      createdAt: 12,
      updatedAt: 12,
    };
    window.localStorage.setItem(AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY, "1");
    window.localStorage.setItem(
      AIO_MODEL_PRESET_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        presets: [oldEn, editedJa, duplicateNameEn, customPtBr],
        activePresetBySourceLanguage: {
          en: "custom-en-dup",
          ja: aioDefaultPresetId("ja"),
          "pt-br": "custom-pt-br",
        },
      }),
    );

    const upgraded = loadPresetState();
    const byId = new Map(upgraded.presets.map((preset) => [preset.id, preset]));

    expect(byId.get(aioDefaultPresetId("en"))?.stageModels.recognizeText).toBe("baberu_ocr_v1_2");
    expect(upgraded.activePresetBySourceLanguage.en).toBe("custom-en-dup");
    expect(byId.get("custom-en-dup")?.stageModels.recognizeText).toBe("paddleocr_en_v5");
    expect(byId.get(aioDefaultPresetId("ja"))?.stageModels.recognizeText).toBe("meiki_ocr");
    expect(byId.has(aioDefaultPresetId("fr"))).toBe(false);
    expect(byId.get("custom-pt-br")?.stageModels.getTranslations).toBe("custom:mine");
    expect(byId.has(aioDefaultPresetId("pt-br"))).toBe(false);
    expect(upgraded.activePresetBySourceLanguage["pt-br"]).toBe("custom-pt-br");
    expect(byId.get(aioDefaultPresetId("id"))?.stageModels.recognizeText).toBe("paddleocr_latin_v5");
    expect(upgraded.activePresetBySourceLanguage.id).toBe(aioDefaultPresetId("id"));
    expect(byId.get(aioDefaultPresetId("zh-tw"))?.stageModels.recognizeText).toBe("ppocr_v6_medium");
    expect(upgraded.activePresetBySourceLanguage["zh-tw"]).toBe(aioDefaultPresetId("zh-tw"));

    deletePreset(aioDefaultPresetId("id"));
    const reloaded = loadPresetState();
    expect(reloaded.presets.some((preset) => preset.id === aioDefaultPresetId("id"))).toBe(false);
  });

  it("reports unavailable winning models via unappliedStages without overriding custom: selections", () => {
    const jaPreset = DEFAULT_AIO_MODEL_PRESETS.find((preset) => preset.sourceLanguage === "ja");
    if (!jaPreset) throw new Error("Missing Japanese default preset");
    const current = {
      detectText: "font_rtdetr_v2",
      recognizeText: "custom_ocr:manual",
      getTranslations: "custom:manual",
      segmentText: "ctd_text_seg",
      cleanImage: "lama_manga",
    };
    const applied = applyPresetToStageSelection(jaPreset, current, {
      detectText: ["font_rtdetr_v2"],
      recognizeText: ["manga_ocr"],
      getTranslations: ["google_translate"],
      segmentText: ["ctd_text_seg"],
      cleanImage: ["lama_manga"],
    });
    expect(applied.unappliedStages).toEqual(["recognizeText"]);
    expect(applied.selection.recognizeText).toBe("custom_ocr:manual");
    expect(applied.selection.detectText).toBe("font_rtdetr_v2");
  });

  it("upgrades an intact legacy Japanese factory preset in place and matches zh-tw install recommendations", () => {
    const intactOldJa = {
      id: aioDefaultPresetId("ja"),
      name: "Japanese Default",
      description: "",
      sourceLanguage: "ja",
      stageModels: {
        detectText: "font_rtdetr_v2",
        recognizeText: "meiki_ocr",
        getTranslations: "google_translate",
        segmentText: "ctd_text_seg",
        cleanImage: "lama_manga",
      },
      createdAt: 0,
      updatedAt: 0,
    };
    window.localStorage.setItem(AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY, "1");
    window.localStorage.setItem(
      AIO_MODEL_PRESET_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        presets: [intactOldJa],
        activePresetBySourceLanguage: { ja: aioDefaultPresetId("ja") },
      }),
    );

    const upgraded = loadPresetState();
    const byId = new Map(upgraded.presets.map((preset) => [preset.id, preset]));
    expect(byId.get(aioDefaultPresetId("ja"))?.stageModels.recognizeText).toBe("hayai_ocr_v2_7");
    expect(upgraded.activePresetBySourceLanguage.ja).toBe(aioDefaultPresetId("ja"));

    const zhTwPreset = byId.get(aioDefaultPresetId("zh-tw"));
    expect(zhTwPreset?.stageModels.recognizeText).toBe("ppocr_v6_medium");
    expect(getRecommendedModelIdsForStage("recognizeText", "zh-tw")).toEqual([
      zhTwPreset?.stageModels.recognizeText,
    ]);
  });

  it("migrates intact revision-2 Korean factory preset away from low-scoring nllb-200-1.3b-int8-ct2 without overwriting user edits", () => {
    const intactOldKo = {
      id: aioDefaultPresetId("ko"),
      name: "Korean Default",
      description: "",
      sourceLanguage: "ko",
      stageModels: {
        detectText: "font_rtdetr_v2",
        recognizeText: "pororo",
        getTranslations: "nllb-200-1.3b-int8-ct2",
        segmentText: "ctd_text_seg",
        cleanImage: "lama_manga",
      },
      createdAt: 0,
      updatedAt: 0,
    };
    window.localStorage.setItem(AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY, "1");
    window.localStorage.setItem(AIO_DEFAULT_PRESETS_REVISION_STORAGE_KEY, "2");
    window.localStorage.setItem(
      AIO_MODEL_PRESET_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        presets: [intactOldKo],
        activePresetBySourceLanguage: { ko: aioDefaultPresetId("ko") },
      }),
    );

    const upgraded = loadPresetState();
    const koPreset = upgraded.presets.find((p) => p.id === aioDefaultPresetId("ko"));
    expect(koPreset?.stageModels.getTranslations).toBe("google_translate");

    window.localStorage.clear();
    window.localStorage.setItem(AIO_DEFAULT_PRESETS_SEEDED_STORAGE_KEY, "1");
    window.localStorage.setItem(AIO_DEFAULT_PRESETS_REVISION_STORAGE_KEY, "2");
    window.localStorage.setItem(
      AIO_MODEL_PRESET_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        presets: [{ ...intactOldKo, updatedAt: 99 }],
        activePresetBySourceLanguage: { ko: aioDefaultPresetId("ko") },
      }),
    );
    const preserved = loadPresetState();
    const editedKo = preserved.presets.find((p) => p.id === aioDefaultPresetId("ko"));
    expect(editedKo?.stageModels.getTranslations).toBe("nllb-200-1.3b-int8-ct2");
  });
});
