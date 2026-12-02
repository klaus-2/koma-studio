import type { RuntimeConfig } from "./runtime-config";

export const updaterEventNames = [
  "status",
  "checking",
  "available",
  "not-available",
  "progress",
  "downloaded",
  "error",
] as const;

export type UpdaterEventName = (typeof updaterEventNames)[number];

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "error";

export interface UpdaterProgressPayload {
  percent: number;
  transferred: number;
  total: number;
  speed: number;
}

export interface UpdaterStatusPayload {
  status: UpdaterStatus;
  currentVersion: string | null;
  newVersion: string | null;
  mandatory: boolean;
  blocking: boolean;
  blockingReason: "mandatory-update" | null;
  releaseNotes: string | null;
  channel: "stable" | "beta";
  provider: "github" | "generic";
  autoInstallOnQuit: boolean;
  allowPrerelease: boolean;
  progress: UpdaterProgressPayload | null;
  checkedAt: number | null;
  downloadedAt: number | null;
  error: string | null;
}

export type UpdaterProvider = UpdaterStatusPayload["provider"];
export type UpdaterChannel = UpdaterStatusPayload["channel"];
export type UpdaterProgress = UpdaterProgressPayload;
export type UpdaterState = UpdaterStatusPayload;

export interface UpdaterEventPayload {
  event: UpdaterEventName;
  state: UpdaterStatusPayload;
}

export type UpdaterListener = (payload: UpdaterEventPayload) => void;

const updaterStatuses = [
  "idle",
  "checking",
  "available",
  "not-available",
  "downloading",
  "downloaded",
  "error",
] as const;

const isUpdaterEventName = (value: unknown): value is UpdaterEventName =>
  typeof value === "string" && (updaterEventNames as readonly string[]).includes(value);

const isUpdaterStatusValue = (value: unknown): value is UpdaterStatus =>
  typeof value === "string" && (updaterStatuses as readonly string[]).includes(value);

const isUpdaterProgressPayload = (value: unknown): value is UpdaterProgressPayload => {
  if (!value || typeof value !== "object") {
    return false;
  }
  const progress = value as Record<string, unknown>;
  return (
    typeof progress.percent === "number" &&
    Number.isFinite(progress.percent) &&
    typeof progress.transferred === "number" &&
    Number.isFinite(progress.transferred) &&
    typeof progress.total === "number" &&
    Number.isFinite(progress.total) &&
    typeof progress.speed === "number" &&
    Number.isFinite(progress.speed)
  );
};

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isNumberOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isFinite(value));

export const parseUpdaterEventPayload = (value: unknown): UpdaterEventPayload | null => {
  if (!value || typeof value !== "object") {
    return null;
  }

  const payload = value as Record<string, unknown>;
  if (!isUpdaterEventName(payload.event)) {
    return null;
  }

  const state = parseUpdaterStatusPayload(payload.state);
  if (!state) {
    return null;
  }

  return { event: payload.event, state };
};

export const parseUpdaterStatusPayload = (value: unknown): UpdaterStatusPayload | null => {
  if (!value || typeof value !== "object") {
    return null;
  }

  const state = value as Record<string, unknown>;
  if (
    !isUpdaterStatusValue(state.status) ||
    !isStringOrNull(state.currentVersion) ||
    !isStringOrNull(state.newVersion) ||
    typeof state.mandatory !== "boolean" ||
    typeof state.blocking !== "boolean" ||
    (state.blockingReason !== null && state.blockingReason !== "mandatory-update") ||
    !isStringOrNull(state.releaseNotes) ||
    (state.channel !== "stable" && state.channel !== "beta") ||
    (state.provider !== "github" && state.provider !== "generic") ||
    typeof state.autoInstallOnQuit !== "boolean" ||
    typeof state.allowPrerelease !== "boolean" ||
    (state.progress !== null && !isUpdaterProgressPayload(state.progress)) ||
    !isNumberOrNull(state.checkedAt) ||
    !isNumberOrNull(state.downloadedAt) ||
    !isStringOrNull(state.error)
  ) {
    return null;
  }

  return {
    status: state.status,
    currentVersion: state.currentVersion,
    newVersion: state.newVersion,
    mandatory: state.mandatory,
    blocking: state.blocking,
    blockingReason: state.blockingReason,
    releaseNotes: state.releaseNotes,
    channel: state.channel,
    provider: state.provider,
    autoInstallOnQuit: state.autoInstallOnQuit,
    allowPrerelease: state.allowPrerelease,
    progress: state.progress,
    checkedAt: state.checkedAt,
    downloadedAt: state.downloadedAt,
    error: state.error,
  };
};

export const modelDownloadErrorCodes = [
  "network",
  "disk_full",
  "checksum_mismatch",
  "rate_limited",
  "cancelled",
  "unknown",
] as const;

export type ModelDownloadErrorCode = (typeof modelDownloadErrorCodes)[number];

const MODEL_DOWNLOAD_ERROR_CODES: ReadonlySet<string> = new Set(modelDownloadErrorCodes);

export const isModelDownloadErrorCode = (
  value: unknown,
): value is ModelDownloadErrorCode =>
  typeof value === "string" && MODEL_DOWNLOAD_ERROR_CODES.has(value);

export type ModelManagerEvent =
  | {
      type: "queued";
      modelId: string;
      queueLength?: number;
    }
  | {
      type: "started";
      modelId: string;
      attempt: number;
    }
  | {
      type: "progress";
      modelId: string;
      bytesDownloaded: number;
      totalBytes: number | null;
      speedBytesPerSecond: number;
      percent: number | null;
      attempt: number;
      currentFile?: string | null;
      filesCompleted?: number | null;
      filesTotal?: number | null;
      etaSeconds?: number | null;
      phase?: string | null;
    }
  | {
      type: "verifying";
      modelId: string;
    }
  | {
      type: "completed";
      modelId: string;
      version: string;
      installedAt: string;
    }
  | {
      type: "failed";
      modelId: string;
      message: string;
      attempt: number;
      willRetry: boolean;
      code?: ModelDownloadErrorCode;
    }
  | {
      type: "cancelled";
      modelId: string;
    };

export type ModelManagerListener = (event: ModelManagerEvent) => void;

export type MiniBackendRuntimeStatus =
  | "idle"
  | "resolving"
  | "checking"
  | "downloading"
  | "verifying"
  | "extracting"
  | "starting"
  | "ready"
  | "fallback"
  | "crashed"
  | "stopped"
  | "error";

export interface MiniBackendRuntimeProgressPayload {
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSecond: number;
}

export interface MiniBackendEngineUpdatePayload {
  profile: string;
  installedEngineAbi: string;
  installedEngineVersion: string;
  availableEngineAbi: string;
  availableEngineVersion: string;
  downloadSizeBytes: number;
  abiBreaking: boolean;
}

export interface MiniBackendRuntimeStatePayload {
  status: MiniBackendRuntimeStatus;
  statusMessage: string | null;
  requestedProfile: string;
  activeProfile: string;
  source: "bundled-core" | "downloaded-runtime" | "no-runtime-installed";
  runtimeArtifactsUrl: string | null;
  runtimeManifestUrl: string | null;
  runtimeArchiveUrl: string | null;
  installDir: string | null;
  downloadCacheDir: string | null;
  version: string | null;
  lastError: string | null;
  attempt: number;
  maxAttempts: number;
  exitCode: number | null;
  lastStderr: string | null;
  crashLogPath: string | null;
  progress: MiniBackendRuntimeProgressPayload | null;
  updatedAt: number | null;
  gpuName: string | null;
  vramGb: number | null;
  engineUpdate?: MiniBackendEngineUpdatePayload | null;
}

export type MiniBackendRuntimeListener = (
  state: MiniBackendRuntimeStatePayload,
) => void;

export interface MiniBackendRuntimeArtifactOptionPayload {
  profile: string;
  version: string;
  size: number;
  installed: boolean;
  recommended: boolean;
}

export interface DesktopShortcutEventPayload {
  actionId: string;
}

export interface DesktopEventPayloadMap {
  "updater:event": UpdaterEventPayload;
  "model-manager:event": ModelManagerEvent;
  "mini-backend-runtime:event": MiniBackendRuntimeStatePayload;
  "desktop:runtime-config:updated": RuntimeConfig;
  "desktop:shortcut-action": DesktopShortcutEventPayload;
  "koma-desktop-shortcut": DesktopShortcutEventPayload;
}

export type DesktopEventName = keyof DesktopEventPayloadMap;
