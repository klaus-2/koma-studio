import { useCallback } from 'react';

import { getModeLabels } from '../../../constants/dashboard.constants';
import { useI18n } from '../../../i18n';
import type { ToolMode } from '../../../types/dashboard.types';
import { useStatusStore } from '../stores/status-store';
import { useUiShellStore } from '../stores/ui-shell-store';

type ModeChangeHandler = (newMode: ToolMode) => void;

export function useOpenDewatermarkStage(
  handleModeChange: ModeChangeHandler,
): () => void {
  return useCallback(() => {
    const shell = useUiShellStore.getState();
    const previousReturnMode = shell.dewatermarkReturnMode;
    if (shell.mode !== 'watermark') {
      shell.setDewatermarkReturnMode(shell.mode);
    }
    handleModeChange('watermark');
    if (useUiShellStore.getState().mode !== 'watermark') {
      useUiShellStore.getState().setDewatermarkReturnMode(previousReturnMode);
      return;
    }
    useUiShellStore.getState().setWatermarkSubMode('remove');
  }, [handleModeChange]);
}

export function useReturnFromDewatermarkStage(
  handleModeChange: ModeChangeHandler,
): (count: number) => void {
  const { t } = useI18n();
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);

  return useCallback(
    (count: number) => {
      const returnMode = useUiShellStore.getState().dewatermarkReturnMode;
      if (returnMode === 'aio') useUiShellStore.getState().setDewatermarkBeforeAio(false);
      if (returnMode === null) return;
      handleModeChange(returnMode);
      if (useUiShellStore.getState().mode !== returnMode) return;
      useUiShellStore.getState().setDewatermarkReturnMode(null);
      setStatusMessage(
        t('dewatermark.status.returned', {
          count,
          mode: getModeLabels(t)[returnMode],
        }),
      );
    },
    [handleModeChange, setStatusMessage, t],
  );
}
