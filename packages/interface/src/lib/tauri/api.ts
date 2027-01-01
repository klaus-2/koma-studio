import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  Event,
  Options as ListenOptions,
  UnlistenFn,
} from "@tauri-apps/api/event";
import {
  desktopCommandChannels,
} from "@shared/desktop-api";
import { invalidateLocalApiSessionSecret } from "./local-api-session-secret";
import type {
  AuthLoginPayload,
  AuthRegisterPayload,
  AuthConfigPayload,
  AuthTravelTokenRequest,
  AuthTravelTokenPayload,
  DeepLinkExtractPayload,
  DeepLinkUrlPayload,
  DesktopBackupListResult,
  DesktopBackupRestorePayload,
  DesktopBundleAppendPayload,
  DesktopBundleBeginPayload,
  DesktopBundleFinalizePayload,
  DesktopBatchStatePayload,
  DesktopWindowDirtyPayload,
  DesktopApiEnvelope,
  DesktopFontEntry,
  DesktopForwardedFilesPayload,
  DesktopOpenLogsFolderResult,
  DesktopReadForwardedPayload,
  DesktopFontsListResult,
  DesktopImageAllowOutcome,
  DesktopImageFolderPage,
  DesktopImageFolderPayload,
  DesktopImageThumbnailPayload,
  DesktopModelDownloadPayload,
  DesktopModelImportOnnxPayload,
  DesktopSessionLogPayload,
  DesktopAuthSessionSnapshot,
  DesktopWatchFileEvent,
  DesktopWatchStartPayload,
  DiscordWebhookPayload,
  FontImportPayload,
  FontInstallPayload,
  FontUninstallPayload,
  IDesktopBridge,
  IUpdaterBridge,
  JsonRecord,
  LlmProfilePayload,
  RuntimeConfig,
} from "@shared/desktop-api";
import type {
  DesktopEventName,
  DesktopEventPayloadMap,
  MiniBackendRuntimeListener,
  ModelManagerListener,
} from "@shared/desktop-events";

import { tauriUpdaterBridge } from "./updater-bridge";

import {
  invokeCommand,
  type TauriCommandArgs,
  type TauriCommandName,
} from "./invoke";
import {
  exportStagedWorkspace,
  importStagedWorkspace,
  loadStagedAutosave,
  saveStagedAutosave,
  toArrayBuffer,
} from "./workspace-staged";

export { invokeCommand, type TauriCommandArgs, type TauriCommandName };

export const listenToDesktopEvent = <TName extends DesktopEventName>(
  eventName: TName,
  handler: (
    payload: DesktopEventPayloadMap[TName],
    event: Event<DesktopEventPayloadMap[TName]>,
  ) => void,
  options?: ListenOptions,
): Promise<UnlistenFn> => {
  const listener = (event: Event<DesktopEventPayloadMap[TName]>): void => {
    handler(event.payload, event);
  };

  return options === undefined
    ? listen<DesktopEventPayloadMap[TName]>(eventName, listener)
    : listen<DesktopEventPayloadMap[TName]>(eventName, listener, options);
};

const envString = (key: string): string | undefined => {
  const value = import.meta.env[key] as string | undefined;
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const DEFAULT_AUTH_API_URL = "http://127.0.0.1:3001";
const DEFAULT_LOCAL_API_URL = "http://127.0.0.1:8001";

const preferBuildEnvForDefault = (
  runtimeValue: string,
  defaultValue: string,
  buildValue: string | undefined,
): string => (buildValue && runtimeValue === defaultValue ? buildValue : runtimeValue);

const buildDefaultRuntimeConfig = (): RuntimeConfig => ({
  authApiUrl: envString("VITE_AUTH_API_URL") ?? DEFAULT_AUTH_API_URL,
  localApiUrl: envString("VITE_LOCAL_API_URL") ?? DEFAULT_LOCAL_API_URL,
  runtimeArtifactsUrl:
    envString("VITE_MINI_BACKEND_ARTIFACTS_URL") ??
    envString("VITE_UPDATE_SERVER_URL"),
  appPackaged: import.meta.env.PROD,
});

const mergeRuntimeConfigWithBuildEnv = (runtimeConfig: RuntimeConfig): RuntimeConfig => ({
  ...runtimeConfig,
  authApiUrl: preferBuildEnvForDefault(
    runtimeConfig.authApiUrl,
    DEFAULT_AUTH_API_URL,
    envString("VITE_AUTH_API_URL"),
  ),
  localApiUrl: preferBuildEnvForDefault(
    runtimeConfig.localApiUrl,
    DEFAULT_LOCAL_API_URL,
    envString("VITE_LOCAL_API_URL"),
  ),
  runtimeArtifactsUrl:
    runtimeConfig.runtimeArtifactsUrl ??
    envString("VITE_MINI_BACKEND_ARTIFACTS_URL") ??
    envString("VITE_UPDATE_SERVER_URL"),
});

let runtimeConfigCache = buildDefaultRuntimeConfig();

export const isTauriRuntime = (): boolean => {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return true;
  }

  try {
    return isTauri();
  } catch {
    return false;
  }
};

export const hydrateTauriRuntimeConfig = async (): Promise<RuntimeConfig> => {
  if (!isTauriRuntime()) {
    return runtimeConfigCache;
  }

  runtimeConfigCache = mergeRuntimeConfigWithBuildEnv(await invokeCommand<RuntimeConfig>(
    desktopCommandChannels.runtime.getRuntimeConfig,
  ));
  return runtimeConfigCache;
};

export const getCachedTauriRuntimeConfig = (): RuntimeConfig => runtimeConfigCache;

let runtimeConfigUpdatedBound = false;

export const installTauriRuntimeConfigSubscription = (): void => {
  if (!isTauriRuntime() || runtimeConfigUpdatedBound) {
    return;
  }
  runtimeConfigUpdatedBound = true;
  void listenToDesktopEvent("desktop:runtime-config:updated", (payload) => {
    runtimeConfigCache = mergeRuntimeConfigWithBuildEnv(payload);
    invalidateLocalApiSessionSecret();
  }).catch((error: unknown) => {
    runtimeConfigUpdatedBound = false;
    console.warn("[tauri-runtime-config] failed to bind update events:", error);
  });
};

interface MultiplexedEventChannel<TPayload> {
  subscribe: (listener: (payload: TPayload) => void) => () => void;
  unsubscribe: (listener: (payload: TPayload) => void) => void;
  subscribeWithStatus: (listener: (payload: TPayload) => void) => Promise<boolean>;
}

const createMultiplexedEventChannel = <TPayload>(
  bind: (dispatch: (payload: TPayload) => void) => Promise<UnlistenFn>,
): MultiplexedEventChannel<TPayload> => {
  const listeners = new Set<(payload: TPayload) => void>();
  let unlistenPromise: Promise<UnlistenFn> | null = null;
  let generation = 0;

  const dispatch = (payload: TPayload): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(payload);
      } catch (error: unknown) {
        console.error("[desktopBridge] Event listener threw", error);
      }
    }
  };

  const ensureBound = (): Promise<UnlistenFn> => {
    if (unlistenPromise) {
      return unlistenPromise;
    }
    generation += 1;
    const currentGeneration = generation;
    const pending = bind(dispatch)
      .then((unlisten) => {
        if (currentGeneration !== generation || listeners.size === 0) {
          unlisten();
          return () => undefined;
        }
        return unlisten;
      })
      .catch((error: unknown) => {
        console.error("[desktopBridge] Failed to register event listener", error);
        if (currentGeneration === generation) {
          unlistenPromise = null;
        }
        throw error;
      });
    unlistenPromise = pending;
    return pending;
  };

  const unsubscribe = (listener: (payload: TPayload) => void): void => {
    if (!listeners.delete(listener)) {
      return;
    }
    if (listeners.size === 0 && unlistenPromise) {
      const pending = unlistenPromise;
      unlistenPromise = null;
      generation += 1;
      void pending
        .then((unlisten) => unlisten())
        .catch((error: unknown) => {
          console.error("[desktopBridge] Failed to unregister event listener", error);
        });
    }
  };

  const subscribe = (listener: (payload: TPayload) => void): (() => void) => {
    listeners.add(listener);
    void ensureBound().catch(() => undefined);
    return () => {
      unsubscribe(listener);
    };
  };

  const subscribeWithStatus = (
    listener: (payload: TPayload) => void,
  ): Promise<boolean> => {
    listeners.add(listener);
    return ensureBound().then(
      () => true,
      () => false,
    );
  };

  return { subscribe, unsubscribe, subscribeWithStatus };
};

const createNormalizedEventChannel = <TPayload>(
  eventName: string,
  normalize: (value: unknown) => TPayload | null,
): MultiplexedEventChannel<TPayload> =>
  createMultiplexedEventChannel<TPayload>((dispatch) =>
    listen<unknown>(eventName, (event) => {
      const payload = normalize(event.payload);
      if (payload) {
        dispatch(payload);
      }
    }),
  );

const FORWARDED_FILES_EVENT = "desktop:files:forwarded";
const WATCH_FILE_EVENT = "desktop:watch:file";
const BATCH_TRAY_ACTION_EVENT = "desktop:batch:tray-action";
const CLOSE_REQUESTED_EVENT = "desktop:window:close-requested";

const miniBackendRuntimeChannel =
  createMultiplexedEventChannel<Parameters<MiniBackendRuntimeListener>[0]>((dispatch) =>
    listenToDesktopEvent("mini-backend-runtime:event", dispatch),
  );
const modelManagerChannel = createMultiplexedEventChannel<Parameters<ModelManagerListener>[0]>(
  (dispatch) => listenToDesktopEvent("model-manager:event", dispatch),
);
const forwardedFilesChannel = createNormalizedEventChannel(
  FORWARDED_FILES_EVENT,
  (value) => normalizeForwardedFilesPayload(value),
);
const watchFileChannel = createNormalizedEventChannel(
  WATCH_FILE_EVENT,
  (value) => normalizeWatchFileEvent(value),
);
const batchTrayActionChannel = createNormalizedEventChannel(
  BATCH_TRAY_ACTION_EVENT,
  (value) => normalizeBatchTrayAction(value),
);
const closeRequestedChannel = createNormalizedEventChannel(
  CLOSE_REQUESTED_EVENT,
  (value) => normalizeCloseRequestedPayload(value),
);

const normalizeFontEntry = (entry: unknown): DesktopFontEntry | null => {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const record = entry as Record<string, unknown>;
  const family = typeof record.family === "string" ? record.family : "";
  const fileName = typeof record.fileName === "string" ? record.fileName : "";
  const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl : "";
  if (!family || !fileName || !dataUrl) {
    return null;
  }

  return {
    id: fileName,
    family,
    source: typeof record.source === "string" ? record.source : "custom",
    fileName,
    dataUrl,
  };
};

const normalizeFontsListResult = (value: unknown): DesktopFontsListResult => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const system = Array.isArray(record.system)
    ? record.system.filter((item): item is string => typeof item === "string")
    : [];
  const custom = Array.isArray(record.custom)
    ? record.custom
        .map((entry) => normalizeFontEntry(entry))
        .filter((entry): entry is DesktopFontEntry => entry !== null)
    : [];

  return { system, custom };
};

const normalizeForwardedFilesPayload = (
  value: unknown,
): DesktopForwardedFilesPayload | null => {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (!("paths" in value) || !Array.isArray(value.paths) || !value.paths.every((path): path is string => typeof path === "string")) {
    return null;
  }
  const { paths } = value;
  if (!("dropPosition" in value)) return { paths };
  const position: unknown = value.dropPosition;
  if (!Array.isArray(position) || position.length !== 2) return null;
  const horizontal: unknown = position[0];
  const vertical: unknown = position[1];
  if (typeof horizontal !== "number" || !Number.isFinite(horizontal) ||
      typeof vertical !== "number" || !Number.isFinite(vertical)) return null;
  return { paths, dropPosition: [horizontal, vertical] };
};

const normalizeBatchTrayAction = (
  value: unknown,
): { action: "pause" | "resume" } | null => {
  if (!value || typeof value !== "object") {
    return null;
  }
  const action = (value as { action?: unknown }).action;
  return action === "pause" || action === "resume" ? { action } : null;
};

const normalizeCloseRequestedPayload = (
  value: unknown,
): { hasUnsavedWork: boolean; batchRunning: boolean } | null => {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  return {
    hasUnsavedWork: record.hasUnsavedWork === true,
    batchRunning: record.batchRunning === true,
  };
};

const normalizeWatchFileEvent = (value: unknown): DesktopWatchFileEvent | null => {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as { filePath?: unknown; fileName?: unknown };
  if (typeof record.filePath !== "string" || typeof record.fileName !== "string") {
    return null;
  }
  return { filePath: record.filePath, fileName: record.fileName };
};

const normalizeBackupListResult = (value: unknown): DesktopBackupListResult => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const backups = Array.isArray(record.backups)
    ? record.backups
        .map((entry): DesktopBackupListResult["backups"][number] | null => {
          if (!entry || typeof entry !== "object") {
            return null;
          }
          const item = entry as Record<string, unknown>;
          if (
            typeof item.fileName !== "string" ||
            typeof item.path !== "string" ||
            typeof item.sizeBytes !== "number" ||
            typeof item.modifiedAt !== "string"
          ) {
            return null;
          }
          return {
            fileName: item.fileName,
            path: item.path,
            sizeBytes: item.sizeBytes,
            modifiedAt: item.modifiedAt,
          };
        })
        .filter((entry): entry is DesktopBackupListResult["backups"][number] => entry !== null)
    : [];
  return { backups };
};

const normalizeBundleBeginResult = (
  value: unknown,
): { cancelled: boolean; sessionId: string | null; filePath: string | null } => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    cancelled: record.cancelled === true,
    sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
    filePath: typeof record.filePath === "string" ? record.filePath : null,
  };
};

const normalizeBundleFinalizeResult = (
  value: unknown,
): { filePath: string | null } => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { filePath: typeof record.filePath === "string" ? record.filePath : null };
};

const normalizeWatchStartResult = (
  value: unknown,
): { watching: boolean; error?: string } => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const result: { watching: boolean; error?: string } = {
    watching: record.watching === true,
  };
  if (typeof record.error === "string") {
    result.error = record.error;
  }
  return result;
};

const normalizeBackupRestoreResult = (
  value: unknown,
): { ok: boolean; error?: string } => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const result: { ok: boolean; error?: string } = { ok: record.ok === true };
  if (typeof record.error === "string") {
    result.error = record.error;
  }
  return result;
};

const parseSaveBlobResult = (
  value: unknown,
): { cancelled: boolean; filePath: string | null } => {
  const record =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    cancelled: record.cancelled === true,
    filePath: typeof record.filePath === "string" ? record.filePath : null,
  };
};

const tauriDesktopBridge: IDesktopBridge = {
  getRuntimeConfig: getCachedTauriRuntimeConfig,
  getMiniBackendRuntimeState: () =>
    invokeCommand(desktopCommandChannels.runtime.getMiniBackendRuntimeState),
  listMiniBackendRuntimeArtifacts: () =>
    invokeCommand(desktopCommandChannels.runtime.listMiniBackendRuntimeArtifacts),
  installRecommendedMiniBackendRuntime: () =>
    invokeCommand(
      desktopCommandChannels.runtime.installRecommendedMiniBackendRuntime,
    ),
  installMiniBackendRuntimeProfile: (profile) =>
    invokeCommand(
      desktopCommandChannels.runtime.installMiniBackendRuntimeProfile,
      { profile },
    ),
  cancelMiniBackendRuntimeInstall: () =>
    invokeCommand<boolean>(
      desktopCommandChannels.runtime.cancelMiniBackendRuntimeInstall,
    ),
  resetLocalSettings: () =>
    invokeCommand(desktopCommandChannels.runtime.resetLocalSettings),
  restartApp: () => invokeCommand(desktopCommandChannels.runtime.restartApp),
  setMiniBackendThreadOverride: (payload) =>
    invokeCommand(
      desktopCommandChannels.runtime.setMiniBackendThreadOverride,
      { payload },
    ),
  onMiniBackendRuntimeState: (listener) =>
    miniBackendRuntimeChannel.subscribe(listener),
  offMiniBackendRuntimeState: (listener) => {
    miniBackendRuntimeChannel.unsubscribe(listener);
  },
  onForwardedFiles: (listener) => forwardedFilesChannel.subscribe(listener),
  batch: {
    setState: (payload: DesktopBatchStatePayload) =>
      invokeCommand<{ accepted: boolean }>(
        desktopCommandChannels.batch.setState,
        { payload },
      ),
  },
  windowState: {
    setDirty: (payload: DesktopWindowDirtyPayload) =>
      invokeCommand<void>(desktopCommandChannels.window.setDirty, { payload }),
    closeForce: () =>
      invokeCommand<void>(desktopCommandChannels.window.closeForce),
  },
  onBatchTrayAction: (listener: (payload: { action: "pause" | "resume" }) => void) =>
    batchTrayActionChannel.subscribe(listener),
  onCloseRequested: (
    listener: (payload: { hasUnsavedWork: boolean; batchRunning: boolean }) => void,
  ) => closeRequestedChannel.subscribe(listener),
  locale: {
    getPreferences: () => invokeCommand(desktopCommandChannels.locale.getPreferences),
  },
  checkLocalBackend: () => invokeCommand(desktopCommandChannels.localBackend.check),
  restartLocalBackend: async () => {
    try {
      return await invokeCommand(desktopCommandChannels.localBackend.restart);
    } finally {
      invalidateLocalApiSessionSecret();
    }
  },
  sessionLog: (payload: DesktopSessionLogPayload) =>
    invokeCommand<void>(desktopCommandChannels.logging.sessionLog, { payload }),
  openExternal: (url: string) =>
    invokeCommand<void>(desktopCommandChannels.links.openExternal, { url }),
  openCommunityLink: (url: string) =>
    invokeCommand<void>(desktopCommandChannels.links.openCommunityLink, { url }),
  models: {
    listInstalled: () => invokeCommand(desktopCommandChannels.models.listInstalled),
    getDiskSpace: () => invokeCommand(desktopCommandChannels.models.getDiskSpace),
    checkUpdates: (payloads) =>
      invokeCommand(desktopCommandChannels.models.checkUpdates, { payloads }),
    download: (payload: DesktopModelDownloadPayload) =>
      invokeCommand(desktopCommandChannels.models.download, { payload }),
    importOnnx: (payload: DesktopModelImportOnnxPayload) =>
      invokeCommand(desktopCommandChannels.models.importOnnx, { payload }),
    cancel: (modelId: string) =>
      invokeCommand(desktopCommandChannels.models.cancel, { modelId }),
    cancelAll: () => invokeCommand(desktopCommandChannels.models.cancelAll),
    uninstall: (modelId: string) =>
      invokeCommand(desktopCommandChannels.models.uninstall, { modelId }),
    listActive: async () => ({
      known: true,
      activeModelIds: await invokeCommand<string[]>(desktopCommandChannels.models.listActive),
    }),
    getStorageConfig: () => invokeCommand(desktopCommandChannels.models.getStorageConfig),
    chooseStorageDir: () => invokeCommand(desktopCommandChannels.models.chooseStorageDir),
    resetStorageDir: () => invokeCommand(desktopCommandChannels.models.resetStorageDir),
    on: (listener: ModelManagerListener) =>
      modelManagerChannel.subscribeWithStatus(listener),
    off: (listener: ModelManagerListener) => {
      modelManagerChannel.unsubscribe(listener);
    },
  },
  workspace: {
    loadAutosave: (userId?: string | null) => loadStagedAutosave(userId),
    saveAutosave: (payload) => saveStagedAutosave(payload),
    clearAutosave: (payload) =>
      invokeCommand(desktopCommandChannels.workspace.clearAutosave, {
        userId:
          typeof payload?.userId === "string" || payload?.userId === null
            ? payload.userId
            : null,
      }),
    exportCurrent: (payload) => exportStagedWorkspace(payload),
    importFile: () => importStagedWorkspace(),
    listBackups: async () =>
      normalizeBackupListResult(
        await invokeCommand<unknown>(desktopCommandChannels.workspace.listBackups),
      ),
    restoreBackup: async (payload: DesktopBackupRestorePayload) =>
      normalizeBackupRestoreResult(
        await invokeCommand<unknown>(
          desktopCommandChannels.workspace.restoreBackup,
          { payload: { fileName: payload.fileName } },
        ),
      ),
  },
  files: {
    saveBlob: async (payload: { defaultFileName: string; data: ArrayBuffer }) => {
      const result: unknown = await invokeCommand(
        desktopCommandChannels.files.saveBlob,
        payload.data,
        { headers: { "x-koma-file-name": encodeURIComponent(payload.defaultFileName) } },
      );
      return parseSaveBlobResult(result);
    },
    readForwarded: async (payload: DesktopReadForwardedPayload) => {
      const raw = await invokeCommand<ArrayBuffer | Uint8Array>(
        desktopCommandChannels.files.readForwarded,
        { path: payload.path },
      );
      return { data: toArrayBuffer(raw) };
    },
  },
  bundle: {
    begin: async (payload: DesktopBundleBeginPayload) => {
      const result: unknown = await invokeCommand(
        desktopCommandChannels.bundle.begin,
        {
          payload: {
            extension: payload.extension,
            ...(payload.defaultFileName !== undefined
              ? { defaultFileName: payload.defaultFileName }
              : {}),
          },
        },
      );
      return normalizeBundleBeginResult(result);
    },
    append: (payload: DesktopBundleAppendPayload) =>
      invokeCommand<void>(desktopCommandChannels.bundle.append, payload.data, {
        headers: {
          "x-koma-session-id": encodeURIComponent(payload.sessionId),
          "x-koma-entry-name": encodeURIComponent(payload.name),
        },
      }),
    finalize: async (payload: DesktopBundleFinalizePayload) => {
      const result: unknown = await invokeCommand(
        desktopCommandChannels.bundle.finalize,
        { payload: { sessionId: payload.sessionId } },
      );
      return normalizeBundleFinalizeResult(result);
    },
  },
  watch: {
    start: async (payload: DesktopWatchStartPayload) => {
      const result: unknown = await invokeCommand(
        desktopCommandChannels.watch.start,
        { payload: { folderPath: payload.folderPath } },
      );
      return normalizeWatchStartResult(result);
    },
    stop: () => invokeCommand<void>(desktopCommandChannels.watch.stop),
  },
  onWatchFile: (listener: (payload: DesktopWatchFileEvent) => void) =>
    watchFileChannel.subscribe(listener),
  api: {
    auth: {
      config: () =>
        invokeCommand<DesktopApiEnvelope<AuthConfigPayload>>(
          desktopCommandChannels.api.auth.config,
        ),
      session: () =>
        invokeCommand<DesktopApiEnvelope<DesktopAuthSessionSnapshot | null>>(
          desktopCommandChannels.api.auth.session,
        ),
      refreshSession: () =>
        invokeCommand<DesktopApiEnvelope<{ refreshed: boolean }>>(
          desktopCommandChannels.api.auth.refreshSession,
        ),
      login: (payload: AuthLoginPayload) =>
        invokeCommand<DesktopApiEnvelope<DesktopAuthSessionSnapshot>>(
          desktopCommandChannels.api.auth.login,
          { payload },
        ),
      register: (payload: AuthRegisterPayload) =>
        invokeCommand<DesktopApiEnvelope<DesktopAuthSessionSnapshot>>(
          desktopCommandChannels.api.auth.register,
          { payload },
        ),
      setTravelToken: (token: string) =>
        invokeCommand<DesktopApiEnvelope<JsonRecord>>(
          desktopCommandChannels.api.auth.setTravelToken,
          {
            payload: { token },
          },
        ),
      createTravelToken: (payload?: AuthTravelTokenRequest) =>
        invokeCommand<DesktopApiEnvelope<AuthTravelTokenPayload>>(
          desktopCommandChannels.api.auth.createTravelToken,
          { payload: payload ?? {} },
        ),
      verifyEmail: (accessToken: string) =>
        invokeCommand<DesktopApiEnvelope<JsonRecord>>(
          desktopCommandChannels.api.auth.verifyEmail,
          {
            payload: { accessToken },
          },
        ),
      confirmEmail: (token: string) =>
        invokeCommand<DesktopApiEnvelope<JsonRecord>>(
          desktopCommandChannels.api.auth.confirmEmail,
          {
            payload: { token },
          },
        ),
      forgotPassword: (email: string) =>
        invokeCommand<DesktopApiEnvelope<JsonRecord>>(
          desktopCommandChannels.api.auth.forgotPassword,
          {
            payload: { email },
          },
        ),
      resetPassword: (token: string, password: string) =>
        invokeCommand<DesktopApiEnvelope<JsonRecord>>(
          desktopCommandChannels.api.auth.resetPassword,
          {
            payload: { token, password },
          },
        ),
      signOut: () => invokeCommand<void>(desktopCommandChannels.api.auth.signOut),
    },
    fonts: {
      list: async () =>
        normalizeFontsListResult(
          await invokeCommand(desktopCommandChannels.api.fonts.list),
        ),
      import: (payload: FontImportPayload) =>
        invokeCommand(desktopCommandChannels.api.fonts.import, { payload }),
      install: (payload: FontInstallPayload) =>
        invokeCommand(desktopCommandChannels.api.fonts.install, { payload }),
      uninstall: (payload: FontUninstallPayload) =>
        invokeCommand(desktopCommandChannels.api.fonts.uninstall, { payload }),
    },
    llmProfiles: {
      list: (userId: string) =>
        invokeCommand(desktopCommandChannels.api.llmProfiles.list, {
          payload: { userId },
        }),
      save: (userId: string, profile: LlmProfilePayload) =>
        invokeCommand(desktopCommandChannels.api.llmProfiles.save, {
          payload: { userId, profile },
        }),
      remove: (userId: string, profileId: string) =>
        invokeCommand(desktopCommandChannels.api.llmProfiles.remove, {
          payload: { userId, profileId },
        }),
      resolveKey: (userId: string, profileId: string) =>
        invokeCommand(desktopCommandChannels.api.llmProfiles.resolve, {
          payload: { userId, profileId },
        }),
    },
    blogger: {
      loadConfig: () => invokeCommand(desktopCommandChannels.api.blogger.loadConfig),
      saveConfig: (config) =>
        invokeCommand(desktopCommandChannels.api.blogger.saveConfig, {
          payload: config,
        }),
      testConnection: (config) =>
        invokeCommand(desktopCommandChannels.api.blogger.testConnection, {
          payload: config ?? {},
        }),
      uploadImages: (payload) =>
        invokeCommand(desktopCommandChannels.api.blogger.uploadImages, { payload }),
      publishPost: (payload) =>
        invokeCommand(desktopCommandChannels.api.blogger.publishPost, { payload }),
    },
    imgur: {
      loadConfig: () => invokeCommand(desktopCommandChannels.api.imgur.loadConfig),
      saveConfig: (config) =>
        invokeCommand(desktopCommandChannels.api.imgur.saveConfig, {
          payload: config,
        }),
      uploadImages: (payload) =>
        invokeCommand(desktopCommandChannels.api.imgur.uploadImages, { payload }),
    },
    discordWebhook: {
      send: (payload: DiscordWebhookPayload) =>
        invokeCommand(desktopCommandChannels.api.discordWebhook.send, { payload }),
      loadSecretUrl: () =>
        invokeCommand<string | null>(desktopCommandChannels.api.discordWebhook.loadSecretUrl),
      saveSecretUrl: (url: string) =>
        invokeCommand(desktopCommandChannels.api.discordWebhook.saveSecretUrl, { url }),
      clearSecretUrl: () =>
        invokeCommand(desktopCommandChannels.api.discordWebhook.clearSecretUrl),
    },
    bugReport: {
      prepare: () => invokeCommand(desktopCommandChannels.api.bugReport.prepare),
      submit: (payload) =>
        invokeCommand(desktopCommandChannels.api.bugReport.submit, { payload }),
    },
    identity: {
      hardwareId: () => invokeCommand(desktopCommandChannels.api.identity.hardwareId),
      machineFingerprint: () =>
        invokeCommand(desktopCommandChannels.api.identity.machineFingerprint),
    },
    integrations: {
      deepLinkExtract: (payload: DeepLinkExtractPayload) =>
        invokeCommand<string | null>(
          desktopCommandChannels.api.integrations.deepLinkExtract,
          { payload },
        ),
      deepLinkRoute: (payload: DeepLinkUrlPayload) =>
        invokeCommand<string | null>(
          desktopCommandChannels.api.integrations.deepLinkRoute,
          { payload },
        ),
      deepLinkFormat: (payload: DeepLinkUrlPayload) =>
        invokeCommand<string>(
          desktopCommandChannels.api.integrations.deepLinkFormat,
          { payload },
        ),
      deepLinkNavigate: (payload: DeepLinkUrlPayload) =>
        invokeCommand(desktopCommandChannels.api.integrations.deepLinkNavigate, {
          payload,
        }),
    },
    security: {
      certPinningSnapshot: () =>
        invokeCommand(desktopCommandChannels.api.security.certPinningSnapshot),
    },
  },
  images: {
    listFolder: (payload: DesktopImageFolderPayload) =>
      invokeCommand<DesktopImageFolderPage>(
        desktopCommandChannels.images.listFolder,
        {
          folderPath: payload.folderPath,
          ...(payload.cursor !== undefined ? { cursor: payload.cursor } : {}),
          ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
        },
      ),
    allowPaths: (paths: string[]) =>
      invokeCommand<DesktopImageAllowOutcome[]>(
        desktopCommandChannels.images.allowPaths,
        { paths },
      ),
    thumbnail: async (payload: DesktopImageThumbnailPayload) => {
      const raw = await invokeCommand<ArrayBuffer | Uint8Array>(
        desktopCommandChannels.images.thumbnail,
        {
          payload: {
            filePath: payload.filePath,
            ...(payload.maxDim !== undefined ? { maxDim: payload.maxDim } : {}),
          },
        },
      );
      return {
        data: toArrayBuffer(raw),
        mimeType: "image/png",
      };
    },
  },
  discordRPC: {
    setEnabled: (enabled: boolean) =>
      invokeCommand<boolean>(desktopCommandChannels.discordRPC.setEnabled, {
        enabled,
      }),
    setActivity: (payload: unknown) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setActivity, {
        payload,
      }),
    setPreset: (preset: string, overrides?: JsonRecord) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setPreset, {
        payload: { preset, overrides: overrides ?? {} },
      }),
    setCleaning: (fileName: string, mode: string) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setCleaning, {
        payload: { fileName, mode },
      }),
    setTranslating: (fileName: string, from: string, to: string) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setTranslating, {
        payload: { fileName, from, to },
      }),
    setTyping: (fileName: string) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setTyping, {
        payload: { fileName },
      }),
    setRedrawing: (fileName: string) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setRedrawing, {
        payload: { fileName },
      }),
    setDashboard: (userName: string) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setDashboard, {
        payload: { userName },
      }),
    setBatchProcessing: (
      fileCount: number,
      currentIndex: number,
      fileName?: string,
    ) =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.setBatchProcessing, {
        payload: { fileCount, currentIndex, fileName },
      }),
    setIdle: () => invokeCommand<void>(desktopCommandChannels.discordRPC.setIdle),
    clearActivity: () =>
      invokeCommand<void>(desktopCommandChannels.discordRPC.clearActivity),
    isConnected: () =>
      invokeCommand<boolean>(desktopCommandChannels.discordRPC.isConnected),
    isEnabled: () =>
      invokeCommand<boolean>(desktopCommandChannels.discordRPC.isEnabled),
    getPresetAssets: () =>
      invokeCommand<Record<string, string>>(
        desktopCommandChannels.discordRPC.getPresetAssets,
      ),
  },
  diagnostics: {
    openLogsFolder: () =>
      invokeCommand<DesktopOpenLogsFolderResult>(
        desktopCommandChannels.diagnostics.openLogsFolder,
      ),
  },
  notifications: {
    show: (payload) =>
      invokeCommand<void>(desktopCommandChannels.notifications.show, {
        payload,
      }),
  },
  system: {
    revealPath: (path: string) =>
      invokeCommand(desktopCommandChannels.system.revealPath, { path }),
  },
  clipboard: {
    writeImage: (payload) =>
      invokeCommand<void>(
        desktopCommandChannels.clipboard.writeImage,
        payload.data,
        { headers: { "x-koma-mime-type": encodeURIComponent(payload.mimeType) } },
      ),
  },
};

const resolveDesktopBridge = (): IDesktopBridge | null => {
  return isTauriRuntime() ? tauriDesktopBridge : null;
};

export const tauriApi = {
  get desktop(): IDesktopBridge | null {
    return resolveDesktopBridge();
  },
  isDesktopRuntime: isTauriRuntime,
  getRuntimeConfig: getCachedTauriRuntimeConfig,
  hydrateRuntimeConfig: hydrateTauriRuntimeConfig,
  installRuntimeConfigSubscription: installTauriRuntimeConfigSubscription,
  get updater(): IUpdaterBridge | null {
    return isTauriRuntime() ? tauriUpdaterBridge : null;
  },
};
