import {
  useCallback,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react';

import {
  normalizeRoiFromDrag,
  type DewatermarkDragState,
} from './dewatermarkCanvasGeometry';
import type { DewatermarkRoi } from './dewatermarkTypes';

interface DewatermarkBoxDrag {
  frameRef: RefObject<HTMLDivElement | null>;
  draftBox: DewatermarkRoi | null;
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: () => void;
}

const releaseCapture = (event: PointerEvent<HTMLDivElement>): void => {
  const target = event.currentTarget;
  if (typeof target.hasPointerCapture !== 'function') return;
  if (target.hasPointerCapture(event.pointerId)) {
    target.releasePointerCapture(event.pointerId);
  }
};

export function useDewatermarkBoxDrag(
  naturalWidth: number,
  naturalHeight: number,
  onBoxDrawn: (box: DewatermarkRoi) => void,
): DewatermarkBoxDrag {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DewatermarkDragState | null>(null);

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const frame = frameRef.current;
    if (event.button !== 0 || !frame) return;
    const bounds = frame.getBoundingClientRect();
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    setDrag({
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
      rect: {
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height,
      },
    });
  }, []);

  const onPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const { clientX, clientY } = event;
    setDrag((prev) => (prev ? { ...prev, currentX: clientX, currentY: clientY } : null));
  }, []);

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!drag) return;
      releaseCapture(event);
      const box = normalizeRoiFromDrag(
        { ...drag, currentX: event.clientX, currentY: event.clientY },
        naturalWidth,
        naturalHeight,
      );
      setDrag(null);
      if (box) {
        onBoxDrawn(box);
      }
    },
    [drag, naturalHeight, naturalWidth, onBoxDrawn],
  );

  const onPointerCancel = useCallback(() => {
    setDrag(null);
  }, []);

  const draftBox = drag ? normalizeRoiFromDrag(drag, naturalWidth, naturalHeight) : null;

  return { frameRef, draftBox, onPointerDown, onPointerMove, onPointerUp, onPointerCancel };
}
