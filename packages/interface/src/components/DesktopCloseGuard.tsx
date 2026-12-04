import type { JSX } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { desktopBridge } from '@/lib/desktop-bridge';
import {
  setCloseGuardConsumer,
  type DesktopCloseGuardRequest,
} from '@/pages/dashboard/lib/desktop-close-guard';
import { flushWorkspaceBeforeClose } from '@/pages/dashboard/hooks/workspace-persistence';
import { useWorkspacePersistenceStore } from '@/pages/dashboard/stores/workspace-persistence-store';
import CloseGuardModal from './CloseGuardModal';

export function DesktopCloseGuard(): JSX.Element {
  const [request, setRequest] = useState<DesktopCloseGuardRequest | null>(null);

  useEffect(() => {
    setCloseGuardConsumer((next) => setRequest(next));
    return () => setCloseGuardConsumer(null);
  }, []);

  const closeAnyway = useCallback(() => {
    const activeRequest = request;
    setRequest(null);
    const bridge = desktopBridge.desktop;
    const triggerForceClose = () => {
      bridge
        ?.windowState?.closeForce()
        .catch((error: unknown) => {
          bridge
            .sessionLog({
              level: 'warn',
              source: 'renderer',
              message: `close force failed: ${error instanceof Error ? error.message : String(error)}`,
            })
            .catch(() => undefined);
        });
    };

    const persistence = useWorkspacePersistenceStore.getState();
    const shouldFlush =
      Boolean(activeRequest?.hasUnsavedWork) &&
      Boolean(bridge?.workspace) &&
      (persistence.workspaceAutosaveDirty || persistence.workspaceAutosaveSaving);

    if (!shouldFlush) {
      triggerForceClose();
      return;
    }

    void flushWorkspaceBeforeClose({ timeoutMs: 2000 })
      .catch(() => false)
      .finally(triggerForceClose);
  }, [request]);

  const cancel = useCallback(() => setRequest(null), []);

  return (
    <CloseGuardModal
      open={request !== null}
      onCloseAnyway={closeAnyway}
      onCancel={cancel}
    />
  );
}

export default DesktopCloseGuard;
