import { Sliders } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useLlmSettingsPersistence } from '../dashboard/hooks/llm-providers';
import GlossarySettingsPanel from '../dashboard/sections/GlossarySettingsPanel';
import { useWorksPersistence } from '../dashboard/stores/works-store';
import { Sec } from './noir/primitives';

export function GlossaryLibrary({ noir }: { noir: boolean }) {
  const { t } = useI18n();
  useWorksPersistence();
  useLlmSettingsPersistence();
  if (noir) {
    return (
      <Sec icon={<Sliders size={14} />} title={t('dashboard.aio.glossary.manage')}>
        <GlossarySettingsPanel noir />
      </Sec>
    );
  }
  return (
    <section className="koma-preset-sec">
      <div className="koma-preset-sec__head">
        <h3 className="koma-preset-sec__title">{t('dashboard.aio.glossary.manage')}</h3>
      </div>
      <GlossarySettingsPanel noir={false} />
    </section>
  );
}
