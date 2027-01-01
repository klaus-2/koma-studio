import { memo } from 'react';

import { useI18n } from '@/i18n';
import { clampLlmRequestSettings } from '@/utils/customLlm';
import { useLlmProvidersStore } from '../stores/llm-providers-store';
import { AioGlossaryEditor } from './AioGlossaryEditor';
import { WorkGlossaryEditor } from './WorkGlossaryEditor';

interface GlossarySettingsPanelProps {
  noir: boolean;
}

export default memo(function GlossarySettingsPanel({
  noir,
}: GlossarySettingsPanelProps) {
  const { t } = useI18n();
  const glossary = useLlmProvidersStore((s) => s.llmSettings.glossary);
  const setLlmSettings = useLlmProvidersStore((s) => s.setLlmSettings);

  return (
    <div className="koma-aio-translation-extras" data-tour="glossary-library">
      <p className={noir ? 'font-mono text-[9px] leading-relaxed text-paper-dim' : 'koma-aio-hint'}>
        {t('dashboard.aio.glossary.enforceHelp')}
      </p>
      <AioGlossaryEditor
        noir={noir}
        glossary={glossary}
        onChange={(next) =>
          setLlmSettings((prev) =>
            clampLlmRequestSettings({ ...prev, glossary: next }),
          )
        }
      />
      <WorkGlossaryEditor noir={noir} />
    </div>
  );
});
