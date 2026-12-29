import type { PointerEvent } from 'react';
import { X } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { toRoiPercentStyle } from './dewatermarkCanvasGeometry';
import type { DewatermarkRoi } from './dewatermarkTypes';

interface DewatermarkBoxLayerProps {
  boxes: readonly DewatermarkRoi[];
  detectedBox: DewatermarkRoi | null;
  draftBox: DewatermarkRoi | null;
  naturalWidth: number;
  naturalHeight: number;
  onRemoveBox: ((index: number) => void) | undefined;
}

interface UserBoxProps {
  box: DewatermarkRoi;
  index: number;
  naturalWidth: number;
  naturalHeight: number;
  onRemove: ((index: number) => void) | undefined;
}

const stopDragStart = (event: PointerEvent<HTMLButtonElement>): void => {
  event.stopPropagation();
};

function DewatermarkUserBox({ box, index, naturalWidth, naturalHeight, onRemove }: UserBoxProps) {
  const { t } = useI18n();
  const style = toRoiPercentStyle(box, naturalWidth, naturalHeight);
  if (!style) return null;
  return (
    <div className="koma-dw-user-box" style={style}>
      <span className="koma-dw-user-box__index" aria-hidden="true">
        {index + 1}
      </span>
      <button
        type="button"
        className="koma-dw-user-box__remove"
        aria-label={t('dewatermark.boxes.remove', { index: index + 1 })}
        onPointerDown={stopDragStart}
        disabled={!onRemove}
        onClick={() => onRemove?.(index)}
      >
        <X size={10} aria-hidden="true" />
      </button>
    </div>
  );
}

interface OutlineBoxProps {
  box: DewatermarkRoi;
  naturalWidth: number;
  naturalHeight: number;
  className: string;
  title?: string;
}

function DewatermarkOutlineBox({ box, naturalWidth, naturalHeight, className, title }: OutlineBoxProps) {
  const style = toRoiPercentStyle(box, naturalWidth, naturalHeight);
  if (!style) return null;
  return (
    <div
      className={className}
      style={style}
      title={title}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    />
  );
}

export default function DewatermarkBoxLayer({
  boxes,
  detectedBox,
  draftBox,
  naturalWidth,
  naturalHeight,
  onRemoveBox,
}: DewatermarkBoxLayerProps) {
  const { t } = useI18n();
  const seenKeys = new Map<string, number>();
  const keyedBoxes = boxes.map((box, index) => {
    const geom = `${box.x}-${box.y}-${box.width}-${box.height}`;
    const occurrence = (seenKeys.get(geom) ?? 0) + 1;
    seenKeys.set(geom, occurrence);
    return { box, index, key: `${geom}-${occurrence}` };
  });
  return (
    <>
      {detectedBox ? (
        <DewatermarkOutlineBox
          box={detectedBox}
          naturalWidth={naturalWidth}
          naturalHeight={naturalHeight}
          className="koma-dw-detected-box"
          title={t('dewatermark.boxes.detected')}
        />
      ) : null}
      {keyedBoxes.map(({ box, index, key }) => (
        <DewatermarkUserBox
          key={key}
          box={box}
          index={index}
          naturalWidth={naturalWidth}
          naturalHeight={naturalHeight}
          onRemove={onRemoveBox}
        />
      ))}
      {draftBox ? (
        <DewatermarkOutlineBox
          box={draftBox}
          naturalWidth={naturalWidth}
          naturalHeight={naturalHeight}
          className="koma-dw-draft-box"
        />
      ) : null}
    </>
  );
}
