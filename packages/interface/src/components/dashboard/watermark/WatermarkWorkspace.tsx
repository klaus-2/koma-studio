import { useState, type ComponentProps } from 'react';
import { Eraser, Stamp } from 'lucide-react';
import { createFamilyComponent } from '@koma/ui/themes/family-skins';
import { useThemeStore } from '@koma/ui/stores/theme-store';
import { handleTablistArrowKeys } from '@koma/ui/utils/tablist-navigation';

import { useI18n } from '../../../i18n';
import '../dewatermark/DewatermarkWorkspace.css';
import DewatermarkWorkspace from '../dewatermark/DewatermarkWorkspace';
import WatermarkWorkspaceNoir from '../noir/WatermarkWorkspaceNoir';
import WatermarkWorkspaceClassic from './WatermarkWorkspaceClassic';

const WatermarkApplyWorkspace = createFamilyComponent(
  WatermarkWorkspaceClassic,
  WatermarkWorkspaceNoir,
);

type WatermarkWorkspaceProps = ComponentProps<typeof WatermarkWorkspaceClassic>;

export default function WatermarkWorkspace(props: WatermarkWorkspaceProps) {
  const { t } = useI18n();
  const noir = useThemeStore((s) => s.family === 'noir');
  const [subMode, setSubMode] = useState<'apply' | 'remove'>('apply');

  return (
    <div className="koma-wm-mode-shell">
      <div
        role="tablist"
        aria-label={t('dewatermark.modeSwitchAria')}
        onKeyDown={handleTablistArrowKeys}
        className={
          noir
            ? 'inline-flex items-center gap-1.5 self-start'
            : 'koma-wm-mode-bar'
        }
      >
        <button
          type="button"
          role="tab"
          aria-selected={subMode === 'apply'}
          tabIndex={subMode === 'apply' ? 0 : -1}
          disabled={props.processing}
          onClick={() => {
            if (!props.processing) setSubMode('apply');
          }}
          className={
            noir
              ? `panel-cut-sm inline-flex items-center gap-1.5 px-3 py-1.5 font-mono text-[10.5px] uppercase tracking-[0.14em] transition-all ${
                  subMode === 'apply'
                    ? 'bg-crimson font-bold text-ink'
                    : 'border border-paper/15 text-paper/60 hover:border-paper/45 hover:text-paper'
                }`
              : `koma-wm-mode-bar__btn${subMode === 'apply' ? ' koma-wm-mode-bar__btn--active' : ''}`
          }
        >
          <Stamp size={13} />
          <span>{t('dewatermark.tab.apply')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subMode === 'remove'}
          tabIndex={subMode === 'remove' ? 0 : -1}
          disabled={props.processing}
          onClick={() => {
            if (!props.processing) setSubMode('remove');
          }}
          className={
            noir
              ? `panel-cut-sm inline-flex items-center gap-1.5 px-3 py-1.5 font-mono text-[10.5px] uppercase tracking-[0.14em] transition-all ${
                  subMode === 'remove'
                    ? 'bg-azure font-bold text-ink'
                    : 'border border-paper/15 text-paper/60 hover:border-paper/45 hover:text-paper'
                }`
              : `koma-wm-mode-bar__btn${subMode === 'remove' ? ' koma-wm-mode-bar__btn--active' : ''}`
          }
        >
          <Eraser size={13} />
          <span>{t('dewatermark.tab.remove')}</span>
        </button>
      </div>

      <div className="koma-wm-mode-shell__body">
        <div hidden={subMode !== 'apply'}>
          <WatermarkApplyWorkspace
            {...props}
            toolboxHostId={subMode === 'apply' ? props.toolboxHostId : undefined}
          />
        </div>
        <div hidden={subMode !== 'remove'}>
          <DewatermarkWorkspace
            toolboxHostId={subMode === 'remove' ? props.toolboxHostId : undefined}
            images={props.images}
            outputType={props.outputType}
            outputQuality={props.outputQuality}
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
