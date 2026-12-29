import { AlertTriangle, RefreshCw, Sliders } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { InfoNote, NoirSection, NoirSlider, NoirToggle, ToolBtn } from '../../noir-panels/NoirPrimitives';
import type { DewatermarkController, DewatermarkEstimateResult } from './dewatermarkTypes';
import { matchScorePercent, type DewatermarkSkin } from './dewatermarkToolboxModel';

interface DewatermarkRestorePanelProps {
  variant: DewatermarkSkin;
  estimate: DewatermarkEstimateResult;
  controller: DewatermarkController;
}

export default function DewatermarkRestorePanel(props: DewatermarkRestorePanelProps) {
  const { t } = useI18n();
  const { strength, alphaThreshold } = props.controller.restoreSettings;
  return (
    <>
      {(strength > 1 || alphaThreshold > 0.03) && (
        <p role="status" className="text-[11px] leading-relaxed text-amber-400">{t('dewatermark.restore.tuningHint')}</p>
      )}
      {props.variant === 'noir' ? <RestoreNoir {...props} /> : <RestoreClassic {...props} />}
    </>
  );
}

function RestoreClassic({ estimate, controller }: DewatermarkRestorePanelProps) {
  const { t } = useI18n();
  const { restoreSettings, setRestoreSettings, handleResetTemplate } = controller;

  return (
    <section className="koma-wm-section">
      <div className="koma-wm-section__head">
        <span>
          <Sliders size={12} /> {t('dewatermark.section.restore')}
        </span>
        <button type="button" className="koma-wm-link-btn" onClick={handleResetTemplate}>
          <RefreshCw size={11} /> {t('dewatermark.action.reset')}
        </button>
      </div>

      {estimate.warnings.includes('low_sample_count') ? (
        <div className="koma-dw-warn">{t('dewatermark.warning.lowSampleCount')}</div>
      ) : null}
      {estimate.skippedPages.length > 0 ? (
        <div className="koma-dw-warn">
          {t('dewatermark.warning.pagesSkipped', { count: estimate.skippedPages.length })}
        </div>
      ) : null}

      <div className="koma-dw-stats">
        <div className="koma-dw-stat">
          <span className="opacity-65">{t('dewatermark.stats.confidence')}</span>
          <strong>{matchScorePercent(estimate.confidence)}%</strong>
        </div>
        <div className="koma-dw-stat">
          <span className="opacity-65">{t('dewatermark.stats.opacity')}</span>
          <strong>{matchScorePercent(estimate.meanAlpha)}%</strong>
        </div>
        <div className="koma-dw-stat">
          <span className="opacity-65">{t('dewatermark.stats.samples')}</span>
          <strong>{estimate.sampleCount}</strong>
        </div>
      </div>

      <div className="koma-dw-matte-row">
        <div className="koma-dw-matte-card">
          <span className="text-[10px] opacity-75">{t('dewatermark.preview.alphaMatte')}</span>
          <img src={estimate.alphaPreviewDataUrl} alt={t('dewatermark.preview.alphaMatte')} />
        </div>
        <div className="koma-dw-matte-card">
          <span className="text-[10px] opacity-75">{t('dewatermark.preview.colorMatte')}</span>
          <img src={estimate.colorPreviewDataUrl} alt={t('dewatermark.preview.colorMatte')} />
        </div>
      </div>

      <div className="koma-wm-field">
        <label htmlFor="dw-strength-classic">
          {t('dewatermark.restore.strength')} ({matchScorePercent(restoreSettings.strength)}%)
        </label>
        <input
          id="dw-strength-classic"
          type="range"
          min={0.2}
          max={1.3}
          step={0.05}
          value={restoreSettings.strength}
          onChange={(event) =>
            setRestoreSettings((prev) => ({ ...prev, strength: Number(event.target.value) }))
          }
        />
      </div>

      <div className="koma-wm-field">
        <label htmlFor="dw-threshold-classic">
          {t('dewatermark.restore.threshold')} ({matchScorePercent(restoreSettings.alphaThreshold)}%)
        </label>
        <input
          id="dw-threshold-classic"
          type="range"
          min={0.01}
          max={0.25}
          step={0.01}
          value={restoreSettings.alphaThreshold}
          onChange={(event) =>
            setRestoreSettings((prev) => ({ ...prev, alphaThreshold: Number(event.target.value) }))
          }
        />
      </div>

      <div className="koma-wm-field">
        <label htmlFor="dw-dehalo-classic">
          {t('dewatermark.restore.dehalo')} ({matchScorePercent(restoreSettings.dehalo)}%)
        </label>
        <input
          id="dw-dehalo-classic"
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={restoreSettings.dehalo}
          onChange={(event) =>
            setRestoreSettings((prev) => ({ ...prev, dehalo: Number(event.target.value) }))
          }
        />
      </div>

      <label className="koma-wm-checkbox">
        <input
          type="checkbox"
          checked={restoreSettings.fillOpaque}
          onChange={(event) =>
            setRestoreSettings((prev) => ({ ...prev, fillOpaque: event.target.checked }))
          }
        />
        <span>{t('dewatermark.fillOpaque')}</span>
      </label>
      <p className="text-[11px] opacity-70">{t('dewatermark.fillOpaqueHint')}</p>
    </section>
  );
}

function RestoreNoir({ estimate, controller }: DewatermarkRestorePanelProps) {
  const { t } = useI18n();
  const { restoreSettings, setRestoreSettings, handleResetTemplate } = controller;

  return (
    <NoirSection no="02" icon={Sliders} title={t('dewatermark.section.restore')}>
      {estimate.warnings.includes('low_sample_count') ? (
        <InfoNote tone="gold" icon={AlertTriangle}>
          {t('dewatermark.warning.lowSampleCount')}
        </InfoNote>
      ) : null}
      {estimate.skippedPages.length > 0 ? (
        <InfoNote tone="gold" icon={AlertTriangle}>
          {t('dewatermark.warning.pagesSkipped', { count: estimate.skippedPages.length })}
        </InfoNote>
      ) : null}

      <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px]">
        <div className="panel-cut-sm border border-paper/12 bg-ink/70 p-2">
          <div className="text-paper/50">{t('dewatermark.stats.confidence')}</div>
          <div className="text-xs font-bold text-mint">{matchScorePercent(estimate.confidence)}%</div>
        </div>
        <div className="panel-cut-sm border border-paper/12 bg-ink/70 p-2">
          <div className="text-paper/50">{t('dewatermark.stats.opacity')}</div>
          <div className="text-xs font-bold text-azure">{matchScorePercent(estimate.meanAlpha)}%</div>
        </div>
        <div className="panel-cut-sm border border-paper/12 bg-ink/70 p-2">
          <div className="text-paper/50">{t('dewatermark.stats.samples')}</div>
          <div className="text-xs font-bold text-paper">{estimate.sampleCount}</div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="panel-cut-sm flex flex-col gap-1 border border-paper/12 bg-ink/80 p-1.5">
          <span className="font-mono text-[9.5px] uppercase text-paper/60">
            {t('dewatermark.preview.alphaMatte')}
          </span>
          <img
            src={estimate.alphaPreviewDataUrl}
            alt={t('dewatermark.preview.alphaMatte')}
            className="max-h-[72px] w-full object-contain"
          />
        </div>
        <div className="panel-cut-sm flex flex-col gap-1 border border-paper/12 bg-ink/80 p-1.5">
          <span className="font-mono text-[9.5px] uppercase text-paper/60">
            {t('dewatermark.preview.colorMatte')}
          </span>
          <img
            src={estimate.colorPreviewDataUrl}
            alt={t('dewatermark.preview.colorMatte')}
            className="max-h-[72px] w-full object-contain"
          />
        </div>
      </div>

      <NoirSlider
        label={t('dewatermark.restore.strength')}
        display={`${matchScorePercent(restoreSettings.strength)}%`}
        min={0.2}
        max={1.3}
        step={0.05}
        value={restoreSettings.strength}
        onChange={(value) => setRestoreSettings((prev) => ({ ...prev, strength: value }))}
      />
      <NoirSlider
        label={t('dewatermark.restore.threshold')}
        display={`${matchScorePercent(restoreSettings.alphaThreshold)}%`}
        min={0.01}
        max={0.25}
        step={0.01}
        value={restoreSettings.alphaThreshold}
        onChange={(value) => setRestoreSettings((prev) => ({ ...prev, alphaThreshold: value }))}
      />
      <NoirSlider
        label={t('dewatermark.restore.dehalo')}
        display={`${matchScorePercent(restoreSettings.dehalo)}%`}
        min={0}
        max={1}
        step={0.05}
        value={restoreSettings.dehalo}
        onChange={(value) => setRestoreSettings((prev) => ({ ...prev, dehalo: value }))}
      />

      <NoirToggle
        checked={restoreSettings.fillOpaque}
        onChange={(checked) => setRestoreSettings((prev) => ({ ...prev, fillOpaque: checked }))}
      >
        {t('dewatermark.fillOpaque')}
      </NoirToggle>
      <p className="font-mono text-[10px] leading-relaxed text-paper/55">
        {t('dewatermark.fillOpaqueHint')}
      </p>

      <ToolBtn onClick={handleResetTemplate}>
        <RefreshCw size={11} /> {t('dewatermark.action.reset')}
      </ToolBtn>
    </NoirSection>
  );
}
