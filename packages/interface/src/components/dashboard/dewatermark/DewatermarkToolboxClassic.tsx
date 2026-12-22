import { Eraser, RefreshCw, ScanSearch, Sliders, SquareDashed, Wand2, X } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { DewatermarkController } from './useDewatermarkController';

interface DewatermarkToolboxClassicProps {
  imagesCount: number;
  processing: boolean;
  controller: DewatermarkController;
}

export default function DewatermarkToolboxClassic({
  imagesCount,
  processing,
  controller,
}: DewatermarkToolboxClassicProps) {
  const { t } = useI18n();
  const {
    selectedSampleIds,
    selectAllSamples,
    roi,
    setRoi,
    alignment,
    setAlignment,
    searchRadius,
    setSearchRadius,
    maxAlpha,
    setMaxAlpha,
    neutralColor,
    setNeutralColor,
    applySettings,
    setApplySettings,
    estimate,
    estimating,
    errorMessage,
    handleEstimate,
    handleApplyBatch,
    handleCancel,
    handleResetTemplate,
  } = controller;

  const busy = estimating || processing;

  return (
    <div className="koma-wm-toolbox">
      <div className="koma-wm-header">
        <div className="koma-wm-header__title-group">
          <span className="koma-wm-header__eyebrow">{t('watermark.header.eyebrow')}</span>
          <h2 className="koma-wm-header__title">{t('dewatermark.title')}</h2>
        </div>
        <span className="koma-wm-header__badge">
          <Eraser size={10} /> {t('dewatermark.badge')}
        </span>
      </div>

      {errorMessage ? (
        <div role="alert" className="koma-dw-error">
          {errorMessage}
        </div>
      ) : null}

      <section className="koma-wm-section">
        <div className="koma-wm-section__head">
          <span>
            <ScanSearch size={12} /> {t('dewatermark.section.samples')}
          </span>
          <button
            type="button"
            className="koma-wm-link-btn"
            onClick={selectAllSamples}
            disabled={imagesCount === 0}
          >
            {t('dewatermark.samples.selectAll')}
          </button>
        </div>

        <p className="text-xs opacity-75">
          {t('dewatermark.samples.summary', {
            selected: selectedSampleIds.length,
            total: imagesCount,
          })}
        </p>

        <div className="koma-wm-field">
          <label htmlFor="dw-align-classic">{t('dewatermark.alignment.label')}</label>
          <select
            id="dw-align-classic"
            value={alignment}
            onChange={(e) =>
              setAlignment(e.target.value === 'auto_shift' ? 'auto_shift' : 'fixed')
            }
          >
            <option value="fixed">{t('dewatermark.alignment.fixed')}</option>
            <option value="auto_shift">{t('dewatermark.alignment.autoShift')}</option>
          </select>
        </div>

        {alignment === 'auto_shift' ? (
          <div className="koma-wm-field">
            <label htmlFor="dw-radius-classic">
              {t('dewatermark.searchRadius')} ({searchRadius}px)
            </label>
            <input
              id="dw-radius-classic"
              type="range"
              min={16}
              max={160}
              step={4}
              value={searchRadius}
              onChange={(e) => setSearchRadius(Number(e.target.value))}
            />
          </div>
        ) : null}

        <div className="koma-wm-field">
          <label htmlFor="dw-max-alpha-classic">
            {t('dewatermark.maxAlpha')} ({Math.round(maxAlpha * 100)}%)
          </label>
          <input
            id="dw-max-alpha-classic"
            type="range"
            min={0.25}
            max={0.88}
            step={0.02}
            value={maxAlpha}
            onChange={(e) => setMaxAlpha(Number(e.target.value))}
          />
        </div>

        <label className="koma-wm-checkbox">
          <input
            type="checkbox"
            checked={neutralColor}
            onChange={(e) => setNeutralColor(e.target.checked)}
          />
          <span>{t('dewatermark.neutralColor')}</span>
        </label>

        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1 opacity-80">
            <SquareDashed size={12} />
            {roi
              ? t('dewatermark.roi.selected', {
                  x: roi.x,
                  y: roi.y,
                  w: roi.width,
                  h: roi.height,
                })
              : t('dewatermark.roi.auto')}
          </span>
          {roi ? (
            <button type="button" className="koma-wm-link-btn" onClick={() => setRoi(null)}>
              <X size={11} /> {t('dewatermark.roi.clear')}
            </button>
          ) : null}
        </div>

        <button
          type="button"
          className="koma-btn koma-btn--primary w-full"
          disabled={busy || selectedSampleIds.length < 2}
          onClick={() => void handleEstimate()}
        >
          <Wand2 size={14} />
          {estimating ? t('dewatermark.action.estimating') : t('dewatermark.action.estimate')}
        </button>
      </section>

      {estimate ? (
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

          <div className="koma-dw-stats">
            <div className="koma-dw-stat">
              <span className="opacity-65">{t('dewatermark.stats.confidence')}</span>
              <strong>{Math.round(estimate.confidence * 100)}%</strong>
            </div>
            <div className="koma-dw-stat">
              <span className="opacity-65">{t('dewatermark.stats.opacity')}</span>
              <strong>{Math.round(estimate.meanAlpha * 100)}%</strong>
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
              {t('dewatermark.restore.strength')} ({Math.round(applySettings.strength * 100)}%)
            </label>
            <input
              id="dw-strength-classic"
              type="range"
              min={0.2}
              max={1.3}
              step={0.05}
              value={applySettings.strength}
              onChange={(e) =>
                setApplySettings((prev) => ({ ...prev, strength: Number(e.target.value) }))
              }
            />
          </div>

          <div className="koma-wm-field">
            <label htmlFor="dw-threshold-classic">
              {t('dewatermark.restore.threshold')} ({Math.round(applySettings.alphaThreshold * 100)}%)
            </label>
            <input
              id="dw-threshold-classic"
              type="range"
              min={0.01}
              max={0.25}
              step={0.01}
              value={applySettings.alphaThreshold}
              onChange={(e) =>
                setApplySettings((prev) => ({ ...prev, alphaThreshold: Number(e.target.value) }))
              }
            />
          </div>

          <div className="koma-wm-field">
            <label htmlFor="dw-dehalo-classic">
              {t('dewatermark.restore.dehalo')} ({Math.round(applySettings.dehalo * 100)}%)
            </label>
            <input
              id="dw-dehalo-classic"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={applySettings.dehalo}
              onChange={(e) =>
                setApplySettings((prev) => ({ ...prev, dehalo: Number(e.target.value) }))
              }
            />
          </div>

          <label className="koma-wm-checkbox">
            <input
              type="checkbox"
              checked={applySettings.autoAlign}
              onChange={(e) =>
                setApplySettings((prev) => ({ ...prev, autoAlign: e.target.checked }))
              }
            />
            <span>{t('dewatermark.restore.autoAlign')}</span>
          </label>
        </section>
      ) : null}

      <div className="flex gap-2">
        <button
          type="button"
          className="koma-btn koma-btn--primary flex-1"
          disabled={!estimate || busy || imagesCount === 0}
          onClick={() => void handleApplyBatch()}
        >
          <Eraser size={14} />
          {processing ? t('watermark.action.applying') : t('dewatermark.action.applyAll')}
        </button>
        {busy ? (
          <button type="button" className="koma-btn" onClick={handleCancel}>
            {t('watermark.action.cancel')}
          </button>
        ) : null}
      </div>
    </div>
  );
}
