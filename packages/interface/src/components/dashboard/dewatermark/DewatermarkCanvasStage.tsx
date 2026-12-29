import { useCallback } from 'react';
import { Image as ImageIcon } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import DewatermarkCanvasFrame from './DewatermarkCanvasFrame';
import DewatermarkThumbStrip from './DewatermarkThumbStrip';
import type { DewatermarkController, DewatermarkRoi } from './dewatermarkTypes';

interface DewatermarkCanvasStageProps {
  images: WatermarkLoadedImage[];
  controller: DewatermarkController;
  variant: 'classic' | 'noir';
}

const EMPTY_BOXES: readonly DewatermarkRoi[] = [];

export default function DewatermarkCanvasStage({
  images,
  controller,
  variant,
}: DewatermarkCanvasStageProps) {
  const { t } = useI18n();
  const {
    activeImage,
    activeImageUrl,
    setActiveImageId,
    goToAdjacentPage,
    selectedSampleIdSet,
    toggleSampleId,
    boxesByImage,
    protecting,
    protection,
    removeBox,
    skippedSampleIds,
    detectedBoxesByImage,
    statusByImageId,
    previewUrl,
    previewImageId,
    previewStatus,
    previewBusy,
    compareMode,
    compareSplit,
  } = controller;

  const activeImageId = activeImage?.id ?? null;

  const { addBox, undoLastBox } = protecting ? protection : controller;
  const handleAddBox = useCallback(
    (box: DewatermarkRoi) => {
      if (activeImageId) addBox(activeImageId, box);
    },
    [activeImageId, addBox],
  );

  const handleRemoveBox = useCallback(
    (index: number) => {
      if (activeImageId) removeBox(activeImageId, index);
    },
    [activeImageId, removeBox],
  );

  const handleUndoBox = useCallback(() => {
    if (activeImageId) undoLastBox(activeImageId);
  }, [activeImageId, undoLastBox]);

  const strip = activeImage ? (
    <DewatermarkThumbStrip
      images={images}
      activeImageId={activeImage.id}
      selectedSampleIdSet={selectedSampleIdSet}
      boxesByImage={boxesByImage}
      statusByImageId={statusByImageId}
      skippedSampleIds={skippedSampleIds}
      onSelectImage={setActiveImageId}
      onToggleSample={controller.alignment === 'manual' ? undefined : toggleSampleId}
      variant={variant}
    />
  ) : null;

  if (!activeImage || !activeImageUrl) {
    return (
      <>
        <div className="koma-dw-stage">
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
        </div>
        {strip}
      </>
    );
  }

  const previewMatches = previewImageId === activeImage.id;

  return (
    <>
      <div className={variant === 'noir' ? 'koma-dw-stage koma-noir-scrollbar' : 'koma-dw-stage'}>
        <DewatermarkCanvasFrame
          key={activeImage.id}
          image={activeImage}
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
          onAddBox={handleAddBox}
          onRemoveBox={handleRemoveBox}
          onUndoBox={handleUndoBox}
          onNavigate={goToAdjacentPage}
        />
      </div>
      {strip}
    </>
  );
}
