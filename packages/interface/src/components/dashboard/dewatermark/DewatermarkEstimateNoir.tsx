import { ScanSearch, SquareDashed, Wand2 } from 'lucide-react';

import { useI18n } from '../../../i18n';
import {
  NoirField,
  NoirSection,
  NoirSelect,
  NoirSlider,
  NoirToggle,
  ToolBtn,
} from '../../noir-panels/NoirPrimitives';
import type { DewatermarkEstimatePanelProps } from './DewatermarkEstimatePanel';
import { DEWATERMARK_ALIGNMENTS } from './dewatermarkTypes';
import {
  alignmentHintKey,
  alignmentLabelKey,
  canEstimateWatermark,
  matchScorePercent,
  parseDewatermarkAlignment,
} from './dewatermarkToolboxModel';

export default function DewatermarkEstimateNoir({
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
    <NoirSection no="01" icon={ScanSearch} title={t('dewatermark.section.samples')}>
      {alignment !== 'manual' && (
        <div className="flex flex-col gap-1.5 font-mono text-[10.5px] text-paper/80" data-tour="dewatermark-samples">
          <span>{t('dewatermark.samples.summary', { selected: selectedSampleIds.length, total: imagesCount })}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <ToolBtn onClick={selectAllSamples} disabled={imagesCount === 0}>{t('dewatermark.samples.selectAll')}</ToolBtn>
            <ToolBtn onClick={clearSamples} disabled={!selectedSampleIds.length}>{t('dewatermark.samples.clear')}</ToolBtn>
          </div>
          <p className="leading-relaxed text-paper/65">{t('dewatermark.samples.hint')}</p>
          <p className="leading-relaxed text-paper/65">{t('dewatermark.samples.selectHint')}</p>
        </div>
      )}

      <NoirField label={t('dewatermark.alignment.label')}>
        <NoirSelect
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
        </NoirSelect>
      </NoirField>
      <p className="font-mono text-[10px] leading-relaxed text-paper/55">
        {t(alignmentHintKey(alignment))}
      </p>

      {alignment === 'nearby' ? (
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
        label={t('dewatermark.minMatchScore')}
        display={`${matchScorePercent(minMatchScore)}%`}
        min={0.05}
        max={0.6}
        step={0.01}
        value={minMatchScore}
        onChange={setMinMatchScore}
      />

      <NoirSlider
        label={t('dewatermark.maxAlpha')}
        display={`${matchScorePercent(maxAlpha)}%`}
        min={0.25}
        max={0.88}
        step={0.02}
        value={maxAlpha}
        onChange={setMaxAlpha}
      />

      <NoirToggle checked={neutralColor} onChange={setNeutralColor}>
        {t('dewatermark.neutralColor')}
      </NoirToggle>

      <div className="flex flex-col gap-1.5 font-mono text-[10px] text-paper/65">
        <span className="inline-flex items-center gap-1">
          <SquareDashed size={11} />
          {totalBoxCount > 0
            ? t('dewatermark.boxes.summary', { count: totalBoxCount, pages: boxedPageCount })
            : t('dewatermark.boxes.empty')}
        </span>
        <div className="flex flex-wrap gap-1.5">
          <ToolBtn
            disabled={!activeImageId || pageBoxCount === 0}
            onClick={() => {
              if (activeImageId) clearPageBoxes(activeImageId);
            }}
          >
            {t('dewatermark.boxes.clearPage')}
          </ToolBtn>
          <ToolBtn disabled={totalBoxCount === 0} onClick={clearAllBoxes}>
            {t('dewatermark.boxes.clearAll')}
          </ToolBtn>
        </div>
      </div>

      <button
        type="button"
        className="btn-primary panel-cut-sm flex w-full items-center justify-center gap-2 py-2 font-mono text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
        disabled={!canEstimateWatermark(busy, imagesCount, alignment, totalBoxCount)}
        onClick={() => void handleEstimate()}
      >
        <Wand2 size={13} />
        {estimating ? t('dewatermark.action.estimating') : t('dewatermark.action.estimate')}
      </button>
    </NoirSection>
  );
}
