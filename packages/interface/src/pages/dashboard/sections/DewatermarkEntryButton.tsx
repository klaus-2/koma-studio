import { Eraser } from 'lucide-react';
import { useThemeStore } from '@koma/ui/stores/theme-store';

import { useI18n } from '../../../i18n';
import { AioSection } from '../../AioSection';
import { useDashboardShellActions } from '../context/DashboardActionsContext';
import { useOpenDewatermarkStage } from '../hooks/useOpenDewatermarkStage';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { AioChecklistOption, aioPanelClasses } from './AioRightPanel.skin';

export default function DewatermarkEntryButton() {
  const { t } = useI18n();
  const noir = useThemeStore((s) => s.family === 'noir');
  const skin = aioPanelClasses(noir);
  const pageCount = useImageCollectionStore((state) => state.images.length);
  const autoMode = useUiShellStore((state) => state.subMode === 'auto');
  const enabled = useUiShellStore((state) => state.dewatermarkBeforeAio);
  const setEnabled = useUiShellStore((state) => state.setDewatermarkBeforeAio);
  const processing = useUiShellStore((state) => state.processing);
  const { handleModeChange } = useDashboardShellActions();
  const openDewatermarkStage = useOpenDewatermarkStage(handleModeChange);

  const empty = pageCount === 0;

  return (
    <AioSection icon={Eraser} title={t('dewatermark.entry.removeFirst')} data-tour="aio-dewatermark">
      {autoMode && (
        <>
          <AioChecklistOption
            noir={noir}
            checked={!empty && enabled}
            label={t('dewatermark.entry.auto')}
            disabled={processing || empty || (pageCount < 2 && !enabled)}
            onChange={setEnabled}
          />
          {!empty && <p className={skin.hint}>{t('dewatermark.entry.hint')}</p>}
        </>
      )}
      {empty && <p className={skin.hint}>{t('dewatermark.entry.load')}</p>}
      <button
        type="button"
        className={skin.primaryFullButton}
        title={t('dewatermark.entry.removeFirstHint')}
        disabled={processing || empty}
        onClick={openDewatermarkStage}
      >
        {t('dewatermark.entry.manual')}
      </button>
    </AioSection>
  );
}
