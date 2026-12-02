import { useState } from 'react';
import { Palette } from 'lucide-react';
import { useI18n } from '../../../i18n';
import type { ColorizerBackendId, ColorizerPanelProps } from './ColorizerPanelClassic';

export default function ColorizerPanelNoir({
  onRunColorize,
  busy = false,
}: ColorizerPanelProps) {
  const { t } = useI18n();
  const [backend, setBackend] = useState<ColorizerBackendId>('inknhue');
  const [saturation, setSaturation] = useState(1.0);
  const [useHistory, setUseHistory] = useState(true);

  return (
    <div className="panel-cut flex flex-col gap-2.5 border border-paper/15 bg-ink/70 p-3 font-mono text-xs text-paper">
      <div className="flex items-center gap-2 font-bold uppercase tracking-wider text-paper">
        <Palette size={14} className="text-crimson" aria-hidden="true" />
        <span>{t('dashboard.colorizer.title')}</span>
      </div>
      <label className="flex flex-col gap-1 text-[10px] text-paper/75">
        <span>{t('dashboard.colorizer.backendLabel')}</span>
        <select
          value={backend}
          onChange={(e) => setBackend(e.target.value as ColorizerBackendId)}
          className="border border-paper/15 bg-ink px-2 py-1 text-xs text-paper"
        >
          <option value="inknhue">InkNHue (Apache-2.0)</option>
          <option value="flux2_lora">FLUX.2-klein-9B LoRA</option>
          <option value="api">External API</option>
        </select>
      </label>
      <label className="flex items-center justify-between gap-2 text-[10px] text-paper/75">
        <span>{t('dashboard.colorizer.saturation')}</span>
        <input
          type="range"
          min={0.2}
          max={2.0}
          step={0.1}
          value={saturation}
          onChange={(e) => setSaturation(Number(e.target.value))}
          className="w-24 accent-crimson"
        />
      </label>
      <label className="flex items-center gap-1.5 text-[11px] text-paper/80">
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
        className="panel-cut-sm border border-crimson/50 bg-crimson/20 px-3 py-1.5 font-bold uppercase text-crimson hover:bg-crimson hover:text-ink disabled:opacity-40"
      >
        {t('dashboard.colorizer.run')}
      </button>
    </div>
  );
}
