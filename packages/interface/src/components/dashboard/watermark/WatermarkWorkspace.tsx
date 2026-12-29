import type { ComponentProps } from 'react';
import { Eraser, Stamp } from 'lucide-react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import { useThemeStore } from '@koma/ui/stores/theme-store';
import { handleTablistArrowKeys } from '@koma/ui/utils/tablist-navigation';

import { useI18n } from '../../../i18n';
import { useDashboardShellActions } from '../../../pages/dashboard/context/DashboardActionsContext';
import { useReturnFromDewatermarkStage } from '../../../pages/dashboard/hooks/useOpenDewatermarkStage';
import { useUiShellStore } from '../../../pages/dashboard/stores/ui-shell-store';
import '../dewatermark/DewatermarkWorkspace.css';
import DewatermarkWorkspace from '../dewatermark/DewatermarkWorkspace';
import WatermarkWorkspaceNoir from '../noir/WatermarkWorkspaceNoir';
import WatermarkWorkspaceClassic from './WatermarkWorkspaceClassic';

const WatermarkApplyWorkspace = createFamilyComponent(
  WatermarkWorkspaceClassic,
  WatermarkWorkspaceNoir,
);

type WatermarkWorkspaceProps = ComponentProps<typeof WatermarkWorkspaceClassic>;

const MODES = [
  { value: 'apply', label: 'dewatermark.tab.apply', icon: Stamp, accent: 'bg-crimson' },
  { value: 'remove', label: 'dewatermark.tab.remove', icon: Eraser, accent: 'bg-azure' },
] as const;

function WatermarkModeTabs({ processing }: Pick<WatermarkWorkspaceProps, 'processing'>) {
  const { t } = useI18n();
  const noir = useThemeStore((state) => state.family === 'noir');
  const subMode = useUiShellStore((state) => state.watermarkSubMode);
  const setSubMode = useUiShellStore((state) => state.setWatermarkSubMode);

  return (
    <div
      role="tablist"
      aria-label={t('dewatermark.modeSwitchAria')}
      onKeyDown={handleTablistArrowKeys}
      className={noir ? 'inline-flex items-center gap-1.5 self-start' : 'koma-wm-mode-bar'}
    >
      {MODES.map(({ value, label, icon: Icon, accent }) => {
        const active = value === subMode;
        const color = active ? accent + ' font-bold text-ink' : 'border border-paper/15 text-paper/60 hover:border-paper/45 hover:text-paper';
        return (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={processing}
            onClick={() => setSubMode(value)}
            className={noir
              ? 'panel-cut-sm inline-flex items-center gap-1.5 px-3 py-1.5 font-mono text-[10.5px] uppercase tracking-[0.14em] transition-all ' + color
              : 'koma-wm-mode-bar__btn' + (active ? ' koma-wm-mode-bar__btn--active' : '')}
          >
            <Icon size={13} />
            <span>{t(label)}</span>
          </button>
        );
      })}
    </div>
  );
}

export default function WatermarkWorkspace(props: WatermarkWorkspaceProps) {
  const subMode = useUiShellStore((state) => state.watermarkSubMode);
  const beforeAio = useUiShellStore((state) => state.dewatermarkReturnMode === 'aio');
  const removalSettings = beforeAio
    ? { initialAlignment: 'manual', outputType: 'image/png', outputQuality: 1 } as const
    : { outputType: props.outputType, outputQuality: props.outputQuality };
  const { handleModeChange } = useDashboardShellActions();
  const onSentToWorkspace = useReturnFromDewatermarkStage(handleModeChange);

  return (
    <div className="koma-wm-mode-shell">
      <WatermarkModeTabs processing={props.processing} />

      <div className="koma-wm-mode-shell__body">
        <div hidden={subMode !== 'apply'}>
          <WatermarkApplyWorkspace
            {...props}
            toolboxHostId={subMode === 'apply' ? props.toolboxHostId : undefined}
          />
        </div>
        <div hidden={subMode !== 'remove'}>
          <DewatermarkWorkspace
            onSentToWorkspace={onSentToWorkspace}
            toolboxHostId={subMode === 'remove' ? props.toolboxHostId : undefined}
            images={props.images}
            {...removalSettings}
            processing={props.processing}
            progress={props.progress}
            setProcessing={props.setProcessing}
            setProgress={props.setProgress}
            setStatusMessage={props.setStatusMessage}
            ensureVerifiedEmailOrNotify={props.ensureVerifiedEmailOrNotify}
            registerDownloads={props.registerDownloads}
            recordProcessedPages={props.recordProcessedPages}
            triggerBlobDownload={props.triggerBlobDownload}
          />
        </div>
      </div>
    </div>
  );
}
