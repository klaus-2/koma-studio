import { useCallback, useRef, useState, type PointerEvent } from 'react';
import { Eraser, Image as ImageIcon } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import DewatermarkThumbStrip from './DewatermarkThumbStrip';
import type { DewatermarkController } from './useDewatermarkController';
import type { DewatermarkRoi } from './dewatermarkTypes';

interface DewatermarkCanvasStageProps {
  images: WatermarkLoadedImage[];
  controller: DewatermarkController;
  variant: 'classic' | 'noir';
}

interface DragRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface DragState {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  rect: DragRect;
}

const normalizeRoiFromDrag = (
  drag: DragState,
  naturalWidth: number,
  naturalHeight: number,
): DewatermarkRoi | null => {
  const { rect } = drag;
  if (rect.width <= 0 || rect.height <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
    return null;
  }
  const x1 = Math.max(0, Math.min(drag.startX, drag.currentX) - rect.left);
  const y1 = Math.max(0, Math.min(drag.startY, drag.currentY) - rect.top);
  const x2 = Math.min(rect.width, Math.max(drag.startX, drag.currentX) - rect.left);
  const y2 = Math.min(rect.height, Math.max(drag.startY, drag.currentY) - rect.top);
  const scaleX = naturalWidth / rect.width;
  const scaleY = naturalHeight / rect.height;
  const width = Math.round((x2 - x1) * scaleX);
  const height = Math.round((y2 - y1) * scaleY);
  if (width < 12 || height < 12) {
    return null;
  }
  const x = Math.max(0, Math.round(x1 * scaleX));
  const y = Math.max(0, Math.round(y1 * scaleY));
  return {
    x,
    y,
    width: Math.min(width, naturalWidth - x),
    height: Math.min(height, naturalHeight - y),
  };
};

const toRoiPercentStyle = (
  roi: DewatermarkRoi | null,
  naturalWidth: number,
  naturalHeight: number,
) =>
  roi
    ? {
        left: `${(roi.x / naturalWidth) * 100}%`,
        top: `${(roi.y / naturalHeight) * 100}%`,
        width: `${(roi.width / naturalWidth) * 100}%`,
        height: `${(roi.height / naturalHeight) * 100}%`,
      }
    : null;

export default function DewatermarkCanvasStage({
  images,
  controller,
  variant,
}: DewatermarkCanvasStageProps) {
  const { t } = useI18n();
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

  const {
    activeImage,
    activeImageUrl,
    setActiveImageId,
    selectedSampleIdSet,
    toggleSampleId,
    roi,
    setRoi,
    previewUrl,
    previewImageId,
    previewBusy,
    compareMode,
    compareSplit,
  } = controller;

  const naturalWidth = activeImage?.width || 1;
  const naturalHeight = activeImage?.height || 1;

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !frameRef.current) return;
    const domRect = frameRef.current.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      rect: {
        left: domRect.left,
        top: domRect.top,
        width: domRect.width,
        height: domRect.height,
      },
    });
  }, []);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    setDrag((prev) =>
      prev ? { ...prev, currentX: event.clientX, currentY: event.clientY } : null,
    );
  }, []);

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!drag) return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const nextRoi = normalizeRoiFromDrag(drag, naturalWidth, naturalHeight);
      if (nextRoi) {
        setRoi(nextRoi);
      }
      setDrag(null);
    },
    [drag, naturalHeight, naturalWidth, setRoi],
  );

  const handlePointerCancel = useCallback(() => {
    setDrag(null);
  }, []);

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
            <ImageIcon size={36} />
            <strong>{t('watermark.preview.empty.title')}</strong>
            <span>{t('watermark.preview.empty.desc')}</span>
          </div>
        </div>
        {activeImage ? (
          <DewatermarkThumbStrip
            images={images}
            activeImageId={activeImage.id}
            selectedSampleIdSet={selectedSampleIdSet}
            onSelectImage={setActiveImageId}
            onToggleSample={toggleSampleId}
            variant={variant}
          />
        ) : null}
      </>
    );
  }

  const previewRoi = drag ? normalizeRoiFromDrag(drag, naturalWidth, naturalHeight) : roi;
  const roiStyle = toRoiPercentStyle(previewRoi, naturalWidth, naturalHeight);
  const matchingPreviewUrl = previewImageId === activeImage.id ? previewUrl : null;
  const showAfter = Boolean(matchingPreviewUrl) && compareMode !== 'original';
  const splitPercent = compareMode === 'preview' ? 100 : compareSplit;

  return (
    <>
      <div className={variant === 'noir' ? 'koma-dw-stage koma-noir-scrollbar' : 'koma-dw-stage'}>
        <div
          ref={frameRef}
          className="koma-dw-canvas-frame"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          title={t('dewatermark.canvas.dragHint')}
        >
          <img src={activeImageUrl} alt={activeImage.file.name} draggable={false} />
          {showAfter && matchingPreviewUrl ? (
            <img
              src={matchingPreviewUrl}
              alt={t('dewatermark.canvas.cleanedAlt')}
              className="koma-dw-overlay-after"
              style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
              draggable={false}
            />
          ) : null}
          {showAfter && compareMode === 'split' ? (
            <div
              className="koma-dw-split-line"
              style={{ left: `${splitPercent}%` }}
              aria-hidden="true"
            />
          ) : null}
          {roiStyle ? <div className="koma-dw-roi-box" style={roiStyle} aria-hidden="true" /> : null}
          {previewBusy ? (
            <div
              className={
                variant === 'noir'
                  ? 'panel-cut-sm absolute right-2 top-2 border border-crimson/50 bg-ink/90 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-crimson'
                  : 'koma-wm-badge'
              }
              style={{ position: 'absolute', right: 8, top: 8 }}
            >
              <Eraser size={11} /> {t('watermark.preview.generating')}
            </div>
          ) : null}
        </div>
      </div>

      <DewatermarkThumbStrip
        images={images}
        activeImageId={activeImage.id}
        selectedSampleIdSet={selectedSampleIdSet}
        onSelectImage={setActiveImageId}
        onToggleSample={toggleSampleId}
        variant={variant}
      />
    </>
  );
}
