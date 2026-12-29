import { useCallback, useEffect, useMemo, useState } from 'react';

import type { DewatermarkRoi } from './dewatermarkTypes';

export interface DewatermarkBoxesState {
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>;
  totalBoxCount: number;
  boxedPageCount: number;
  addBox: (imageId: string, box: DewatermarkRoi) => void;
  addMatches: (matches: ReadonlyMap<string, readonly DewatermarkRoi[]>) => void;
  removeBox: (imageId: string, index: number) => void;
  undoLastBox: (imageId: string) => void;
  clearPageBoxes: (imageId: string) => void;
  clearAllBoxes: () => void;
}

const copyBox = (box: DewatermarkRoi): DewatermarkRoi => ({
  x: box.x,
  y: box.y,
  width: box.width,
  height: box.height,
});

export function useDewatermarkBoxes(imageIds: readonly string[]): DewatermarkBoxesState {
  const [boxesByImage, setBoxesByImage] = useState<Record<string, DewatermarkRoi[]>>({});
  const imageSignature = imageIds.join('\n');

  useEffect(() => {
    const known = new Set(imageSignature.length === 0 ? [] : imageSignature.split('\n'));
    setBoxesByImage((prev) => {
      const next: Record<string, DewatermarkRoi[]> = {};
      let changed = false;
      for (const [imageId, boxes] of Object.entries(prev)) {
        if (known.has(imageId)) next[imageId] = boxes;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [imageSignature]);

  const totalBoxCount = useMemo(
    () => Object.values(boxesByImage).reduce((sum, boxes) => sum + boxes.length, 0),
    [boxesByImage],
  );
  const boxedPageCount = useMemo(
    () => Object.values(boxesByImage).filter((boxes) => boxes.length > 0).length,
    [boxesByImage],
  );

  const addBox = useCallback((imageId: string, box: DewatermarkRoi) => {
    setBoxesByImage((prev) => ({
      ...prev,
      [imageId]: [...(prev[imageId] ?? []), copyBox(box)],
    }));
  }, []);

  const addMatches = useCallback((matches: ReadonlyMap<string, readonly DewatermarkRoi[]>) => {
    setBoxesByImage((prev) => {
      const next = { ...prev };
      for (const [imageId, found] of matches) {
        const existing = prev[imageId] ?? [];
        const additions = found.filter((box) => !existing.some((prior) =>
          prior.x < box.x + box.width && box.x < prior.x + prior.width &&
          prior.y < box.y + box.height && box.y < prior.y + prior.height));
        if (additions.length) next[imageId] = [...existing, ...additions.map(copyBox)];
      }
      return next;
    });
  }, []);

  const removeBox = useCallback((imageId: string, index: number) => {
    setBoxesByImage((prev) => {
      const current = prev[imageId];
      if (current === undefined || index < 0 || index >= current.length) return prev;
      const nextBoxes = current.filter((_, boxIndex) => boxIndex !== index);
      const next = { ...prev };
      if (nextBoxes.length === 0) delete next[imageId];
      else next[imageId] = nextBoxes;
      return next;
    });
  }, []);

  const undoLastBox = useCallback((imageId: string) => {
    setBoxesByImage((prev) => {
      const current = prev[imageId];
      if (current === undefined || current.length === 0) return prev;
      const nextBoxes = current.slice(0, -1);
      const next = { ...prev };
      if (nextBoxes.length === 0) delete next[imageId];
      else next[imageId] = nextBoxes;
      return next;
    });
  }, []);

  const clearPageBoxes = useCallback((imageId: string) => {
    setBoxesByImage((prev) => {
      if (prev[imageId] === undefined) return prev;
      const next = { ...prev };
      delete next[imageId];
      return next;
    });
  }, []);

  const clearAllBoxes = useCallback(() => {
    setBoxesByImage((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  return {
    boxesByImage,
    totalBoxCount,
    boxedPageCount,
    addBox,
    addMatches,
    removeBox,
    undoLastBox,
    clearPageBoxes,
    clearAllBoxes,
  };
}
