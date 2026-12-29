import type { DewatermarkRoi } from './dewatermarkTypes';

export const MIN_BOX_SIZE = 12;

export interface DewatermarkDragRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DewatermarkDragState {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  rect: DewatermarkDragRect;
}

export interface DewatermarkPercentStyle {
  left: string;
  top: string;
  width: string;
  height: string;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

export const normalizeRoiFromDrag = (
  drag: DewatermarkDragState,
  naturalWidth: number,
  naturalHeight: number,
): DewatermarkRoi | null => {
  const { rect } = drag;
  if (rect.width <= 0 || rect.height <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
    return null;
  }
  const x1 = clamp(Math.min(drag.startX, drag.currentX) - rect.left, 0, rect.width);
  const y1 = clamp(Math.min(drag.startY, drag.currentY) - rect.top, 0, rect.height);
  const x2 = clamp(Math.max(drag.startX, drag.currentX) - rect.left, 0, rect.width);
  const y2 = clamp(Math.max(drag.startY, drag.currentY) - rect.top, 0, rect.height);
  const scaleX = naturalWidth / rect.width;
  const scaleY = naturalHeight / rect.height;
  const width = Math.round((x2 - x1) * scaleX);
  const height = Math.round((y2 - y1) * scaleY);
  if (width < MIN_BOX_SIZE || height < MIN_BOX_SIZE) {
    return null;
  }
  const x = clamp(Math.round(x1 * scaleX), 0, naturalWidth);
  const y = clamp(Math.round(y1 * scaleY), 0, naturalHeight);
  return {
    x,
    y,
    width: Math.min(width, naturalWidth - x),
    height: Math.min(height, naturalHeight - y),
  };
};

export const toRoiPercentStyle = (
  roi: DewatermarkRoi,
  naturalWidth: number,
  naturalHeight: number,
): DewatermarkPercentStyle | null => {
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    return null;
  }
  return {
    left: `${(roi.x / naturalWidth) * 100}%`,
    top: `${(roi.y / naturalHeight) * 100}%`,
    width: `${(roi.width / naturalWidth) * 100}%`,
    height: `${(roi.height / naturalHeight) * 100}%`,
  };
};

const EDITABLE_TAGS: ReadonlySet<string> = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return target.isContentEditable || EDITABLE_TAGS.has(target.tagName);
};
