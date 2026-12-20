import { useCallback, useRef, useState, type PointerEvent } from 'react';
import { Check, Eraser, Image as ImageIcon } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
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
  return {
    x: Math.max(0, Math.round(x1 * scaleX)),
    y: Math.max(0, Math.round(y1 * scaleY)),
    width: Math.min(naturalWidth, width),
    height: Math.min(naturalHeight, height),
  };
};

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
    selectedSampleIds,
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
      prev
        ? { ...prev, currentX: event.clientX, currentY: event.clientY }
        : null,
    );
  }, []);

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!drag) {
        return;
      }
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

  const previewRoi = drag ? normalizeRoiFromDrag(drag, naturalWidth, naturalHeight) : roi;

  const roiStyle = previewRoi
    ? {
        left: `${(previewRoi.x / naturalWidth) * 100}%`,
        top: `${(previewRoi.y / naturalHeight) * 100}%`,
        width: `${(previewRoi.width / naturalWidth) * 100}%`,
        height: `${(previewRoi.height / naturalHeight) * 100}%`,
      }
    : null;

  if (!activeImage || !activeImageUrl) {
    return (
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
    );
  }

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
              style={{
                clipPath: `inset(0 ${100 - splitPercent}% 0 0)`,
              }}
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
          {roiStyle ? (
            <div className="koma-dw-roi-box" style={roiStyle} aria-hidden="true" />
          ) : null}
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

      <div className={variant === 'noir' ? 'koma-dw-strip koma-noir-scrollbar' : 'koma-dw-strip'}>
        {images.map((item, idx) => {
          const isActive = item.id === activeImage.id;
          const isSample = selectedSampleIds.includes(item.id);
          const thumbSrc = item.thumbnailUrl || item.url;
          return (
            <div
              key={item.id}
              className={
                variant === 'noir'
                  ? `panel-cut-sm flex w-16 shrink-0 flex-col gap-1 border p-1 ${
                      isActive ? 'border-crimson bg-crimson/10' : 'border-paper/12 bg-ink/60'
                    }`
                  : `koma-dw-thumb${isActive ? ' koma-dw-thumb--active' : ''}`
              }
            >
              <button
                type="button"
                onClick={() => setActiveImageId(item.id)}
                className="w-full cursor-pointer border-0 bg-transparent p-0"
                aria-label={item.file.name}
              >
                {thumbSrc ? (
                  <img
                    src={thumbSrc}
                    alt={item.file.name}
                    className={
                      variant === 'noir'
                        ? 'h-[70px] w-[54px] bg-ink object-cover'
                        : 'koma-dw-thumb__img'
                    }
                    loading="lazy"
                  />
                ) : (
                  <div
                    className={
                      variant === 'noir'
                        ? 'flex h-[70px] w-[54px] items-center justify-center bg-ink font-mono text-xs text-paper/60'
                        : 'koma-dw-thumb__img flex items-center justify-center text-xs'
                    }
                  >
                    {idx + 1}
                  </div>
                )}
              </button>
              <div
                className={
                  variant === 'noir'
                    ? 'flex w-full items-center justify-between font-mono text-[10px] text-paper/65'
                    : 'koma-dw-thumb__meta'
                }
              >
                <span>#{idx + 1}</span>
                <button
                  type="button"
                  onClick={() => toggleSampleId(item.id)}
                  title={t('dewatermark.samples.togglePage')}
                  aria-pressed={isSample}
                  className={
                    variant === 'noir'
                      ? `inline-flex h-4 w-4 items-center justify-center border text-[9px] ${
                          isSample
                            ? 'border-mint bg-mint/20 text-mint'
                            : 'border-paper/20 text-paper/35'
                        }`
                      : 'inline-flex h-4 w-4 items-center justify-center rounded border border-white/20 bg-transparent text-inherit'
                  }
                >
                  {isSample ? <Check size={10} /> : null}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
