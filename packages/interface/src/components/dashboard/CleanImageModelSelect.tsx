import { useI18n } from '@/i18n';
import type { AioStageOption } from '@/models/aioStageCatalog';
import { QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';

interface CleanImageModelSelectProps {
  value: string;
  options: readonly AioStageOption[];
  onSelect: (modelKey: string) => void;
  format: (option: AioStageOption) => string;
  className: string;
}

export default function CleanImageModelSelect({ value, options, onSelect, format, className }: CleanImageModelSelectProps) {
  const { t } = useI18n();
  const selected = options.some((option) => option.key === value) ? value : '';
  return (
    <>
      <select
        value={selected}
        onChange={(event) => onSelect(event.target.value)}
        className={className}
        disabled={options.length === 0}
        aria-label={t('dashboard.cleaner.clean.modelAria')}
      >
        {!selected && (
          <option value="" disabled>{t(options.length ? 'aioManual.selectValidCleanModel' : 'dashboard.cleaner.models.none')}</option>
        )}
        {options.map((option) => <option key={option.key} value={option.key}>{format(option)}</option>)}
      </select>
      {selected === QWEN_TURBO_ID && <p className="text-xs leading-relaxed opacity-80">{t('aio.model.qwenMaskHint')}</p>}
    </>
  );
}
