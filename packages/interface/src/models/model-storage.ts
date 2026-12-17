import type {
  DesktopDownloadModelPayload,
  DiskSpaceInfo,
  InstalledModelRecord,
  ModelInstallState,
  ModelStorageChangeResult,
  ModelStorageConfig,
  RemoteModelUpdateCheckResult,
  TranslationModel,
} from "./types";
import type { ModelActivityTruth } from "@shared/desktop-api";
import { checkModelVersions } from "./model-version-checker";

import { desktopBridge } from "@/lib/desktop-bridge";
const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
};

const EASYOCR_MODEL_ID = "easyocr";
const EASYOCR_LARGE_LANGUAGE_CODES = new Set(["zh", "zh-cn", "zh-tw", "ar", "th"]);
const EASYOCR_LARGE_LANGUAGE_BYTES = 290 * 1024 * 1024;
const normalizeLanguageCode = (value: string): string => value.trim().toLowerCase();

export const parseHumanSizeToBytes = (rawValue: string): number => {
  const normalized = rawValue
    .replace(/~/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
  const match = normalized.match(/([\d.]+)(b|kb|mb|gb|tb)/i);
  if (!match) {
    return 0;
  }

  const value = Number.parseFloat(match[1] ?? "0");
  const unit = (match[2] ?? "b").toLowerCase();
  if (!Number.isFinite(value)) {
    return 0;
  }

  const multiplier = SIZE_UNITS[unit] ?? 1;
  return Math.max(0, Math.round(value * multiplier));
};

export const formatBytes = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let currentValue = value;
  let unitIndex = 0;
  while (currentValue >= 1024 && unitIndex < units.length - 1) {
    currentValue /= 1024;
    unitIndex += 1;
  }

  const decimals = currentValue >= 10 ? 0 : 1;
  return `${currentValue.toFixed(decimals)} ${units[unitIndex]}`;
};

export const estimateModelDownloadBytes = (model: TranslationModel): number =>
  parseHumanSizeToBytes(model.fileSize);

export const estimateModelRequiredDiskBytes = (
  model: TranslationModel,
  sourceLanguage?: string,
): number => {
  const fileBytes = parseHumanSizeToBytes(model.fileSize);
  const diskBytes = parseHumanSizeToBytes(model.requirements.diskSpace);
  const baseBytes = Math.max(fileBytes, diskBytes);
  if (model.id === EASYOCR_MODEL_ID && sourceLanguage) {
    const normalized = normalizeLanguageCode(sourceLanguage);
    if (EASYOCR_LARGE_LANGUAGE_CODES.has(normalized)) {
      return Math.max(baseBytes, EASYOCR_LARGE_LANGUAGE_BYTES);
    }
  }
  return baseBytes;
};

const DISK_SLACK_RATIO = 0.1;
const DISK_SLACK_FLOOR_BYTES = 64 * 1024 * 1024;

export const computeRequiredBytesWithSlack = (requiredBytes: number): number =>
  requiredBytes <= 0
    ? 0
    : requiredBytes + Math.max(DISK_SLACK_FLOOR_BYTES, Math.floor(requiredBytes * DISK_SLACK_RATIO));

interface ToDesktopDownloadPayloadOptions {
  sourceLanguage?: string;
}

export const toDesktopDownloadPayload = (
  model: TranslationModel,
  options?: ToDesktopDownloadPayloadOptions,
): DesktopDownloadModelPayload => ({
  id: model.id,
  name: model.name,
  version: model.version,
  downloadUrl: model.downloadUrl,
  checksumSHA256: model.checksumSHA256,
  expectedDownloadBytes: estimateModelDownloadBytes(model),
  requiredDiskBytes: estimateModelRequiredDiskBytes(model, options?.sourceLanguage),
  sourceLanguage: options?.sourceLanguage?.trim().toLowerCase() || undefined,
  installStrategy: model.installStrategy,
  runtimeFamily: model.runtimeFamily,
  backendInstallEndpoint: model.backendInstallEndpoint,
});

const listInstalledFromDesktopBridge = async (): Promise<InstalledModelRecord[]> => {
  const desktopModelsApi = desktopBridge.desktop?.models;
  if (!desktopModelsApi) {
    return [];
  }

  return desktopModelsApi.listInstalled();
};

export const listInstalledModels = async (): Promise<InstalledModelRecord[]> => {
  try {
    return await listInstalledFromDesktopBridge();
  } catch {
    return [];
  }
};

export const listActiveDownloadModelIds = async (): Promise<ModelActivityTruth> => {
  const desktopModelsApi = desktopBridge.desktop?.models;
  if (!desktopModelsApi) {
    return { known: false };
  }

  try {
    return await desktopModelsApi.listActive();
  } catch {
    return { known: false };
  }
};

export const getDiskSpace = async (): Promise<DiskSpaceInfo | null> => {
  const desktopModelsApi = desktopBridge.desktop?.models;
  if (!desktopModelsApi) {
    return null;
  }

  try {
    return await desktopModelsApi.getDiskSpace();
  } catch {
    return null;
  }
};

export const getModelStorageConfig = async (): Promise<ModelStorageConfig | null> => {
  const getter = desktopBridge.desktop?.models?.getStorageConfig;
  if (!getter) {
    return null;
  }

  try {
    return await getter();
  } catch {
    return null;
  }
};

export const chooseModelStorageDir = async (): Promise<ModelStorageChangeResult> => {
  const chooser = desktopBridge.desktop?.models?.chooseStorageDir;
  if (!chooser) {
    throw new Error("Model storage folder selection is available only in the desktop app.");
  }

  return chooser();
};

export const resetModelStorageDir = async (): Promise<ModelStorageChangeResult> => {
  const resetter = desktopBridge.desktop?.models?.resetStorageDir;
  if (!resetter) {
    throw new Error("Model storage folder reset is available only in the desktop app.");
  }

  return resetter();
};

export const checkInstalledModelsAgainstSource = async (
  models: TranslationModel[],
): Promise<RemoteModelUpdateCheckResult[]> => {
  const desktopModelsApi = desktopBridge.desktop?.models;
  if (!desktopModelsApi) {
    return [];
  }

  const payloads = models.map((model) => toDesktopDownloadPayload(model));
  return desktopModelsApi.checkUpdates(payloads) as Promise<RemoteModelUpdateCheckResult[]>;
};

export const uninstallModelFromStorage = async (modelId: string): Promise<void> => {
  const desktopModelsApi = desktopBridge.desktop?.models;
  if (!desktopModelsApi) {
    throw new Error("Model management is available only in the desktop app.");
  }

  await desktopModelsApi.uninstall(modelId);
};

export const importOnnxModelFromStorage = async (model: TranslationModel): Promise<InstalledModelRecord> => {
  const desktopModelsApi = desktopBridge.desktop?.models;
  if (!desktopModelsApi) {
    throw new Error("ONNX import is available only in the desktop app.");
  }

  return desktopModelsApi.importOnnx({
    id: model.id,
    name: model.name,
    version: model.version,
  }) as Promise<InstalledModelRecord>;
};

export const buildModelInstallStates = (
  models: TranslationModel[],
  installedModels: InstalledModelRecord[],
  sourceLanguage?: string,
): Record<string, ModelInstallState> => {
  const installedById = new Map(installedModels.map((item) => [item.modelId, item]));
  const versionCheck = checkModelVersions(installedModels, models);
  const versionByModel = new Map(versionCheck.map((item) => [item.modelId, item]));

  const state: Record<string, ModelInstallState> = {};
  const normalizedSourceLanguage = normalizeLanguageCode(sourceLanguage ?? "");
  const easyocrLanguage = normalizedSourceLanguage === "pt-br" ? "pt" : normalizedSourceLanguage;

  models.forEach((model) => {
    const installed = installedById.get(model.id);
    const versionMeta = versionByModel.get(model.id);
    const easyocrLanguageInstalled =
      model.id !== EASYOCR_MODEL_ID ||
      !easyocrLanguage ||
      (installed?.installedLanguages ?? []).some(
        (language) => normalizeLanguageCode(language) === easyocrLanguage ||
          normalizeLanguageCode(language) === normalizedSourceLanguage,
      );
    const incomplete =
      installed?.status === "incomplete" ||
      Boolean(installed?.status === "installed" && model.id === EASYOCR_MODEL_ID && !easyocrLanguageInstalled);

    let status: ModelInstallState["status"] = "not_installed";

    if (installed?.status === "installed" && easyocrLanguageInstalled && versionMeta?.updateAvailable) {
      status = "update_available";
    } else if (installed?.status === "installed" && easyocrLanguageInstalled) {
      status = "installed";
    } else if (incomplete) {
      status = "incomplete";
    }

    state[model.id] = {
      model,
      status,
      errorCode: null,
      installedVersion: installed?.version ?? null,
      availableVersion: model.version,
      installedAt: installed?.installedAt ?? null,
      checksumSHA256: installed?.checksumSHA256 ?? null,
      updateAvailable: Boolean(versionMeta?.updateAvailable),
      error: null,
      progress: null,
      incomplete,
      failureReason: installed?.failureReason ?? null,
      presentFiles: installed?.presentFiles ?? null,
      expectedFiles: installed?.expectedFiles ?? null,
    };
  });

  return state;
};

export const summarizeInstalledModels = (state: Record<string, ModelInstallState>): {
  installedCount: number;
  totalCount: number;
  updateCount: number;
} => {
  const values = Object.values(state);
  const installedCount = values.filter((entry) => entry.status === "installed" || entry.status === "update_available").length;
  const updateCount = values.filter((entry) => entry.status === "update_available").length;

  return {
    installedCount,
    totalCount: values.length,
    updateCount,
  };
};

export const computeInstalledSizeBytes = (
  installedModels: InstalledModelRecord[],
): number => installedModels.reduce((acc, item) => acc + Math.max(0, item.sizeBytes || 0), 0);
