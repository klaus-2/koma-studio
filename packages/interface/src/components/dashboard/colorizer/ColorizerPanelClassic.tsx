import { useState } from 'react';
import { Palette } from 'lucide-react';
import { useI18n } from '../../../i18n';

export type ColorizerBackendId = 'inknhue' | 'flux2_lora' | 'api';

export interface ColorizerPanelProps {
  onRunColorize: (options: {
    readonly backend: ColorizerBackendId;
    readonly saturation: number;
    readonly useHistory: boolean;
  }) => void;
  busy?: boolean;
}

export function ColorizerPanelClassic({
  onRunColorize,
  busy = false,
}: ColorizerPanelProps) {
  const { t } = useI18n();
  const [backend, setBackend] = useState<ColorizerBackendId>('inknhue');
  const [saturation, setSaturation] = useState(1.0);
  const [useHistory, setUseHistory] = useState(true);

  return (
    <div className="flex flex-col gap-2 rounded border border-current/15 p-3 text-xs">
      <div className="flex items-center gap-1.5 font-semibold">
        <Palette size={14} aria-hidden="true" />
        <span>{t('dashboard.colorizer.title')}</span>
      </div>
      <label className="flex flex-col gap-1">
        <span>{t('dashboard.colorizer.backendLabel')}</span>
        <select
          value={backend}
          onChange={(e) => setBackend(e.target.value as ColorizerBackendId)}
          className="rounded border border-current/20 px-2 py-1"
        >
          <option value="inknhue">InkNHue (Apache-2.0)</option>
          <option value="flux2_lora">FLUX.2-klein-9B LoRA</option>
          <option value="api">External API</option>
        </select>
      </label>
      <label className="flex items-center justify-between gap-2">
        <span>{t('dashboard.colorizer.saturation')}</span>
        <input
          type="range"
          min={0.2}
          max={2.0}
          step={0.1}
          value={saturation}
          onChange={(e) => setSaturation(Number(e.target.value))}
        />
      </label>
      <label className="flex items-center gap-1.5">
        <input
          type="checkbox"
          checked={useHistory}
          onChange={(e) => setUseHistory(e.target.checked)}
        />
        <span>{t('dashboard.colorizer.useHistory')}</span>
      </label>
      <button
        type="button"
        disabled={busy}
        onClick={() => onRunColorize({ backend, saturation, useHistory })}
        className="rounded border border-current/25 px-3 py-1 font-medium"
      >
        {t('dashboard.colorizer.run')}
      </button>
    </div>
  );
}
