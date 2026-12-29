import { Image as ImageIcon } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import DewatermarkCanvasFrame from './DewatermarkCanvasFrame';
import DewatermarkThumbStrip from './DewatermarkThumbStrip';
import type { DewatermarkController, DewatermarkRoi } from './dewatermarkTypes';

interface DewatermarkCanvasStageProps {
  images: WatermarkLoadedImage[];
  controller: DewatermarkController;
  processing: boolean;
  variant: 'classic' | 'noir';
}

const EMPTY_BOXES: readonly DewatermarkRoi[] = [];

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
        <DewatermarkThumbStrip
          images={images}
          activeImageId={controller.activeImage.id}
          selectedSampleIdSet={controller.selectedSampleIdSet}
          boxesByImage={controller.boxesByImage}
          statusByImageId={controller.statusByImageId}
          skippedSampleIds={controller.skippedSampleIds}
          onSelectImage={controller.setActiveImageId}
          onToggleSample={locked || controller.alignment === 'manual' ? undefined : controller.toggleSampleId}
          variant={variant}
        />
      )}
    </>
  );
}
