import { useCallback, useEffect, useRef } from 'react';

import {
  subscribeWorkspaceDomainStores,
  useWorkspaceCaptureState,
} from './workspace-persistence.capture';
import { useWorkspaceRestoreState } from './workspace-persistence.restore';
import {
  WORKSPACE_PERSISTENCE_STORES,
  buildWorkspaceCaptureState,
  resetWorkspaceStoresForClose,
} from './workspace-persistence.registry';
import type { AuthUser } from '../../../contexts/AuthContext';
import { useI18n } from '../../../i18n';
import { desktopBridge } from '../../../lib/desktop-bridge';
import { invalidateStagedAssetCache } from '../../../lib/tauri/workspace-staged';
import { setWindowDirty } from '../lib/desktop-batch-bus';
import { useWorkspaceHistory } from '../../../hooks/useWorkspaceHistory';
import {
  buildWorkspaceExportDefaultFileName,
  buildWorkspaceHistorySignature,
  buildWorkspaceSignatures,
  captureWorkspaceHistorySnapshot,
  releaseWorkspaceHistorySnapshot,
  restoreWorkspaceDocument,
  restoreWorkspaceHistorySnapshot,
  type DashboardWorkspaceCaptureState,
  type DashboardWorkspaceHistorySnapshot,
} from '../../../workspace/dashboardWorkspace';
import {
  runWorkspaceSerialization,
  runWorkspaceSignatures,
} from '../../../workspace/workspaceSerializerJob';
import { getOrCreateThumbnailForPage } from '../../../utils/getOrCreateThumbnail';
import { runWhenIdle } from '../../../utils/runWhenIdle';
import type { LoadedImage } from '../../../types/dashboard.types';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useStatusStore } from '../stores/status-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useWorkspacePersistenceStore } from '../stores/workspace-persistence-store';
import { isInteractionActive } from '../../../utils/interactionGate';
import {
  markWorkspaceRenderSizesMigrated,
  shouldMigrateWorkspaceRenderSizes,
} from '../../../utils/renderSizeDefaults';

interface UseWorkspacePersistenceArgs {
  authUser: AuthUser | null;
}

/**
 * Workspace persistence: capture/restore of the full workspace document,
 * undo/redo history, local autosave, export/import/close and the footer
 * workspace status. The history/autosave change-signal is a single
 * store.subscribe over the domain stores, so persistence bookkeeping does not
 * re-render the page.
 */
const workspaceRestore: { hydratedFor: string | null | undefined } = {
  hydratedFor: undefined,
};

const CHANGE_SIGNAL_DEBOUNCE_MS = 180;
const THUMBNAIL_HYDRATE_CONCURRENCY = 2;
const THUMBNAIL_HYDRATE_BATCH_SIZE = 4;

export const invalidateWorkspaceHydration = (): void => {
  workspaceRestore.hydratedFor = undefined;
  invalidateStagedAssetCache();
  const persistence = useWorkspacePersistenceStore.getState();
  persistence.workspaceAutosaveDirty = false;
  persistence.latestWorkspaceCaptureState = null;
  setWindowDirty(false);
};

const orderImagesForThumbnailHydration = (
  images: readonly LoadedImage[],
  activeImageId: string | null,
): LoadedImage[] => {
  const pending = images.filter(
    (image) => image.url !== '' && (!image.thumbnailUrl || image.thumbnailUrl === image.url),
  );
  if (pending.length <= 1 || !activeImageId) {
    return pending;
  }
  const activeIdx = pending.findIndex((image) => image.id === activeImageId);
  if (activeIdx <= 0) {
    return pending;
  }
  const ordered: LoadedImage[] = [];
  const active = pending[activeIdx];
  if (active) ordered.push(active);
  for (let offset = 1; ordered.length < pending.length; offset += 1) {
    const next = pending[activeIdx + offset];
    if (next) ordered.push(next);
    const prev = pending[activeIdx - offset];
    if (prev) ordered.push(prev);
  }
  return ordered;
};

const hydrateRestoredThumbnailsInBackground = (
  images: readonly LoadedImage[],
  activeImageId: string | null,
  signal: AbortSignal,
): void => {
  const queue = orderImagesForThumbnailHydration(images, activeImageId);
  if (queue.length === 0) return;

  let cursor = 0;
  const pendingBatch = new Map<string, string>();

  const flushBatch = (): void => {
    if (signal.aborted || pendingBatch.size === 0) return;
    const snapshot = new Map(pendingBatch);
    pendingBatch.clear();
    useImageCollectionStore.getState().updateImageThumbnails(snapshot);
  };

  const runWorker = async (): Promise<void> => {
    while (!signal.aborted && cursor < queue.length) {
      const index = cursor;
      cursor += 1;
      const image = queue[index];
      if (!image || image.url === '') continue;
      const thumbUrl = await getOrCreateThumbnailForPage(image.file, image.url).catch(
        () => null,
      );
      if (signal.aborted) return;
      if (thumbUrl && thumbUrl !== image.url) {
        pendingBatch.set(image.id, thumbUrl);
        if (pendingBatch.size >= THUMBNAIL_HYDRATE_BATCH_SIZE) {
          flushBatch();
        }
      }
    }
  };

  runWhenIdle(() => {
    if (signal.aborted) return;
    const workerCount = Math.min(THUMBNAIL_HYDRATE_CONCURRENCY, queue.length);
    void Promise.all(Array.from({ length: workerCount }, () => runWorker())).finally(() => {
      flushBatch();
    });
  });
};

const forwardWorkspaceDirtyToShell = (): void => {
  setWindowDirty(
    useWorkspacePersistenceStore.getState().workspaceAutosaveDirty,
  );
};

export function useWorkspacePersistence({
  authUser,
}: UseWorkspacePersistenceArgs) {
  const { t } = useI18n();
  const workspaceAutosaveSettings = useWorkspacePersistenceStore(
    (s) => s.workspaceAutosaveSettings,
  );
  const workspaceHydrated = useWorkspacePersistenceStore(
    (s) => s.workspaceHydrated,
  );
  const setWorkspaceStatus = useWorkspacePersistenceStore(
    (s) => s.setWorkspaceStatus,
  );
  const setWorkspaceStatusDetail = useWorkspacePersistenceStore(
    (s) => s.setWorkspaceStatusDetail,
  );
  const setWorkspaceLastSavedAt = useWorkspacePersistenceStore(
    (s) => s.setWorkspaceLastSavedAt,
  );
  const setWorkspaceHydrated = useWorkspacePersistenceStore(
    (s) => s.setWorkspaceHydrated,
  );
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);
  const setTonedStatus = useStatusStore((s) => s.setTonedStatus);
  const images = useImageCollectionStore((s) => s.images);
  const processing = useUiShellStore((s) => s.processing);
  const thumbnailHydrationAbortRef = useRef<AbortController | null>(null);

  const startBackgroundThumbnailHydration = useCallback(
    (restoredImages: readonly LoadedImage[], activeImageId: string | null) => {
      thumbnailHydrationAbortRef.current?.abort();
      const controller = new AbortController();
      thumbnailHydrationAbortRef.current = controller;
      hydrateRestoredThumbnailsInBackground(
        restoredImages,
        activeImageId,
        controller.signal,
      );
    },
    [],
  );

  useEffect(() => {
    return () => {
      thumbnailHydrationAbortRef.current?.abort();
      thumbnailHydrationAbortRef.current = null;
    };
  }, []);
  const {
    releaseWorkspaceObjectUrls,
    buildCurrentWorkspaceCaptureState,
  } = useWorkspaceCaptureState({
    authUser,
  });

  const { applyRestoredWorkspaceState } = useWorkspaceRestoreState({
    releaseWorkspaceObjectUrls,
  });

  const recordedSignature = useRef<string | null>(null);
  const handleHistoryRestore = useCallback(
    async (snapshot: DashboardWorkspaceHistorySnapshot) => {
      useWorkspacePersistenceStore.getState().workspaceHistoryReady = false;
      const restored = await restoreWorkspaceHistorySnapshot(snapshot);
      await applyRestoredWorkspaceState(restored, {
        statusDetail: t('dashboard.status.historyRestored'),
      });
      startBackgroundThumbnailHydration(restored.images, restored.document.view.activeImageId);
      const restoredCaptureState = buildCurrentWorkspaceCaptureState();
      const signatures = buildWorkspaceSignatures(restoredCaptureState);
      recordedSignature.current = signatures.historySignature;
      useWorkspacePersistenceStore.getState().workspaceHistorySignature =
        signatures.historySignature;
      useWorkspacePersistenceStore.getState().workspaceAutosaveSignature =
        signatures.autosaveSignature;
    },
    [
      applyRestoredWorkspaceState,
      buildCurrentWorkspaceCaptureState,
      startBackgroundThumbnailHydration,
      t,
    ],
  );

  const workspaceHistory = useWorkspaceHistory<DashboardWorkspaceHistorySnapshot>(
    {
      disposeSnapshot: releaseWorkspaceHistorySnapshot,
      onRestore: handleHistoryRestore,
    },
  );


  const { setBaseline, queueCommit, commit, cancelPendingCommit, isRestoringRef, undo, redo } = workspaceHistory;
  const seedWorkspaceHistory = useCallback(() => {
    useWorkspacePersistenceStore.getState().workspaceHistoryReady = false;
    useWorkspacePersistenceStore.getState().workspaceAutosaveDirty = false;
    forwardWorkspaceDirtyToShell();
    const captureState = buildCurrentWorkspaceCaptureState();
    const signatures = buildWorkspaceSignatures(captureState);
    useWorkspacePersistenceStore.getState().workspaceHistorySignature =
      signatures.historySignature;
    useWorkspacePersistenceStore.getState().workspaceAutosaveSignature =
      signatures.autosaveSignature;
    recordedSignature.current = signatures.historySignature;
    setBaseline(
      captureWorkspaceHistorySnapshot(captureState),
    );
  }, [buildCurrentWorkspaceCaptureState, setBaseline]);

  const commitWorkspaceHistory = useCallback((signature: string) => {
    queueCommit(() => {
      const snapshot = captureWorkspaceHistorySnapshot(buildCurrentWorkspaceCaptureState());
      recordedSignature.current = signature;
      return snapshot;
    }, 250);
  }, [buildCurrentWorkspaceCaptureState, queueCommit]);

  const saveWorkspaceAutosave = useCallback(async (
    captureStateOverride?: DashboardWorkspaceCaptureState | null,
  ): Promise<boolean> => {
    const desktopWorkspace = desktopBridge.desktop?.workspace;
    if (!desktopWorkspace) return false;
    if (isRestoringRef.current) return false;

    const persistenceState = useWorkspacePersistenceStore.getState();
    if (persistenceState.workspaceAutosaveSaving) {
      persistenceState.workspaceAutosavePendingFlush = true;
      return persistenceState.workspaceInFlightSavePromise ?? Promise.resolve(false);
    }

    const executeSave = async (): Promise<boolean> => {
      const store = useWorkspacePersistenceStore.getState();
      store.workspaceAutosaveSaving = true;
      try {
        const saveChangeVersion = store.workspaceChangeVersion;
        const captureState =
          captureStateOverride ?? buildCurrentWorkspaceCaptureState();
        setWorkspaceStatus('saving');
        setWorkspaceStatusDetail(t('dashboard.footer.workspace.saving'));
        const { payload, autosaveSignature } = await runWorkspaceSerialization(captureState);
        await desktopWorkspace.saveAutosave({
          userId: authUser?.id ?? null,
          payload,
        });
        const currentPersistence = useWorkspacePersistenceStore.getState();
        if (currentPersistence.workspaceChangeVersion === saveChangeVersion) {
          currentPersistence.workspaceAutosaveSignature = autosaveSignature;
          currentPersistence.workspaceAutosaveDirty = false;
          forwardWorkspaceDirtyToShell();
          setWorkspaceStatus('saved');
          setWorkspaceStatusDetail(t('dashboard.status.saved'));
        } else {
          // Edits arrived while this save was in flight: clear the 'saving'
          // spinner back to pending and schedule one coalesced follow-up flush.
          currentPersistence.workspaceAutosavePendingFlush = true;
          setWorkspaceStatus('idle');
          setWorkspaceStatusDetail(t('dashboard.status.workspacePendingChanges'));
        }
        setWorkspaceLastSavedAt(
          Date.parse(payload.manifest.document.savedAt) || Date.now(),
        );
        // The live state is on disk now, so the forced render sizes are durable.
        markWorkspaceRenderSizesMigrated();
        return true;
      } catch (error) {
        setWorkspaceStatus('error');
        setWorkspaceStatusDetail(
          error instanceof Error
            ? error.message
            : t('dashboard.status.autosaveSaveFailed'),
        );
        return false;
      } finally {
        const current = useWorkspacePersistenceStore.getState();
        current.workspaceAutosaveSaving = false;
        current.workspaceInFlightSavePromise = null;
        if (
          current.workspaceAutosavePendingFlush &&
          current.workspaceAutosaveDirty &&
          !isRestoringRef.current &&
          !useUiShellStore.getState().processing
        ) {
          current.workspaceAutosavePendingFlush = false;
          queueMicrotask(() => {
            const latest = useWorkspacePersistenceStore.getState();
            if (latest.workspaceAutosaveDirty && !latest.workspaceAutosaveSaving) {
              void latest.saveWorkspaceAutosaveImpl();
            }
          });
        } else {
          current.workspaceAutosavePendingFlush = false;
        }
      }
    };

    const promise = executeSave();
    persistenceState.workspaceInFlightSavePromise = promise;
    return promise;
  }, [authUser?.id, buildCurrentWorkspaceCaptureState, setWorkspaceLastSavedAt, setWorkspaceStatus, setWorkspaceStatusDetail, t, isRestoringRef]);

  useEffect(() => {
    useWorkspacePersistenceStore.getState().saveWorkspaceAutosaveImpl =
      saveWorkspaceAutosave;
  }, [saveWorkspaceAutosave]);

  useEffect(() => {
    return () => {
      const persistence = useWorkspacePersistenceStore.getState();
      if (
        desktopBridge.desktop?.workspace &&
        workspaceAutosaveSettings.enabled &&
        persistence.workspaceAutosaveDirty &&
        !persistence.workspaceAutosaveSaving
      ) {
        void persistence.saveWorkspaceAutosaveImpl(
          buildCurrentWorkspaceCaptureState(),
        );
      }
    };
  }, [buildCurrentWorkspaceCaptureState, workspaceAutosaveSettings.enabled]);

  // Fire-and-forget save on app close / tab hide — async saveAutosave can be
  // torn down mid-flight during flushSync navigation.
  useEffect(() => {
    if (!desktopBridge.desktop?.workspace || !workspaceAutosaveSettings.enabled) {
      return;
    }
    const sendDirtyAutosave = () => {
      const persistence = useWorkspacePersistenceStore.getState();
      if (!persistence.workspaceAutosaveDirty) {
        return;
      }
      if (persistence.workspaceAutosaveSaving) {
        persistence.workspaceAutosavePendingFlush = true;
        return;
      }
      const captureState = buildCurrentWorkspaceCaptureState();
      void persistence.saveWorkspaceAutosaveImpl(captureState);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        sendDirtyAutosave();
      }
    };
    const useBeforeUnload = !desktopBridge.desktop?.windowState;
    if (useBeforeUnload) {
      window.addEventListener('beforeunload', sendDirtyAutosave);
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (useBeforeUnload) {
        window.removeEventListener('beforeunload', sendDirtyAutosave);
      }
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [buildCurrentWorkspaceCaptureState, workspaceAutosaveSettings.enabled]);

  const exportCurrentWorkspace = useCallback(async () => {
    const desktopWorkspace = desktopBridge.desktop?.workspace;
    if (!desktopWorkspace) return;
    try {
      const captureState = buildCurrentWorkspaceCaptureState();
      const { payload } = await runWorkspaceSerialization(captureState);
      const defaultFileName = buildWorkspaceExportDefaultFileName(
        captureState.mode,
        captureState.images.find((item) => item.id === captureState.activeImageId) ?? null,
      );
      const result = await desktopWorkspace.exportCurrent({
        defaultFileName,
        payload,
      });
      if (result.cancelled) {
        setTonedStatus(t('dashboard.status.exportCancelled'), 'warning');
        return;
      }
      setTonedStatus(t('dashboard.status.exportSuccess'), 'success');
    } catch (error) {
      setTonedStatus(
        error instanceof Error
          ? error.message
          : t('dashboard.status.workspaceExportFailed'),
        'error',
      );
    }
  }, [buildCurrentWorkspaceCaptureState, setTonedStatus, t]);

  const importWorkspaceFile = useCallback(async () => {
    const desktopWorkspace = desktopBridge.desktop?.workspace;
    if (!desktopWorkspace) return;
    if (images.length > 0) {
      const confirmed = window.confirm(
        t('dashboard.alert.importWorkspaceConfirm'),
      );
      if (!confirmed) return;
    }
    try {
      const result = await desktopWorkspace.importFile();
      if (result.cancelled || !result.payload) {
        setTonedStatus(t('dashboard.status.importCancelled'), 'warning');
        return;
      }
      const migrateRenderSizes = shouldMigrateWorkspaceRenderSizes();
      const restored = await restoreWorkspaceDocument(result.payload);
      await applyRestoredWorkspaceState(restored, {
        statusDetail: t('dashboard.status.importSuccess'),
      });
      startBackgroundThumbnailHydration(
        restored.images,
        restored.document.view.activeImageId,
      );
      seedWorkspaceHistory();
      setTonedStatus(t('dashboard.status.importSuccess'), 'success');
      if (workspaceAutosaveSettings.enabled) {
        const payloadToSave = migrateRenderSizes
          ? (await runWorkspaceSerialization(buildCurrentWorkspaceCaptureState())).payload
          : result.payload;
        await desktopWorkspace.saveAutosave({
          userId: authUser?.id ?? null,
          payload: payloadToSave,
        });
        if (migrateRenderSizes) markWorkspaceRenderSizesMigrated();
        setWorkspaceLastSavedAt(
          Date.parse(payloadToSave.manifest.document.savedAt) || Date.now(),
        );
        setWorkspaceStatus('saved');
        setWorkspaceStatusDetail(t('dashboard.status.importSaved'));
      } else {
        setWorkspaceLastSavedAt(null);
        setWorkspaceStatus('idle');
        setWorkspaceStatusDetail(
          t('dashboard.status.importNoAutosave'),
        );
      }
    } catch (error) {
      setTonedStatus(
        error instanceof Error
          ? error.message
          : t('dashboard.status.workspaceImportFailed'),
        'error',
      );
    }
  }, [
    applyRestoredWorkspaceState,
    authUser?.id,
    buildCurrentWorkspaceCaptureState,
    images.length,
    startBackgroundThumbnailHydration,
    seedWorkspaceHistory,
    setTonedStatus,
    setWorkspaceLastSavedAt,
    setWorkspaceStatus,
    setWorkspaceStatusDetail,
    t,
    workspaceAutosaveSettings.enabled,
  ]);

  const closeWorkspace = useCallback(async () => {
    const confirmed = window.confirm(
      t('dashboard.alert.closeWorkspaceConfirm'),
    );
    if (!confirmed) return;
    try {
      thumbnailHydrationAbortRef.current?.abort();
      thumbnailHydrationAbortRef.current = null;
      cancelPendingCommit();
      const desktopWorkspace = desktopBridge.desktop?.workspace;
      if (desktopWorkspace) {
        await desktopWorkspace.clearAutosave({
          userId: authUser?.id ?? null,
        });
      }
      invalidateStagedAssetCache();
      resetWorkspaceStoresForClose(releaseWorkspaceObjectUrls);
      setWorkspaceStatus('idle');
      setWorkspaceStatusDetail('');
      setWorkspaceLastSavedAt(null);
      seedWorkspaceHistory();
    } catch (error) {
      setTonedStatus(
        error instanceof Error
          ? error.message
          : t('dashboard.status.autosaveClearFailed'),
        'error',
      );
    }
  }, [authUser?.id, releaseWorkspaceObjectUrls, seedWorkspaceHistory, setTonedStatus, setWorkspaceLastSavedAt, setWorkspaceStatus, setWorkspaceStatusDetail, t, cancelPendingCommit]);

  useEffect(() => {
    const currentUserId = authUser?.id ?? null;
    const persistence = useWorkspacePersistenceStore.getState();
    const needsReload = persistence.workspaceNeedsReload;
    if (!needsReload && persistence.workspaceHydrated && workspaceRestore.hydratedFor === currentUserId) {
      if (recordedSignature.current === null) seedWorkspaceHistory();
      return;
    }
    persistence.workspaceNeedsReload = false;
    setWorkspaceHydrated(false);
    const desktopWorkspace = desktopBridge.desktop?.workspace;
    if (!desktopWorkspace) {
      seedWorkspaceHistory();
      setWorkspaceLastSavedAt(null);
      setWorkspaceHydrated(true);
      workspaceRestore.hydratedFor = currentUserId;
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const result = await desktopWorkspace.loadAutosave(
          authUser?.id ?? null,
        );
        if (cancelled) return;
        if (!result.found || !result.payload) {
          seedWorkspaceHistory();
          setWorkspaceLastSavedAt(null);
          setWorkspaceHydrated(true);
          workspaceRestore.hydratedFor = currentUserId;
          return;
        }
        const migrateRenderSizes = shouldMigrateWorkspaceRenderSizes();
        const restored = await restoreWorkspaceDocument(result.payload);
        if (cancelled) return;
        await applyRestoredWorkspaceState(restored, {
          statusDetail: t('dashboard.status.workspaceRestoredFromAutosave'),
        });
        startBackgroundThumbnailHydration(
          restored.images,
          restored.document.view.activeImageId,
        );
        seedWorkspaceHistory();
        setWorkspaceLastSavedAt(
          Date.parse(result.payload.manifest.document.savedAt) || Date.now(),
        );
        setWorkspaceHydrated(true);
        workspaceRestore.hydratedFor = currentUserId;
        if (migrateRenderSizes) {
          // Persist the migrated sizes so the override runs once, not on
          // every launch against the stale autosave file.
          void useWorkspacePersistenceStore
            .getState()
            .saveWorkspaceAutosaveImpl(buildCurrentWorkspaceCaptureState());
        }
      } catch (error: unknown) {
        if (cancelled) return;
        void desktopBridge.desktop
          ?.sessionLog({
            level: 'warn',
            source: 'renderer',
            message: `workspace autosave load failed: ${error instanceof Error ? error.message : String(error)}`,
          })
          .catch(() => undefined);
        seedWorkspaceHistory();
        setWorkspaceLastSavedAt(null);
        setWorkspaceStatus('error');
        setWorkspaceStatusDetail(
          error instanceof Error
            ? error.message
            : t('dashboard.status.workspaceImportFailed'),
        );
        setWorkspaceHydrated(true);
        workspaceRestore.hydratedFor = currentUserId;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [applyRestoredWorkspaceState, authUser?.id, buildCurrentWorkspaceCaptureState, seedWorkspaceHistory, setWorkspaceHydrated, setWorkspaceLastSavedAt, setWorkspaceStatus, setWorkspaceStatusDetail, startBackgroundThumbnailHydration, t]);

  const changeSignalSeqRef = useRef(0);

  useEffect(() => {
    const checkpointAioEdit = () => {
      const persistence = useWorkspacePersistenceStore.getState();
      const shell = useUiShellStore.getState();
      if (shell.mode !== 'aio' || shell.processing || !persistence.workspaceHydrated || isRestoringRef.current) return;
      const state = buildCurrentWorkspaceCaptureState();
      const signature = buildWorkspaceHistorySignature(state);
      changeSignalSeqRef.current += 1;
      cancelPendingCommit();
      persistence.workspaceHistoryReady = true;
      persistence.workspaceHistorySignature = signature;
      if (signature === recordedSignature.current) return;
      commit(captureWorkspaceHistorySnapshot(state));
      recordedSignature.current = signature;
    };
    useWorkspacePersistenceStore.getState().checkpointAioEdit = checkpointAioEdit;
    return () => {
      const persistence = useWorkspacePersistenceStore.getState();
      if (persistence.checkpointAioEdit === checkpointAioEdit) delete persistence.checkpointAioEdit;
    };
  }, [buildCurrentWorkspaceCaptureState, cancelPendingCommit, commit, isRestoringRef]);

  const workspaceChangeSignal = useCallback(() => {
    const persistence = useWorkspacePersistenceStore.getState();
    if (!persistence.workspaceHydrated) return;
    if (isRestoringRef.current) return;
    const captureState = buildCurrentWorkspaceCaptureState();
    const requestSeq = changeSignalSeqRef.current + 1;
    changeSignalSeqRef.current = requestSeq;

    void runWorkspaceSignatures(captureState)
      .then(({ historySignature, autosaveSignature }) => {
        if (changeSignalSeqRef.current !== requestSeq) return;
        const latestPersistence = useWorkspacePersistenceStore.getState();
        if (!latestPersistence.workspaceHydrated) return;
        if (isRestoringRef.current) return;
        const isProcessing = useUiShellStore.getState().processing;

        if (!latestPersistence.workspaceHistoryReady) {
          latestPersistence.workspaceHistoryReady = true;
          latestPersistence.workspaceHistorySignature = historySignature;
          latestPersistence.workspaceAutosaveSignature = isProcessing
            ? null
            : autosaveSignature;
          return;
        }

        if (historySignature !== latestPersistence.workspaceHistorySignature) {
          latestPersistence.workspaceHistorySignature = historySignature;
          commitWorkspaceHistory(historySignature);
        }

        if (!desktopBridge.desktop?.workspace) {
          return;
        }

        if (!workspaceAutosaveSettings.enabled) {
          latestPersistence.workspaceAutosaveSignature = null;
          latestPersistence.workspaceAutosaveDirty = false;
          forwardWorkspaceDirtyToShell();
          return;
        }

        if (isProcessing) {
          latestPersistence.workspaceChangeVersion += 1;
          latestPersistence.workspaceAutosaveDirty = true;
          forwardWorkspaceDirtyToShell();
          return;
        }

        if (autosaveSignature !== latestPersistence.workspaceAutosaveSignature) {
          latestPersistence.workspaceChangeVersion += 1;
          latestPersistence.workspaceAutosaveSignature = autosaveSignature;
          latestPersistence.workspaceAutosaveDirty = true;
          forwardWorkspaceDirtyToShell();
          setWorkspaceStatus('idle');
          setWorkspaceStatusDetail(t('dashboard.status.workspacePendingChanges'));
        }
      })
      .catch((error: unknown) => {
        console.warn('[workspace-persistence] signature computation failed:', error);
      });
  }, [
    buildCurrentWorkspaceCaptureState,
    commitWorkspaceHistory,
    setWorkspaceStatus,
    setWorkspaceStatusDetail,
    t,
    workspaceAutosaveSettings.enabled,
    isRestoringRef,
  ]);

  useEffect(() => {
    let debounceTimer: number | null = null;
    const scheduleChangeSignal = () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        workspaceChangeSignal();
      }, CHANGE_SIGNAL_DEBOUNCE_MS);
    };

    const domainStores = WORKSPACE_PERSISTENCE_STORES.filter(
      (store) => store !== useWorkspacePersistenceStore && store !== useStatusStore,
    );
    const unsubscribesAll = subscribeWorkspaceDomainStores(
      domainStores,
      scheduleChangeSignal,
    );
    workspaceChangeSignal();
    return () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      unsubscribesAll();
    };
  }, [workspaceChangeSignal]);

  useEffect(() => {
    if (!workspaceHydrated) return;
    if (!desktopBridge.desktop?.workspace) return;
    if (!workspaceAutosaveSettings.enabled) return;

    const persistence = useWorkspacePersistenceStore.getState();
    if (persistence.workspaceAutosaveInterval !== null) {
      window.clearInterval(persistence.workspaceAutosaveInterval);
    }

    persistence.workspaceAutosaveInterval = window.setInterval(() => {
      runWorkspaceAutosaveTick(isRestoringRef.current);
    }, workspaceAutosaveSettings.intervalSeconds * 1000);

    return () => {
      const currentStore = useWorkspacePersistenceStore.getState();
      if (currentStore.workspaceAutosaveInterval !== null) {
        window.clearInterval(currentStore.workspaceAutosaveInterval);
        currentStore.workspaceAutosaveInterval = null;
      }
    };
  }, [
    processing,
    workspaceHydrated,
    workspaceAutosaveSettings.enabled,
    workspaceAutosaveSettings.intervalSeconds,
    isRestoringRef,
  ]);

  const handleWorkspaceUndo = useCallback(async () => {
    const handled = await undo();
    if (!handled) {
      setTonedStatus(t('dashboard.status.nothingToUndo'), 'warning');
      return false;
    }
    setStatusMessage(t('dashboard.status.undo'));
    return true;
  }, [setStatusMessage, setTonedStatus, undo, t]);

  const handleWorkspaceRedo = useCallback(async () => {
    const handled = await redo();
    if (!handled) {
      setTonedStatus(t('dashboard.status.nothingToRedo'), 'warning');
      return false;
    }
    setStatusMessage(t('dashboard.status.redo'));
    return true;
  }, [setStatusMessage, setTonedStatus, redo, t]);

  const handleWorkspaceManualSave = useCallback(async () => {
    const saved = await saveWorkspaceAutosave();
    if (saved) {
      setTonedStatus(t('dashboard.status.saved'), 'success');
      return true;
    }
    return false;
  }, [saveWorkspaceAutosave, setTonedStatus, t]);

  return {
    workspaceHistory,
    exportCurrentWorkspace,
    importWorkspaceFile,
    closeWorkspace,
    handleWorkspaceUndo,
    handleWorkspaceRedo,
    handleWorkspaceManualSave,
  };
}

/**
 * One autosave interval tick, module-level so tests can drive it directly.
 * The interaction gate is the LAST guard: a skip while interaction is active
 * must not touch workspaceAutosaveDirty — it stays set (the change signal set
 * it) so the next tick after release saves. Flush-on-hide, unmount-flush and
 * manual save do not go through this function.
 */
export function runWorkspaceAutosaveTick(isRestoring: boolean): void {
  const tick = useWorkspacePersistenceStore.getState();
  if (!tick.workspaceAutosaveDirty) return;
  if (useUiShellStore.getState().processing) return;
  if (isRestoring) return;
  if (tick.workspaceAutosaveSaving) return;
  if (isInteractionActive()) return;

  const tickChangeVersion = tick.workspaceChangeVersion;
  void tick.saveWorkspaceAutosaveImpl().then((saved) => {
    const current = useWorkspacePersistenceStore.getState();
    if (saved && current.workspaceChangeVersion === tickChangeVersion) {
      current.workspaceAutosaveDirty = false;
      forwardWorkspaceDirtyToShell();
    }
  });
}

const DEFAULT_CLOSE_FLUSH_TIMEOUT_MS = 2000;

/**
 * Awaits any in-flight autosave or flushes a dirty workspace before closing
 * the desktop window, bounded by `timeoutMs` so close can never deadlock.
 */
export async function flushWorkspaceBeforeClose(options?: {
  readonly timeoutMs?: number;
}): Promise<boolean> {
  if (!desktopBridge.desktop?.workspace) {
    return false;
  }
  const persistence = useWorkspacePersistenceStore.getState();
  if (!persistence.workspaceAutosaveDirty && !persistence.workspaceAutosaveSaving) {
    return false;
  }

  const savePromise =
    persistence.workspaceAutosaveSaving && persistence.workspaceInFlightSavePromise
      ? persistence.workspaceInFlightSavePromise
      : persistence.saveWorkspaceAutosaveImpl(
          persistence.latestWorkspaceCaptureState ?? buildWorkspaceCaptureState(null),
        );

  const timeoutMs = Math.max(0, options?.timeoutMs ?? DEFAULT_CLOSE_FLUSH_TIMEOUT_MS);
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<boolean>((resolve) => {
    timerId = setTimeout(() => resolve(false), timeoutMs);
  });

  try {
    return await Promise.race([
      savePromise.catch(() => false),
      timeoutPromise,
    ]);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}
