import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/desktop-bridge";
import { useStatusStore } from "../pages/dashboard/stores/status-store";
import {
  isMiniBackendRuntimeServing,
  isMiniBackendRuntimeStarting,
} from "../utils/miniBackendRuntime";
import { getModelDownloadManager } from "../models/model-download-manager";
import { reconcileModelInstallStates } from "../models/model-install-reconciliation";
import {
  buildModelInstallStates,
  checkInstalledModelsAgainstSource,
  chooseModelStorageDir,
  computeInstalledSizeBytes,
  estimateModelRequiredDiskBytes,
  formatBytes,
  getDiskSpace,
  getModelStorageConfig,
  listActiveDownloadModelIds,
  listInstalledModels,
  resetModelStorageDir,
  uninstallModelFromStorage,
} from "../models/model-storage";
import {
  modelSupportsLanguage,
  LOCAL_AIO_MODELS_BY_ID,
  LOCAL_AIO_MODELS_REGISTRY,
  TRANSLATION_MODELS_BY_ID,
  TRANSLATION_MODELS_REGISTRY,
} from "../models/translation-models-registry";
import type {
  DiskSpaceInfo,
  InstallAllSummary,
  ModelInstallState,
  ModelManagerEvent,
  TranslationModel,
} from "../models/types";
import { modelStore } from "../stores/model-store";
import type { ModelStoreState } from "../stores/model-store";

interface UseModelManagerOptions {
  sourceLanguage: string;
  targetLanguage: string;
}

interface OpenModelManagerArgs {
  language?: string;
  focusedModelId?: string | null;
}

const getStoreSnapshot = () => modelStore.getState();

export const useModelManagerLiveState = (): ModelStoreState =>
  useSyncExternalStore(modelStore.subscribe, getStoreSnapshot, getStoreSnapshot);

const getDownloadingCountSnapshot = (): number => {
  let count = 0;
  for (const entry of Object.values(modelStore.getState().entries)) {
    if (
      entry.status === "downloading" ||
      entry.status === "verifying" ||
      entry.status === "queued"
    ) {
      count += 1;
    }
  }
  return count;
};

export const useModelManagerDownloadingCount = (): number =>
  useSyncExternalStore(
    modelStore.subscribe,
    getDownloadingCountSnapshot,
    getDownloadingCountSnapshot,
  );

const subscribeNoop = (): (() => void) => () => {};

export const useModelManagerGatedState = (live: boolean): ModelStoreState =>
  useSyncExternalStore(
    live ? modelStore.subscribe : subscribeNoop,
    live ? getStoreSnapshot : getModelManagerStatusSnapshot,
    getModelManagerStatusSnapshot,
  );

interface ModelManagerStatusSnapshotCache {
  version: number;
  snapshot: ModelStoreState;
}

let statusSnapshotCache: ModelManagerStatusSnapshotCache | null = null;

export const getModelManagerStatusSnapshot = (): ModelStoreState => {
  const version = modelStore.getStatusVersion();
  if (statusSnapshotCache?.version === version) {
    return statusSnapshotCache.snapshot;
  }
  const snapshot = modelStore.getState();
  statusSnapshotCache = { version, snapshot };
  return snapshot;
};

export const useModelManagerStatusSnapshot = (): ModelStoreState =>
  useSyncExternalStore(
    modelStore.subscribe,
    getModelManagerStatusSnapshot,
    getModelManagerStatusSnapshot,
  );

const patchEntry = (
  modelId: string,
  updater: (current: ModelInstallState) => ModelInstallState,
): void => {
  modelStore.setState((prev) => {
    const current = prev.entries[modelId];
    if (!current) {
      return prev;
    }

    return {
      ...prev,
      entries: {
        ...prev.entries,
        [modelId]: updater(current),
      },
    };
  });
};

const applyManagerEventToStore = (event: ModelManagerEvent): void => {
  if (event.type === "queued") {
    patchEntry(event.modelId, (current) => ({
      ...current,
      status: current.status === "downloading" ? "downloading" : "queued",
      error: null,
      errorCode: null,
      progress: current.status === "downloading" ? current.progress : null,
    }));
    return;
  }

  if (event.type === "started") {
    patchEntry(event.modelId, (current) => ({
      ...current,
      status: "downloading",
      error: null,
      errorCode: null,
      progress: current.progress,
    }));
    return;
  }

  if (event.type === "progress") {
    patchEntry(event.modelId, (current) => ({
      ...current,
      status: "downloading",
      error: null,
      errorCode: null,
      progress: {
        modelId: event.modelId,
        bytesDownloaded: event.bytesDownloaded,
        totalBytes: event.totalBytes,
        speedBytesPerSecond: event.speedBytesPerSecond,
        percent: event.percent,
        attempt: event.attempt,
        currentFile: event.currentFile ?? current.progress?.currentFile ?? null,
        filesCompleted: event.filesCompleted ?? current.progress?.filesCompleted ?? null,
        filesTotal: event.filesTotal ?? current.progress?.filesTotal ?? null,
        etaSeconds: event.etaSeconds ?? null,
        phase: event.phase ?? null,
      },
    }));
    return;
  }

  if (event.type === "verifying") {
    patchEntry(event.modelId, (current) => ({
      ...current,
      status: "verifying",
      error: null,
      errorCode: null,
      progress: current.progress
        ? {
            ...current.progress,
            phase: "verifying",
            etaSeconds: null,
          }
        : null,
    }));
    return;
  }

  if (event.type === "completed") {
    patchEntry(event.modelId, (current) => ({
      ...current,
      status: "installed",
      installedVersion: event.version,
      installedAt: event.installedAt,
      checksumSHA256: current.model.checksumSHA256,
      updateAvailable: false,
      progress: null,
      error: null,
      errorCode: null,
      incomplete: false,
    }));
    return;
  }

  if (event.type === "failed") {
    patchEntry(event.modelId, (current) => ({
      ...current,
      status: event.willRetry ? "downloading" : "failed",
      progress: event.willRetry ? current.progress : null,
      error: event.message,
      errorCode: event.code ?? null,
    }));

    return;
  }

  patchEntry(event.modelId, (current) => ({
    ...current,
    status: "cancelled",
    progress: null,
    error: null,
    errorCode: null,
  }));
};

export const computeInstallAllSummary = (
  entries: Record<string, ModelInstallState>,
  modelIds?: string[],
  sourceLanguage?: string,
): InstallAllSummary => {
  const allowedIds = modelIds ? new Set(modelIds) : null;
  const eligible = Object.values(entries).filter((entry) => {
    if (allowedIds && !allowedIds.has(entry.model.id)) {
      return false;
    }

    return (
      entry.status === "not_installed" ||
      entry.status === "update_available" ||
      entry.status === "failed" ||
      entry.status === "cancelled" ||
      entry.status === "incomplete"
    );
  });

  const totalBytes = eligible.reduce(
    (acc, item) => acc + estimateModelRequiredDiskBytes(item.model, sourceLanguage),
    0,
  );

  return {
    totalBytes,
    requiredBytes: totalBytes,
    eligibleModelIds: eligible.map((item) => item.model.id),
  };
};

let lastKnownSourceLanguage = "ja";

export const refreshModelStoreState = async (sourceLanguage?: string): Promise<void> => {
  const effectiveLanguage = sourceLanguage ?? lastKnownSourceLanguage;
  if (sourceLanguage !== undefined) {
    lastKnownSourceLanguage = sourceLanguage;
  }
  const manager = getModelDownloadManager();
  const current = modelStore.getState();
  if (!current.loading || current.error !== null) {
    modelStore.setState({ loading: true, error: null });
  }
  try {
    const [installedModels, diskSpace, shellActivity, storageConfig] = await Promise.all([
      listInstalledModels(),
      getDiskSpace(),
      listActiveDownloadModelIds(),
      getModelStorageConfig(),
    ]);
    const diskEntries = buildModelInstallStates(
      LOCAL_AIO_MODELS_REGISTRY,
      installedModels,
      effectiveLanguage,
    );
    const settledIds: string[] = [];

    modelStore.setState((prev) => {
      const reconciliation = reconcileModelInstallStates(
        prev.entries,
        diskEntries,
        shellActivity,
        manager.queuedModelIds(),
      );
      settledIds.push(...reconciliation.settledIds);

      const reconciledEntries = reconciliation.entries;

      const entriesUnchanged =
        reconciledEntries === prev.entries ||
        (Object.keys(reconciledEntries).length === Object.keys(prev.entries).length &&
          Object.keys(reconciledEntries).every((modelId) => {
            const nextEntry = reconciledEntries[modelId];
            const prevEntry = prev.entries[modelId];
            return (
              nextEntry !== undefined &&
              prevEntry !== undefined &&
              (nextEntry === prevEntry ||
                (nextEntry.status === prevEntry.status &&
                  nextEntry.progress === prevEntry.progress &&
                  nextEntry.updateAvailable === prevEntry.updateAvailable &&
                  nextEntry.installedVersion === prevEntry.installedVersion &&
                  nextEntry.error === prevEntry.error &&
                  nextEntry.availableVersion === prevEntry.availableVersion))
            );
          }));
      const diskSpaceUnchanged =
        diskSpace === prev.diskSpace ||
        (diskSpace !== null &&
          prev.diskSpace !== null &&
          diskSpace.freeBytes === prev.diskSpace.freeBytes &&
          diskSpace.totalBytes === prev.diskSpace.totalBytes &&
          diskSpace.path === prev.diskSpace.path);
      const storageConfigUnchanged =
        storageConfig === prev.storageConfig ||
        (storageConfig !== null &&
          prev.storageConfig !== null &&
          storageConfig.path === prev.storageConfig.path &&
          storageConfig.defaultPath === prev.storageConfig.defaultPath &&
          storageConfig.isCustom === prev.storageConfig.isCustom);
      const nextEntries = entriesUnchanged ? prev.entries : reconciledEntries;
      const nextDiskSpace = diskSpaceUnchanged ? prev.diskSpace : diskSpace;
      const nextStorageConfig = storageConfigUnchanged ? prev.storageConfig : storageConfig;
      const installedSizeBytes = computeInstalledSizeBytes(installedModels);
      if (
        nextEntries === prev.entries &&
        nextDiskSpace === prev.diskSpace &&
        nextStorageConfig === prev.storageConfig &&
        installedSizeBytes === prev.installedSizeBytes &&
        prev.loading === false &&
        prev.initialized &&
        prev.error === null
      ) {
        return prev;
      }

      return {
        ...prev,
        entries: nextEntries,
        installedSizeBytes,
        diskSpace: nextDiskSpace,
        storageConfig: nextStorageConfig,
        loading: false,
        initialized: true,
      };
    });

    settledIds.forEach((modelId) => {
      manager.markSettled(modelId);
    });
  } catch (error) {
    modelStore.setState({
      loading: false,
      initialized: true,
      error: error instanceof Error ? error.message : "Failed to load the installed models.",
    });
  }
};

export const useModelStorageLocation = () => {
  const { t } = useI18n();
  const state = useModelManagerStatusSnapshot();

  const hasActiveDownload = useMemo(
    () =>
      Object.values(state.entries).some(
        (entry) =>
          entry.status === "queued" ||
          entry.status === "downloading" ||
          entry.status === "verifying",
      ),
    [state.entries],
  );

  const canChangeLocation = Boolean(desktopBridge.desktop?.models?.chooseStorageDir);
  const activePath = state.storageConfig?.path ?? state.diskSpace?.path ?? null;
  const isCustom = Boolean(state.storageConfig?.isCustom);

  const chooseFolder = useCallback(async (): Promise<void> => {
    if (hasActiveDownload) {
      modelStore.setState({ storageDirError: t("modelManager.storage.busyError") });
      return;
    }

    modelStore.setState({ changingStorageDir: true, storageDirError: null });
    try {
      const result = await chooseModelStorageDir();
      if (result.cancelled) {
        modelStore.setState({ changingStorageDir: false });
        return;
      }
      modelStore.setState({
        storageConfig: result.config,
        changingStorageDir: false,
        storageDirError: null,
      });
      if (result.changed) {
        await refreshModelStoreState();
      }
    } catch (error) {
      modelStore.setState({
        changingStorageDir: false,
        storageDirError:
          error instanceof Error && error.message.trim()
            ? error.message
            : t("modelManager.storage.changeError"),
      });
    }
  }, [hasActiveDownload, t]);

  const resetFolder = useCallback(async (): Promise<void> => {
    if (hasActiveDownload) {
      modelStore.setState({ storageDirError: t("modelManager.storage.busyError") });
      return;
    }

    modelStore.setState({ changingStorageDir: true, storageDirError: null });
    try {
      const result = await resetModelStorageDir();
      modelStore.setState({
        storageConfig: result.config,
        changingStorageDir: false,
        storageDirError: null,
      });
      if (result.changed) {
        await refreshModelStoreState();
      }
    } catch (error) {
      modelStore.setState({
        changingStorageDir: false,
        storageDirError:
          error instanceof Error && error.message.trim()
            ? error.message
            : t("modelManager.storage.changeError"),
      });
    }
  }, [hasActiveDownload, t]);

  const openFolder = useCallback((): void => {
    if (!activePath) {
      return;
    }
    const reveal = desktopBridge.desktop?.system?.revealPath;
    if (reveal) {
      void reveal(activePath);
    }
  }, [activePath]);

  return {
    canChangeLocation,
    canOpenFolder: Boolean(activePath && desktopBridge.desktop?.system?.revealPath),
    activePath,
    isCustom,
    hasActiveDownload,
    changingStorageDir: state.changingStorageDir,
    storageDirError: state.storageDirError,
    chooseFolder,
    resetFolder,
    openFolder,
  };
};

export const useModelManager = ({ sourceLanguage, targetLanguage }: UseModelManagerOptions) => {
  const { t } = useI18n();
  const state = useModelManagerStatusSnapshot();

  const manager = useMemo(() => getModelDownloadManager(), []);

  const refreshModelState = useCallback(async (): Promise<void> => {
    await refreshModelStoreState(sourceLanguage);
  }, [sourceLanguage]);

  useEffect(() => {
    void refreshModelState();
  }, [refreshModelState]);

  useEffect(() => {
    const unsubscribe = manager.subscribe((event) => {
      applyManagerEventToStore(event);
      const shouldRefresh =
        event.type === "completed" ||
        event.type === "cancelled" ||
        (event.type === "failed" && !event.willRetry);
      if (shouldRefresh) {
        void refreshModelState();
      }
    });

    return unsubscribe;
  }, [manager, refreshModelState]);

  const refreshRemoteModelUpdates = useCallback(async (): Promise<void> => {
    modelStore.setState((prev) => ({ ...prev, checkingRemoteUpdates: true }));
    const currentEntries = modelStore.getState().entries;
    const installedModels: TranslationModel[] = [];
    for (const entry of Object.values(currentEntries)) {
      if (entry.status === "installed" || entry.status === "update_available") installedModels.push(entry.model);
    }
    if (installedModels.length === 0) {
      modelStore.setState((prev) => ({ ...prev, checkingRemoteUpdates: false, lastRemoteCheckAt: Date.now() }));
      return;
    }

    try {
      const results = await checkInstalledModelsAgainstSource(installedModels);
      if (results.length === 0) {
        modelStore.setState((prev) => ({ ...prev, checkingRemoteUpdates: false, lastRemoteCheckAt: Date.now() }));
        return;
      }

      const resultById = new Map(results.map((item) => [item.modelId, item]));

      modelStore.setState((prev) => {
        const nextEntries = { ...prev.entries };
        let changed = false;
        Object.entries(nextEntries).forEach(([modelId, entry]) => {
          const remote = resultById.get(modelId);
          if (!remote) {
            return;
          }

          const isBusy =
            entry.status === "queued" ||
            entry.status === "downloading" ||
            entry.status === "verifying";

          const nextUpdateAvailable = remote.updateAvailable;
          const nextStatus = isBusy
            ? entry.status
            : nextUpdateAvailable
              ? "update_available"
              : (entry.incomplete ? "incomplete" : "installed");

          if (entry.updateAvailable === nextUpdateAvailable && entry.status === nextStatus) {
            return;
          }

          changed = true;
          nextEntries[modelId] = {
            ...entry,
            updateAvailable: nextUpdateAvailable,
            status: nextStatus,
            availableVersion: remote.registryVersion,
          };
        });

        return {
          ...prev,
          entries: changed ? nextEntries : prev.entries,
          checkingRemoteUpdates: false,
          lastRemoteCheckAt: Date.now(),
        };
      });

    } catch {
      modelStore.setState((prev) => ({ ...prev, checkingRemoteUpdates: false, lastRemoteCheckAt: Date.now() }));
    }
  }, []);

  const openManager = useCallback((args?: OpenModelManagerArgs): void => {
    modelStore.setState((prev) => ({
      ...prev,
      modalOpen: true,
      modalLanguageFilter: args?.language ?? prev.modalLanguageFilter,
      focusedModelId: args?.focusedModelId ?? null,
    }));
    void refreshModelState();
  }, [refreshModelState]);

  const closeManager = useCallback((): void => {
    modelStore.setState((prev) => ({
      ...prev,
      modalOpen: false,
      focusedModelId: null,
    }));
  }, []);

  const setModalLanguageFilter = useCallback((language: string): void => {
    modelStore.setState({ modalLanguageFilter: language });
  }, []);

  const refreshDiskSpace = useCallback(async (): Promise<DiskSpaceInfo | null> => {
    const nextDiskSpace = await getDiskSpace();
    modelStore.setState({ diskSpace: nextDiskSpace });
    return nextDiskSpace;
  }, []);

  const ensureEnoughDiskSpace = useCallback(
    async (
      requiredBytes: number,
      options?: { forceRefresh?: boolean },
    ): Promise<void> => {
      const diskSpace = options?.forceRefresh
        ? await refreshDiskSpace()
        : (state.diskSpace ?? (await refreshDiskSpace()));
      if (!diskSpace) {
        const message = t("modelManager.error.diskCheckFailed");
        useStatusStore.getState().setTonedStatus(message, "error");
        throw new Error(message);
      }

      if (requiredBytes > 0 && diskSpace.freeBytes < requiredBytes) {
        const message = t("modelManager.error.insufficientDiskSpace", {
          required: formatBytes(requiredBytes),
          available: formatBytes(diskSpace.freeBytes),
        });
        useStatusStore.getState().setTonedStatus(message, "error");
        throw new Error(message);
      }
    },
    [refreshDiskSpace, state.diskSpace, t],
  );

  const ensureRuntimeReadyForInstall = useCallback(async (): Promise<boolean> => {
    const desktop = desktopBridge.desktop;
    if (!desktop?.getMiniBackendRuntimeState) {
      return true;
    }
    const runtime = await desktop.getMiniBackendRuntimeState();
    if (!runtime || isMiniBackendRuntimeServing(runtime.status)) {
      return true;
    }
    useStatusStore.getState().setTonedStatus(
      isMiniBackendRuntimeStarting(runtime.status)
        ? t("modelManager.error.runtimeStarting")
        : t("modelManager.error.runtimeNotReady"),
      "error",
    );
    return false;
  }, [t]);

  const installModel = useCallback(
    async (modelId: string): Promise<void> => {
      const entry = modelStore.getState().entries[modelId];
      if (!entry) {
        throw new Error(t("modelManager.error.modelNotFound"));
      }
      if (!(await ensureRuntimeReadyForInstall())) {
        return;
      }
      await ensureEnoughDiskSpace(estimateModelRequiredDiskBytes(entry.model, sourceLanguage));
      await manager.enqueue(entry.model, sourceLanguage);
    },
    [ensureEnoughDiskSpace, ensureRuntimeReadyForInstall, manager, sourceLanguage, t],
  );

  const updateModel = useCallback(
    async (modelId: string): Promise<void> => {
      await installModel(modelId);
    },
    [installModel],
  );

  const uninstallModel = useCallback(async (modelId: string): Promise<void> => {
    await uninstallModelFromStorage(modelId);
    await refreshModelState();
  }, [refreshModelState]);

  const retryModel = useCallback(
    async (modelId: string): Promise<void> => {
      await installModel(modelId);
    },
    [installModel],
  );

  const cancelModel = useCallback(
    async (modelId: string): Promise<void> => {
      await manager.cancel(modelId);
    },
    [manager],
  );

  const installAll = useCallback(async (modelIds?: string[]): Promise<InstallAllSummary> => {
    const currentState = modelStore.getState();
    const summary = computeInstallAllSummary(currentState.entries, modelIds, sourceLanguage);
    if (summary.eligibleModelIds.length === 0) {
      return summary;
    }

    if (!(await ensureRuntimeReadyForInstall())) {
      return summary;
    }

    await ensureEnoughDiskSpace(summary.requiredBytes, { forceRefresh: true });

    modelStore.setState((prev) => ({
      ...prev,
      batch: {
        modelIds: summary.eligibleModelIds,
        cancelled: false,
      },
    }));

    const models = summary.eligibleModelIds
      .map((modelId) => LOCAL_AIO_MODELS_BY_ID[modelId] ?? TRANSLATION_MODELS_BY_ID[modelId])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));

    await manager.enqueueMany(models, sourceLanguage);
    return summary;
  }, [ensureEnoughDiskSpace, ensureRuntimeReadyForInstall, manager, sourceLanguage]);

  const cancelAll = useCallback(async (): Promise<void> => {
    await manager.cancelAll();
    modelStore.setState((prev) => ({
      ...prev,
      batch: {
        ...prev.batch,
        cancelled: true,
      },
    }));
  }, [manager]);

  const compatibleModels = useMemo(
    () =>
      TRANSLATION_MODELS_REGISTRY.filter((model) => modelSupportsLanguage(model, sourceLanguage, targetLanguage)),
    [sourceLanguage, targetLanguage],
  );

  const compatibleModelIds = useMemo(
    () => new Set(compatibleModels.map((model) => model.id)),
    [compatibleModels],
  );

  return {
    state,
    compatibleModels,
    compatibleModelIds,
    openManager,
    closeManager,
    setModalLanguageFilter,
    refreshModelState,
    refreshDiskSpace,
    installModel,
    updateModel,
    uninstallModel,
    retryModel,
    cancelModel,
    refreshRemoteModelUpdates,
    installAll,
    cancelAll,
  };
};
