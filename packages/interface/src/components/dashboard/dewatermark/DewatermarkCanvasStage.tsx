import { Image as ImageIcon } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import DewatermarkCanvasFrame from './DewatermarkCanvasFrame';
import DewatermarkThumbStrip from './DewatermarkThumbStrip';
import type { DewatermarkAlignment, DewatermarkController, DewatermarkRoi, DewatermarkStripSelection } from './dewatermarkTypes';

interface DewatermarkCanvasStageProps {
  images: WatermarkLoadedImage[];
  controller: DewatermarkController;
  processing: boolean;
  variant: 'classic' | 'noir';
}

const EMPTY_BOXES: readonly DewatermarkRoi[] = [];

function DewatermarkStripTarget({
  alignment,
  locked,
  stripSelection,
  variant,
  onChange,
}: {
  alignment: DewatermarkAlignment;
  locked: boolean;
  stripSelection: DewatermarkStripSelection;
  variant: 'classic' | 'noir';
  onChange: (selection: DewatermarkStripSelection) => void;
}) {
  const { t } = useI18n();
  if (alignment === 'manual') return null;
  const noir = variant === 'noir';
  const groupCls = noir
    ? 'flex items-center gap-1.5 px-3 pt-2 font-mono text-[10px] text-paper/70'
    : 'koma-dw-strip-target';
  const buttonCls = (active: boolean) => (
    noir
      ? `inline-flex min-h-6 items-center border px-2 ${active ? 'border-mint bg-mint/15 text-mint' : 'border-paper/20 text-paper/55'}`
      : `koma-dw-strip-target__btn${active ? ' koma-dw-strip-target__btn--active' : ''}`
  );
  return (
    <div className={groupCls} data-tour="dewatermark-strip-target" role="group" aria-label={t('dewatermark.strip.target')}>
      <span>{t('dewatermark.strip.target')}</span>
      <button
        type="button"
        className={buttonCls(stripSelection === 'samples')}
        aria-pressed={stripSelection === 'samples'}
        disabled={locked}
        onClick={() => onChange('samples')}
      >
        {t('dewatermark.strip.samples')}
      </button>
      <button
        type="button"
        className={buttonCls(stripSelection === 'batch')}
        aria-pressed={stripSelection === 'batch'}
        disabled={locked}
        onClick={() => onChange('batch')}
      >
        {t('dewatermark.strip.qwen')}
      </button>
    </div>
  );
}

function DewatermarkPage({
  controller,
  variant,
  locked,
}: Pick<DewatermarkCanvasStageProps, 'controller' | 'variant'> & { locked: boolean }) {
  const { t } = useI18n();
  const {
    activeImage,
    activeImageUrl,
    goToAdjacentPage,
    boxesByImage,
    protecting,
    protection,
    removeBox,
    detectedBoxesByImage,
    previewUrl,
    previewImageId,
    previewStatus,
    previewBusy,
    compareMode,
    compareSplit,
  } = controller;

  if (!activeImage || !activeImageUrl) {
    return (
      <div
        className={
          variant === 'noir'
            ? 'flex flex-col items-center gap-2 text-center font-mono text-paper/60'
            : 'koma-wm-empty'
        }
      >
        <ImageIcon size={36} aria-hidden="true" />
        <strong>{t('watermark.preview.empty.title')}</strong>
        <span>{t('watermark.preview.empty.desc')}</span>
      </div>
    );
  }

  const { addBox, undoLastBox } = protecting ? protection : controller;
  const previewMatches = previewImageId === activeImage.id;
  return (
    <DewatermarkCanvasFrame
      key={activeImage.id}
      image={activeImage}
      locked={locked}
      imageUrl={activeImageUrl}
      boxes={boxesByImage[activeImage.id] ?? EMPTY_BOXES}
      protectedBoxes={protection.boxesByImage[activeImage.id] ?? EMPTY_BOXES}
      protecting={protecting}
      onRemoveProtection={(index) => protection.removeBox(activeImage.id, index)}
      detectedBox={detectedBoxesByImage[activeImage.id] ?? null}
      previewUrl={previewMatches ? previewUrl : null}
      previewStatus={previewMatches ? previewStatus : null}
      previewBusy={previewBusy}
      compareMode={compareMode}
      compareSplit={compareSplit}
      variant={variant}
      onAddBox={(box) => addBox(activeImage.id, box)}
      onRemoveBox={(index) => removeBox(activeImage.id, index)}
      onUndoBox={() => undoLastBox(activeImage.id)}
      onNavigate={goToAdjacentPage}
    />
  );
}

export default function DewatermarkCanvasStage({
  images,
  controller,
  processing,
  variant,
}: DewatermarkCanvasStageProps) {
  const locked = processing || controller.estimating;
  return (
    <>
      <div className={variant === 'noir' ? 'koma-dw-stage koma-noir-scrollbar' : 'koma-dw-stage'}>
        <DewatermarkPage controller={controller} variant={variant} locked={locked} />
      </div>
      {controller.activeImage && (
        <>
          <DewatermarkStripTarget
            alignment={controller.alignment}
            locked={locked}
            stripSelection={controller.stripSelection}
            variant={variant}
            onChange={controller.setStripSelection}
          />
          <DewatermarkThumbStrip
            images={images}
            activeImageId={controller.activeImage.id}
            selectedSampleIdSet={controller.selectedSampleIdSet}
            batchIncludedIdSet={controller.batchIncludedIdSet}
            boxesByImage={controller.boxesByImage}
            statusByImageId={controller.statusByImageId}
            skippedSampleIds={controller.skippedSampleIds}
            stripSelection={controller.stripSelection}
            onSelectImage={controller.setActiveImageId}
            onToggleSample={locked || controller.alignment === 'manual' ? undefined : controller.toggleSampleId}
            onSelectSampleRange={locked || controller.alignment === 'manual' ? undefined : controller.selectSampleRange}
            onToggleBatchIncluded={locked ? undefined : controller.toggleBatchIncluded}
            onSelectBatchRange={locked ? undefined : controller.selectBatchRange}
            variant={variant}
          />
        </>
      )}
    </>
  );
}
