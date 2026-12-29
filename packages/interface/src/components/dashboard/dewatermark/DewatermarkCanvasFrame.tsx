import { useCallback, type KeyboardEvent } from 'react';
import { Eraser } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import DewatermarkBoxLayer from './DewatermarkBoxLayer';
import { isEditableTarget } from './dewatermarkCanvasGeometry';
import type { DewatermarkCompareMode, DewatermarkPageStatus, DewatermarkRoi } from './dewatermarkTypes';
import { useDewatermarkBoxDrag } from './useDewatermarkBoxDrag';

interface DewatermarkCanvasFrameProps {
  image: WatermarkLoadedImage;
  imageUrl: string;
  locked: boolean;
  boxes: readonly DewatermarkRoi[];
  protectedBoxes: readonly DewatermarkRoi[];
  protecting: boolean;
  onRemoveProtection: (index: number) => void;
  detectedBox: DewatermarkRoi | null;
  previewUrl: string | null;
  previewStatus: DewatermarkPageStatus | null;
  previewBusy: boolean;
  compareMode: DewatermarkCompareMode;
  compareSplit: number;
  variant: 'classic' | 'noir';
  onAddBox: (box: DewatermarkRoi) => void;
  onRemoveBox: (index: number) => void;
  onUndoBox: () => void;
  onNavigate: (delta: 1 | -1) => void;
}

const NOIR_BADGE =
  'panel-cut-sm absolute border border-crimson/50 bg-ink/90 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-crimson';

function DewatermarkAfterOverlay({
  previewUrl,
  compareMode,
  compareSplit,
}: Pick<DewatermarkCanvasFrameProps, 'previewUrl' | 'compareMode' | 'compareSplit'>) {
  const { t } = useI18n();
  if (!previewUrl || compareMode === 'original') return null;
  const splitPercent = compareMode === 'preview' ? 100 : compareSplit;
  return (
    <>
      <img
        src={previewUrl}
        alt={t('dewatermark.canvas.cleanedAlt')}
        className="koma-dw-overlay-after"
        style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
        draggable={false}
      />
      {compareMode === 'split' ? (
        <div className="koma-dw-split-line" style={{ left: `${splitPercent}%` }} aria-hidden="true" />
      ) : null}
    </>
  );
}

function DewatermarkCanvasBadges({
  previewStatus,
  previewBusy,
  variant,
}: Pick<DewatermarkCanvasFrameProps, 'previewStatus' | 'previewBusy' | 'variant'>) {
  const { t } = useI18n();
  const isNoir = variant === 'noir';
  const statusText =
    previewStatus === 'no_match'
      ? t('dewatermark.preview.noMatch')
      : previewStatus === 'skipped'
        ? t('dewatermark.preview.skipped')
        : null;
  return (
    <>
      {statusText ? (
        <div
          role="status"
          className={isNoir ? `${NOIR_BADGE} left-2 top-2` : 'koma-dw-status-badge'}
        >
          {statusText}
        </div>
      ) : null}
      {previewBusy ? (
        <div className={isNoir ? `${NOIR_BADGE} right-2 top-2` : 'koma-dw-busy-badge'}>
          <Eraser size={11} aria-hidden="true" /> {t('watermark.preview.generating')}
        </div>
      ) : null}
    </>
  );
}

export default function DewatermarkCanvasFrame({
  image,
  imageUrl,
  locked,
  boxes,
  protectedBoxes,
  protecting,
  onRemoveProtection,
  detectedBox,
  previewUrl,
  previewStatus,
  previewBusy,
  compareMode,
  compareSplit,
  variant,
  onAddBox,
  onRemoveBox,
  onUndoBox,
  onNavigate,
}: DewatermarkCanvasFrameProps) {
  const { t } = useI18n();
  const naturalWidth = image.width || 1;
  const naturalHeight = image.height || 1;
  const drag = useDewatermarkBoxDrag(naturalWidth, naturalHeight, onAddBox);
  const cleanView = Boolean(previewUrl) && compareMode === 'preview';
  const editable = !locked && !cleanView;

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (isEditableTarget(event.target)) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        onNavigate(event.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (editable && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        onUndoBox();
      }
    },
    [editable, onNavigate, onUndoBox],
  );

  const hint = t(protecting ? 'dewatermark.repair.protectHint' : 'dewatermark.canvas.dragHint');

  return (
    <div
      ref={drag.frameRef}
      className="koma-dw-canvas-frame"
      data-clean-view={cleanView}
      aria-busy={locked}
      tabIndex={0}
      role="group"
      aria-label={hint}
      title={hint}
      onKeyDown={handleKeyDown}
      onPointerDown={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        if (editable) drag.onPointerDown(event);
      }}
      onPointerMove={drag.onPointerMove}
      onPointerUp={editable ? drag.onPointerUp : drag.onPointerCancel}
      onPointerCancel={drag.onPointerCancel}
    >
      <img src={imageUrl} alt={image.file.name} draggable={false} />
      <DewatermarkAfterOverlay
        previewUrl={previewUrl}
        compareMode={compareMode}
        compareSplit={compareSplit}
      />
      {cleanView ? null : (
        <>
          <DewatermarkBoxLayer
            boxes={boxes}
            detectedBox={detectedBox}
            draftBox={protecting ? null : drag.draftBox}
            naturalWidth={naturalWidth}
            naturalHeight={naturalHeight}
            onRemoveBox={locked ? undefined : onRemoveBox}
          />
          <div className="koma-dw-protection">
            <DewatermarkBoxLayer
              boxes={protectedBoxes}
              detectedBox={null}
              draftBox={protecting ? drag.draftBox : null}
              naturalWidth={naturalWidth}
              naturalHeight={naturalHeight}
              onRemoveBox={locked ? undefined : onRemoveProtection}
            />
          </div>
        </>
      )}
      <DewatermarkCanvasBadges
        previewStatus={previewStatus}
        previewBusy={previewBusy}
        variant={variant}
      />
    </div>
  );
}
