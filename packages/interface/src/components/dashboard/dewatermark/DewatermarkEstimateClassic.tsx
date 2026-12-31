import { ScanSearch, SquareDashed, Wand2 } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { DewatermarkEstimatePanelProps } from './DewatermarkEstimatePanel';
import { DEWATERMARK_ALIGNMENTS } from './dewatermarkTypes';
import {
  alignmentHintKey,
  alignmentLabelKey,
  canEstimateWatermark,
  matchScorePercent,
  parseDewatermarkAlignment,
} from './dewatermarkToolboxModel';

export default function DewatermarkEstimateClassic({
  imagesCount,
  busy,
  controller,
}: DewatermarkEstimatePanelProps) {
  const { t } = useI18n();
  const {
    selectedSampleIds,
    selectAllSamples,
    clearSamples,
    alignment,
    setAlignment,
    searchRadius,
    setSearchRadius,
    minMatchScore,
    setMinMatchScore,
    maxAlpha,
    setMaxAlpha,
    neutralColor,
    setNeutralColor,
    activeImageId,
    boxesByImage,
    totalBoxCount,
    boxedPageCount,
    clearPageBoxes,
    clearAllBoxes,
    estimating,
    handleEstimate,
  } = controller;
  const pageBoxCount = activeImageId ? (boxesByImage[activeImageId]?.length ?? 0) : 0;

  return (
    <section className="koma-wm-section">
      <div className="koma-wm-section__head">
        <span>
          <ScanSearch size={12} /> {t('dewatermark.section.samples')}
        </span>
      </div>
      {alignment !== 'manual' && (
        <div className="flex flex-col gap-1.5" data-tour="dewatermark-samples">
          <p className="text-xs">{t('dewatermark.samples.summary', { selected: selectedSampleIds.length, total: imagesCount })}</p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className="koma-wm-link-btn" onClick={selectAllSamples} disabled={imagesCount === 0}>
              {t('dewatermark.samples.selectAll')}
            </button>
            <button type="button" className="koma-wm-link-btn" onClick={clearSamples} disabled={!selectedSampleIds.length}>
              {t('dewatermark.samples.clear')}
            </button>
          </div>
          <p className="text-[11px] leading-relaxed opacity-75">{t('dewatermark.samples.hint')}</p>
          <p className="text-[11px] leading-relaxed opacity-75">{t('dewatermark.samples.selectHint')}</p>
        </div>
      )}

      <div className="koma-wm-field">
        <label htmlFor="dw-align-classic">{t('dewatermark.alignment.label')}</label>
        <select
          id="dw-align-classic"
          value={alignment}
          onChange={(event) => {
            const next = parseDewatermarkAlignment(event.target.value);
            if (next) setAlignment(next);
          }}
        >
          {DEWATERMARK_ALIGNMENTS.map((mode) => (
            <option key={mode} value={mode}>
              {t(alignmentLabelKey(mode))}
            </option>
          ))}
        </select>
        <p className="text-[11px] opacity-70">{t(alignmentHintKey(alignment))}</p>
      </div>

      {alignment === 'nearby' ? (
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
            onChange={(event) => setSearchRadius(Number(event.target.value))}
          />
        </div>
      ) : null}

      <div className="koma-wm-field">
        <label htmlFor="dw-min-score-classic">
          {t('dewatermark.minMatchScore')} ({matchScorePercent(minMatchScore)}%)
        </label>
        <input
          id="dw-min-score-classic"
          type="range"
          min={0.05}
          max={0.6}
          step={0.01}
          value={minMatchScore}
          onChange={(event) => setMinMatchScore(Number(event.target.value))}
        />
      </div>

      <div className="koma-wm-field">
        <label htmlFor="dw-max-alpha-classic">
          {t('dewatermark.maxAlpha')} ({matchScorePercent(maxAlpha)}%)
        </label>
        <input
          id="dw-max-alpha-classic"
          type="range"
          min={0.25}
          max={0.88}
          step={0.02}
          value={maxAlpha}
          onChange={(event) => setMaxAlpha(Number(event.target.value))}
        />
      </div>

      <label className="koma-wm-checkbox">
        <input
          type="checkbox"
          checked={neutralColor}
          onChange={(event) => setNeutralColor(event.target.checked)}
        />
        <span>{t('dewatermark.neutralColor')}</span>
      </label>

      <div className="flex flex-col gap-1 text-xs">
        <span className="inline-flex items-center gap-1 opacity-80">
          <SquareDashed size={12} />
          {totalBoxCount > 0
            ? t('dewatermark.boxes.summary', { count: totalBoxCount, pages: boxedPageCount })
            : t('dewatermark.boxes.empty')}
        </span>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="koma-wm-link-btn"
            disabled={!activeImageId || pageBoxCount === 0}
            onClick={() => {
              if (activeImageId) clearPageBoxes(activeImageId);
            }}
          >
            {t('dewatermark.boxes.clearPage')}
          </button>
          <button
            type="button"
            className="koma-wm-link-btn"
            disabled={totalBoxCount === 0}
            onClick={clearAllBoxes}
          >
            {t('dewatermark.boxes.clearAll')}
          </button>
        </div>
      </div>

      <button
        type="button"
        className="koma-btn koma-btn--primary w-full"
        disabled={!canEstimateWatermark(busy, imagesCount, alignment, totalBoxCount)}
        onClick={() => void handleEstimate()}
      >
        <Wand2 size={14} />
        {estimating ? t('dewatermark.action.estimating') : t('dewatermark.action.estimate')}
      </button>
    </section>
  );
}
