import {
  AlertTriangle,
  Eraser,
  RefreshCw,
  ScanSearch,
  Sliders,
  SquareDashed,
  Wand2,
  X,
} from 'lucide-react';

import { useI18n } from '../../../i18n';
import {
  InfoNote,
  NoirField,
  NoirSection,
  NoirSelect,
  NoirSlider,
  NoirToggle,
  Stamp,
  ToolBtn,
} from '../../noir-panels/NoirPrimitives';
import type { DewatermarkController } from '../dewatermark/useDewatermarkController';

interface DewatermarkToolboxNoirProps {
  imagesCount: number;
  processing: boolean;
  controller: DewatermarkController;
}

export default function DewatermarkToolboxNoir({
  imagesCount,
  processing,
  controller,
}: DewatermarkToolboxNoirProps) {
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
    <div className="koma-noir-scrollbar flex h-full flex-col gap-3 overflow-y-auto p-3">
      <div className="flex items-center justify-between gap-2 border-b border-paper/10 pb-2.5">
        <div>
          <span className="kicker">{t('watermark.header.eyebrow')}</span>
          <h2 className="font-heading text-sm font-bold uppercase tracking-wider text-paper">
            {t('dewatermark.title')}
          </h2>
        </div>
        <Stamp tone="azure">{t('dewatermark.badge')}</Stamp>
      </div>

      {errorMessage ? (
        <InfoNote tone="crimson" icon={AlertTriangle} role="alert">
          {errorMessage}
        </InfoNote>
      ) : null}

      <NoirSection no="01" icon={ScanSearch} title={t('dewatermark.section.samples')}>
        <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-paper/70">
          <span>
            {t('dewatermark.samples.summary', {
              selected: selectedSampleIds.length,
              total: imagesCount,
            })}
          </span>
          <ToolBtn onClick={selectAllSamples} disabled={imagesCount === 0}>
            {t('dewatermark.samples.selectAll')}
          </ToolBtn>
        </div>

        <NoirField label={t('dewatermark.alignment.label')}>
          <NoirSelect
            value={alignment}
            onChange={(e) =>
              setAlignment(e.target.value === 'auto_shift' ? 'auto_shift' : 'fixed')
            }
          >
            <option value="fixed">{t('dewatermark.alignment.fixed')}</option>
            <option value="auto_shift">{t('dewatermark.alignment.autoShift')}</option>
          </NoirSelect>
        </NoirField>

        {alignment === 'auto_shift' ? (
          <NoirSlider
            label={t('dewatermark.searchRadius')}
            display={`${searchRadius}px`}
            min={16}
            max={160}
            step={4}
            value={searchRadius}
            onChange={setSearchRadius}
          />
        ) : null}

        <NoirSlider
          label={t('dewatermark.maxAlpha')}
          display={`${Math.round(maxAlpha * 100)}%`}
          min={0.25}
          max={0.88}
          step={0.02}
          value={maxAlpha}
          onChange={setMaxAlpha}
        />

        <NoirToggle checked={neutralColor} onChange={setNeutralColor}>
          {t('dewatermark.neutralColor')}
        </NoirToggle>

        <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-paper/65">
          <span className="inline-flex items-center gap-1">
            <SquareDashed size={11} />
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
            <ToolBtn onClick={() => setRoi(null)}>
              <X size={10} /> {t('dewatermark.roi.clear')}
            </ToolBtn>
          ) : null}
        </div>

        <button
          type="button"
          className="btn-primary panel-cut-sm flex w-full items-center justify-center gap-2 py-2 font-mono text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
          disabled={busy || selectedSampleIds.length < 2}
          onClick={() => void handleEstimate()}
        >
          <Wand2 size={13} />
          {estimating ? t('dewatermark.action.estimating') : t('dewatermark.action.estimate')}
        </button>
      </NoirSection>

      {estimate ? (
        <NoirSection no="02" icon={Sliders} title={t('dewatermark.section.restore')}>
          {estimate.warnings.includes('low_sample_count') ? (
            <InfoNote tone="gold" icon={AlertTriangle}>
              {t('dewatermark.warning.lowSampleCount')}
            </InfoNote>
          ) : null}

          <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px]">
            <div className="panel-cut-sm border border-paper/12 bg-ink/70 p-2">
              <div className="text-paper/50">{t('dewatermark.stats.confidence')}</div>
              <div className="text-xs font-bold text-mint">
                {Math.round(estimate.confidence * 100)}%
              </div>
            </div>
            <div className="panel-cut-sm border border-paper/12 bg-ink/70 p-2">
              <div className="text-paper/50">{t('dewatermark.stats.opacity')}</div>
              <div className="text-xs font-bold text-azure">
                {Math.round(estimate.meanAlpha * 100)}%
              </div>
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
            display={`${Math.round(applySettings.strength * 100)}%`}
            min={0.2}
            max={1.3}
            step={0.05}
            value={applySettings.strength}
            onChange={(value) => setApplySettings((prev) => ({ ...prev, strength: value }))}
          />

          <NoirSlider
            label={t('dewatermark.restore.threshold')}
            display={`${Math.round(applySettings.alphaThreshold * 100)}%`}
            min={0.01}
            max={0.25}
            step={0.01}
            value={applySettings.alphaThreshold}
            onChange={(value) => setApplySettings((prev) => ({ ...prev, alphaThreshold: value }))}
          />

          <NoirSlider
            label={t('dewatermark.restore.dehalo')}
            display={`${Math.round(applySettings.dehalo * 100)}%`}
            min={0}
            max={1}
            step={0.05}
            value={applySettings.dehalo}
            onChange={(value) => setApplySettings((prev) => ({ ...prev, dehalo: value }))}
          />

          <NoirToggle
            checked={applySettings.autoAlign}
            onChange={(checked) => setApplySettings((prev) => ({ ...prev, autoAlign: checked }))}
          >
            {t('dewatermark.restore.autoAlign')}
          </NoirToggle>

          <ToolBtn onClick={handleResetTemplate}>
            <RefreshCw size={11} /> {t('dewatermark.action.reset')}
          </ToolBtn>
        </NoirSection>
      ) : null}

      <div className="mt-auto flex gap-2 pt-2">
        <button
          type="button"
          className="btn-primary panel-cut-sm flex flex-1 items-center justify-center gap-2 py-2.5 font-mono text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
          disabled={!estimate || busy || imagesCount === 0}
          onClick={() => void handleApplyBatch()}
        >
          <Eraser size={13} />
          {processing ? t('watermark.action.applying') : t('dewatermark.action.applyAll')}
        </button>
        {busy ? (
          <ToolBtn onClick={handleCancel} active tone="crimson">
            {t('watermark.action.cancel')}
          </ToolBtn>
        ) : null}
      </div>
    </div>
  );
}
