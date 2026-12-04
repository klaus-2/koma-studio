/**
 * Subscribes every domain store to one change callback. Owns its allocations
 * and returns a single unsubscribe-all cleanup (Doctor: the effect must own
 * every subscription it creates through one obvious cleanup path).
 */
export const subscribeWorkspaceDomainStores = (
  stores: ReadonlyArray<{ subscribe: (listener: () => void) => () => void }>,
  listener: () => void,
): (() => void) => {
  const unsubscribes = stores.map((store) => store.subscribe(listener));
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
};

/**
 * Workspace capture state — builds the DashboardWorkspaceCaptureState snapshot
 * from every domain store (the change-signal of the history/autosave
 * interlock), the object-URL release helper and the capture-state mirror
 * effect.
 *
 * The builder lives in workspace-persistence.registry.ts and reads every
 * domain store plus the auth user id. Restores apply the document first and
 * then re-capture through this same builder, so there is no second field
 * list to keep in sync.
 *
 * The capture deps are DELIBERATE (they are the change-signal of the
 * history/autosave interlock — see the entry file) even where the body reads
 * `getState()` instead.
 */
import { useCallback } from 'react';
import type { AuthUser } from '../../../contexts/AuthContext';
import type { DashboardWorkspaceCaptureState } from '../../../workspace/dashboardWorkspace';
import { buildWorkspaceCaptureState } from './workspace-persistence.registry';
import { revokeLoadedImageUrls } from '../../../utils/imagePerformance';
import { resolveUtilityWorkspaceSnapshots } from './utility-workspaces';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useExportStore } from '../stores/export-store';

interface UseWorkspaceCaptureStateArgs {
  authUser: AuthUser | null;
}

export function useWorkspaceCaptureState({
  authUser,
}: UseWorkspaceCaptureStateArgs) {
  const releaseWorkspaceObjectUrls = useCallback(() => {
    revokeLoadedImageUrls(useImageCollectionStore.getState().images);
    useExportStore.getState().downloadItems.forEach((item) => {
      URL.revokeObjectURL(item.previewUrl);
    });
    resolveUtilityWorkspaceSnapshots(
      useImageCollectionStore.getState().activeId,
    ).currentWatermarkWorkspaceState.results.forEach((item) => {
      URL.revokeObjectURL(item.previewUrl);
    });
  }, []);

  const buildCurrentWorkspaceCaptureState = useCallback(
    (): DashboardWorkspaceCaptureState =>
      buildWorkspaceCaptureState(authUser?.id ?? null),
    [authUser?.id],
  );

  return {
    releaseWorkspaceObjectUrls,
    buildCurrentWorkspaceCaptureState,
  };
}
