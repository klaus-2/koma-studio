import { describe, expect, test } from "vitest";
import { getLocalImageEditSpec, isLocalImageEditModelKey, LOCAL_IMAGE_EDIT_PREFIX } from "../utils/imageEditLocalModels";

import { buildModelInstallStates, parseHumanSizeToBytes } from "./model-storage";
import { checkModelVersions } from "./model-version-checker";
import type { InstalledModelRecord } from "./types";
import {
  AIO_LOCAL_MODELS_BY_STAGE,
  ENHANCE_IMAGE_MODELS_REGISTRY,
  IMAGE_EDIT_MODELS_REGISTRY,
  getLocalAioModelById,
  getModelRuntimeSupport,
  getTranslationModelById,
  isDownloadOnlyModel,
  listRegistryLanguages,
  modelSupportsLanguage,
  LOCAL_AIO_MODELS_REGISTRY,
  TRANSLATION_MODELS_REGISTRY,
} from "./translation-models-registry";
import {
  BENCHMARK_MODEL_RATINGS,
  TESTED_MODEL_KEYS,
  UNTESTED_MODEL_KEYS,
} from "./untested-models";

const TRANSFORMERS_MODEL_IDS = ["opus-mt-ja-en", "opus-mt-zh-en", "nllb-200-3.3b"] as const;
const NLLB_MANAGED_MODEL_IDS = [
  "nllb-200-600m-int8",
  "nllb-200-1.3b",
  "nllb-200-1.3b-int8-ct2",
] as const;
const NLLB_MANAGED_RUNTIME_FAMILIES = [
  { id: "nllb-200-600m-int8", runtimeFamily: "ctranslate2" },
  { id: "nllb-200-1.3b", runtimeFamily: "transformers" },
  { id: "nllb-200-1.3b-int8-ct2", runtimeFamily: "ctranslate2" },
] as const;
const VERSION_BUMPED_MODEL_IDS = [...TRANSFORMERS_MODEL_IDS, ...NLLB_MANAGED_MODEL_IDS];
const PREVIOUS_REGISTRY_VERSION = "1.1.0";

describe("translation models registry", () => {
  test("declares finite language sets for all bundled translators", () => {
    for (const model of TRANSLATION_MODELS_REGISTRY) {
      expect(model.sourceLanguages).not.toContain("*");
      expect(model.targetLanguages).not.toContain("*");
    }
  });

  test.each([
    ["m2m100_1_2b_ct2", "id", "PT_BR", true],
    ["m2m100_1_2b_ct2", "ast", "ceb", true],
    ["m2m100_1_2b_ct2", "yue", "en", false],
    ["nllb-200-600m-int8", "en", "yue", false],
    ["nllb-200-1.3b", "pt-br", "en", true],
    ["nllb-200-3.3b", "id", "zh-tw", true],
    ["nllb-200-1.3b-int8-ct2", "ast", "en", false],
    ["opus-mt-ja-en", "ja", "en", true],
    ["opus-mt-ja-en", "en", "ja", false],
    ["hy_mt3_7b", "yue", "en", true],
    ["index_translate_9b", "ko", "en", true],
    ["index_translate_9b", "auto", "PT_BR", true],
    ["index_translate_9b", "zh-Hant", "ja", true],
    ["index_translate_9b", "ko", "auto", false],
    ["index_translate_9b", "ast", "en", false],
    ["hunyuan_7b_mt_v1_0", "pt-br", "yue", true],
    ["gemma4_e4b_mt", "yue", "fi", true],
    ["qwen3_8b_mt", "ast", "en", false],
    ["eurollm_9b_2512", "no", "ro", true],
    ["sakura_1_5b_qwen2_5_v1_0", "ja", "zh-Hant", false],
  ] as const)("%s checks %s to %s", (id, source, target, expected) => {
    const model = getTranslationModelById(id);
    if (!model) throw new Error(id);
    expect(modelSupportsLanguage(model, source, target)).toBe(expected);
  });

  test("recognizes the complete Qwen Turbo bundle as a local edit model", () => {
    const model = IMAGE_EDIT_MODELS_REGISTRY.find((item) => item.name.includes("Qwen-Image 2.1 Turbo"));
    if (!model) throw new Error("Missing Qwen Turbo");
    const key = LOCAL_IMAGE_EDIT_PREFIX + model.id;
    expect(isLocalImageEditModelKey(key)).toBe(true);
    expect(getLocalImageEditSpec(key)).toMatchObject({
      defaultSteps: 8,
      defaultGuidanceScale: 1,
      name: model.name,
      hfRepo: model.downloadUrl.replace("https://huggingface.co/", ""),
    });
    expect(model.requirements.gpu).toBe(false);
    expect(parseHumanSizeToBytes(model.fileSize)).toBeGreaterThanOrEqual(11_182_803_600);
  });

  test("keeps public registries available after data split", () => {
    expect(TRANSLATION_MODELS_REGISTRY.length).toBeGreaterThan(5);
    expect(LOCAL_AIO_MODELS_REGISTRY.length).toBeGreaterThan(TRANSLATION_MODELS_REGISTRY.length);
    expect(ENHANCE_IMAGE_MODELS_REGISTRY.length).toBe(AIO_LOCAL_MODELS_BY_STAGE.enhanceImage.length);
    expect(IMAGE_EDIT_MODELS_REGISTRY.length).toBe(18);
    expect(AIO_LOCAL_MODELS_BY_STAGE.imageEdit.length).toBe(18);
  });

  test("aligns nllb-200-3.3b with the backend 16GB floor", () => {
    const model = TRANSLATION_MODELS_REGISTRY.find((entry) => entry.id === "nllb-200-3.3b");
    expect(model).toBeDefined();
    expect(model?.requirements.gpu).toBe(true);
    expect(model?.requirements.vramMin).toBe("16GB");
  });

  test("keeps id lookups stable", () => {
    const firstModel = TRANSLATION_MODELS_REGISTRY[0];
    expect(firstModel).toBeDefined();
    expect(getTranslationModelById(firstModel!.id)).toEqual(firstModel);

    const aioModel = LOCAL_AIO_MODELS_REGISTRY.find((model) => model.stage === "cleanImage");
    expect(aioModel).toBeDefined();
    expect(getLocalAioModelById(aioModel!.id)).toEqual(aioModel);
  });

  test("lists concrete registry languages without wildcards", () => {
    const languages = listRegistryLanguages();
    expect(languages).toEqual([...languages].sort((a, b) => a.localeCompare(b)));
    expect(languages).not.toContain("*");
    expect(languages).not.toContain("multi");
    expect(languages).not.toContain("auto");
  });

  test("routes the three transformers entries through the backend installer", () => {
    for (const modelId of TRANSFORMERS_MODEL_IDS) {
      const model = getTranslationModelById(modelId);
      expect(model).not.toBeNull();
      expect(model?.installStrategy).toBe("backend_managed");
      expect(model?.runtimeFamily).toBe("transformers");
      expect(model?.backendInstallEndpoint).toBe("/models/install");
      expect(model?.version).toBe("1.2.0");
    }
  });

  test("routes the three NLLB variants through the backend installer", () => {
    for (const { id, runtimeFamily } of NLLB_MANAGED_RUNTIME_FAMILIES) {
      const model = getTranslationModelById(id);
      expect(model).not.toBeNull();
      expect(model?.installStrategy).toBe("backend_managed");
      expect(model?.runtimeFamily).toBe(runtimeFamily);
      expect(model?.backendInstallEndpoint).toBe("/models/install");
      expect(model?.version).toBe("1.2.0");
    }
  });

  test("bumps the version only for the three transformers entries and the three NLLB variants", () => {
    const bumped = TRANSLATION_MODELS_REGISTRY.filter((model) => model.version === "1.2.0")
      .map((model) => model.id)
      .sort();
    expect(bumped).toEqual([...VERSION_BUMPED_MODEL_IDS].sort());
  });

  test("marks only the transformers entries and the NLLB variants as update_available", () => {
    const installedModels: InstalledModelRecord[] = TRANSLATION_MODELS_REGISTRY.map((model) => ({
      modelId: model.id,
      version: PREVIOUS_REGISTRY_VERSION,
      installedAt: "2026-01-01T00:00:00.000Z",
      checksumSHA256: model.checksumSHA256,
      status: "installed",
      modelDir: `/models/${model.id}`,
      manifestPath: `/models/${model.id}/manifest.json`,
      sizeBytes: 1,
    }));

    const updateIds = checkModelVersions(installedModels, TRANSLATION_MODELS_REGISTRY)
      .filter((result) => result.updateAvailable)
      .map((result) => result.modelId)
      .sort();

    expect(updateIds).toEqual([...VERSION_BUMPED_MODEL_IDS].sort());
  });

  test("no longer flags any translation model as download_only", () => {
    const flagged = TRANSLATION_MODELS_REGISTRY.filter(
      (model) => getModelRuntimeSupport(model) === "download_only",
    ).map((model) => model.id);

    expect(flagged).toEqual([]);

    for (const modelId of [...TRANSFORMERS_MODEL_IDS, ...NLLB_MANAGED_MODEL_IDS]) {
      const model = getTranslationModelById(modelId);
      expect(model).not.toBeNull();
      expect(model && isDownloadOnlyModel(model)).toBe(false);
      expect(model?.runtimeSupport).toBeUndefined();
    }
  });

  test("carries no download-only runtimeSupport into the install states", () => {
    const states = buildModelInstallStates(TRANSLATION_MODELS_REGISTRY, []);

    for (const model of TRANSLATION_MODELS_REGISTRY) {
      expect(states[model.id]?.model.runtimeSupport).toBeUndefined();
    }
  });

  test("keeps requirements.diskSpace aligned with fileSize across all models", () => {
    for (const model of LOCAL_AIO_MODELS_REGISTRY) {
      const fileBytes = parseHumanSizeToBytes(model.fileSize);
      const diskBytes = parseHumanSizeToBytes(model.requirements.diskSpace);
      expect(fileBytes, `${model.id} fileSize`).toBeGreaterThan(0);
      expect(diskBytes, `${model.id} diskSpace`).toBeGreaterThan(0);
      const ratio = diskBytes / fileBytes;
      expect(ratio, `${model.id} diskSpace/fileSize ratio`).toBeGreaterThanOrEqual(0.95);
      expect(ratio, `${model.id} diskSpace/fileSize ratio`).toBeLessThanOrEqual(1.05);
    }
  });

  test("records measured quality evidence for index_translate_9b", () => {
    expect(TESTED_MODEL_KEYS.has("index_translate_9b")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("index_translate_9b")).toBe(false);
    expect(BENCHMARK_MODEL_RATINGS.index_translate_9b).toMatchObject({
      state: "measured",
      stage: "translation",
      rating: "bad",
      score: 0.6418,
      coveredPages: 32,
      profile: "group_primary",
      reviewStatus: "pending_human_review",
    });
  });
});
