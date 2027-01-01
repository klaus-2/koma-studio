import { useI18n } from '@/i18n';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useWorksStore } from '../stores/works-store';
import { aioPanelClasses } from './AioRightPanel.skin';
import GlossarySettingsPanel from './GlossarySettingsPanel';

export function GlossarySelector({ noir }: { noir: boolean }) {
  const { t } = useI18n();
  const classes = aioPanelClasses(noir);
  const works = useWorksStore((state) => state.works);
  const selection = useWorksStore((state) => state.glossarySelection);
  const select = useWorksStore((state) => state.setGlossarySelection);
  const busy = useUiShellStore((state) => state.processing);
  return (
    <label className="flex flex-col gap-1" data-tour="glossary-preset">
      <span className={classes.label}>{t('dashboard.aio.glossary.preset')}</span>
      <select className={classes.select} aria-label={t('dashboard.aio.glossary.preset')}
        disabled={busy} value={typeof selection === 'string' ? selection : selection.workId}
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (value === 'auto' || value === 'global') select(value);
          else if (works.some((work) => work.id === value)) select({ workId: value });
        }}>
        <option value="auto">{t('dashboard.aio.glossary.auto')}</option>
        <option value="global">{t('dashboard.aio.glossary.globalOnly')}</option>
        {works.map((work) => <option key={work.id} value={work.id}>{work.name} ({work.terms.length})</option>)}
      </select>
      <span className={classes.hint}>{t('dashboard.aio.glossary.priority')}</span>
    </label>
  );
}

export function AioGlossaryControl({ noir }: { noir: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <GlossarySelector noir={noir} />
      <details className="mt-1">
        <summary
          className={
            noir
              ? 'cursor-pointer font-mono text-[10px] uppercase tracking-[0.16em] text-paper/70 hover:text-paper'
              : 'koma-aio-hint cursor-pointer font-medium'
          }
        >
          {t('dashboard.aio.glossary.manage')}
        </summary>
        <GlossarySettingsPanel noir={noir} />
      </details>
    </>
  );
}
