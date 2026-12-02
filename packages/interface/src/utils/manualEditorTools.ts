import type {
  AioTextRegion,
  ErgonomicWorkflowMode,
} from '../types/dashboard.types';
import type { RenderTextStyle } from '../typography/renderStyle';
import type { TypographyBounds, TypographyPoint } from '../typography/types';

export interface OriginalBubblePatch {
  readonly regionId: string;
  readonly bbox: TypographyBounds;
  readonly width: number;
  readonly height: number;
  readonly originalRgba: Uint8ClampedArray;
  readonly mask?: Uint8Array;
}

export interface RedactionRect {
  readonly id: string;
  readonly bbox: TypographyBounds;
  readonly fillColor?: string;
}

export interface PasteOverlayItem {
  readonly id: string;
  readonly dataUrl: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly flipX: boolean;
  readonly flipY: boolean;
  readonly zIndex: number;
  readonly opacity: number;
}

export type AlignAxis =
  | 'left'
  | 'centerX'
  | 'right'
  | 'top'
  | 'centerY'
  | 'bottom';
export type DistributeAxis = 'horizontal' | 'vertical';
export type StrikeThroughMode = 'merge' | 'split' | 'delete';

export interface RevisionGate {
  next(): number;
  isCurrent(revision: number): boolean;
  current(): number;
}

export const createRevisionGate = (): RevisionGate => {
  let latest = 0;
  return {
    next: () => {
      latest += 1;
      return latest;
    },
    isCurrent: (revision: number) => revision === latest,
    current: () => latest,
  };
};

export const captureOriginalBubblePatch = (
  regionId: string,
  bbox: TypographyBounds,
  fullRgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  fullMask?: Uint8Array,
): OriginalBubblePatch => {
  const x1 = Math.max(0, Math.min(imageWidth, Math.floor(Math.min(bbox[0], bbox[2]))));
  const y1 = Math.max(0, Math.min(imageHeight, Math.floor(Math.min(bbox[1], bbox[3]))));
  const x2 = Math.max(x1, Math.min(imageWidth, Math.ceil(Math.max(bbox[0], bbox[2]))));
  const y2 = Math.max(y1, Math.min(imageHeight, Math.ceil(Math.max(bbox[1], bbox[3]))));
  const width = x2 - x1;
  const height = y2 - y1;
  const originalRgba = new Uint8ClampedArray(width * height * 4);
  const mask = fullMask ? new Uint8Array(width * height) : undefined;

  for (let row = 0; row < height; row += 1) {
    const srcStart = ((y1 + row) * imageWidth + x1) * 4;
    const dstStart = row * width * 4;
    originalRgba.set(fullRgba.subarray(srcStart, srcStart + width * 4), dstStart);
    if (mask && fullMask) {
      const mSrc = (y1 + row) * imageWidth + x1;
      mask.set(fullMask.subarray(mSrc, mSrc + width), row * width);
    }
  }

  return { regionId, bbox: [x1, y1, x2, y2], width, height, originalRgba, mask };
};

export const restoreBubblePatchIntoCanvas = (
  targetRgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  patch: OriginalBubblePatch,
): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(targetRgba);
  const [x1, y1] = patch.bbox;
  for (let row = 0; row < patch.height; row += 1) {
    const ty = y1 + row;
    if (ty < 0 || ty >= imageHeight) continue;
    for (let col = 0; col < patch.width; col += 1) {
      const tx = x1 + col;
      if (tx < 0 || tx >= imageWidth) continue;
      const localIdx = row * patch.width + col;
      if (patch.mask && (patch.mask[localIdx] ?? 0) === 0) continue;
      const srcP = localIdx * 4;
      const dstP = (ty * imageWidth + tx) * 4;
      out[dstP] = patch.originalRgba[srcP] ?? 0;
      out[dstP + 1] = patch.originalRgba[srcP + 1] ?? 0;
      out[dstP + 2] = patch.originalRgba[srcP + 2] ?? 0;
      out[dstP + 3] = patch.originalRgba[srcP + 3] ?? 255;
    }
  }
  return out;
};

export const extractTouchedMaskComponents = (
  mask: Uint8Array,
  width: number,
  height: number,
  touchedBbox: TypographyBounds,
  marginPx = 50,
): TypographyBounds[] => {
  if (width <= 0 || height <= 0) return [];
  const tx1 = Math.max(0, Math.floor(Math.min(touchedBbox[0], touchedBbox[2])));
  const ty1 = Math.max(0, Math.floor(Math.min(touchedBbox[1], touchedBbox[3])));
  const tx2 = Math.min(width - 1, Math.ceil(Math.max(touchedBbox[0], touchedBbox[2])));
  const ty2 = Math.min(height - 1, Math.ceil(Math.max(touchedBbox[1], touchedBbox[3])));

  const visited = new Uint8Array(width * height);
  const crops: TypographyBounds[] = [];
  const queueX: number[] = [];
  const queueY: number[] = [];

  for (let sy = ty1; sy <= ty2; sy += 1) {
    for (let sx = tx1; sx <= tx2; sx += 1) {
      const startIdx = sy * width + sx;
      if ((mask[startIdx] ?? 0) === 0 || visited[startIdx] === 1) continue;

      visited[startIdx] = 1;
      queueX.length = 0;
      queueY.length = 0;
      queueX.push(sx);
      queueY.push(sy);

      let minX = sx;
      let maxX = sx;
      let minY = sy;
      let maxY = sy;
      let head = 0;

      while (head < queueX.length) {
        const cx = queueX[head];
        const cy = queueY[head];
        head += 1;
        if (cx === undefined || cy === undefined) continue;
        minX = Math.min(minX, cx);
        maxX = Math.max(maxX, cx);
        minY = Math.min(minY, cy);
        maxY = Math.max(maxY, cy);

        for (let dy = -1; dy <= 1; dy += 1) {
          const ny = cy + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= width) continue;
            const nIdx = ny * width + nx;
            if ((mask[nIdx] ?? 0) > 0 && visited[nIdx] === 0) {
              visited[nIdx] = 1;
              queueX.push(nx);
              queueY.push(ny);
            }
          }
        }
      }

      crops.push([
        Math.max(0, minX - marginPx),
        Math.max(0, minY - marginPx),
        Math.min(width, maxX + 1 + marginPx),
        Math.min(height, maxY + 1 + marginPx),
      ]);
    }
  }
  return crops;
};

export const applyRedactionBoxesToImageData = (
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  boxes: readonly RedactionRect[],
): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(rgba);
  for (const box of boxes) {
    const x1 = Math.max(0, Math.floor(Math.min(box.bbox[0], box.bbox[2])));
    const y1 = Math.max(0, Math.floor(Math.min(box.bbox[1], box.bbox[3])));
    const x2 = Math.min(width, Math.ceil(Math.max(box.bbox[0], box.bbox[2])));
    const y2 = Math.min(height, Math.ceil(Math.max(box.bbox[1], box.bbox[3])));
    for (let y = y1; y < y2; y += 1) {
      for (let x = x1; x < x2; x += 1) {
        const idx = (y * width + x) * 4;
        out[idx] = 0;
        out[idx + 1] = 0;
        out[idx + 2] = 0;
        out[idx + 3] = 255;
      }
    }
  }
  return out;
};

export const bringOverlayToFront = (
  items: readonly PasteOverlayItem[],
  id: string,
): PasteOverlayItem[] => {
  const maxZ = items.reduce((m, item) => Math.max(m, item.zIndex), 0);
  return items.map((item) =>
    item.id === id ? { ...item, zIndex: maxZ + 1 } : item,
  );
};

export const pickRegionStyleBrush = (
  region: AioTextRegion,
): Partial<RenderTextStyle> | null => {
  if (!region.renderStyle) return null;
  return { ...region.renderStyle };
};

export const applyStyleBrushToRegion = (
  region: AioTextRegion,
  brush: Partial<RenderTextStyle>,
): AioTextRegion => {
  if (!region.renderStyle) return region;
  return {
    ...region,
    renderStyle: {
      ...region.renderStyle,
      ...brush,
    },
  };
};

export const alignRegions = (
  regions: readonly AioTextRegion[],
  selectedIds: ReadonlySet<string>,
  axis: AlignAxis,
): AioTextRegion[] => {
  const selected = regions.filter((r) => selectedIds.has(r.id));
  if (selected.length < 2) return [...regions];

  const minX = Math.min(...selected.map((r) => Math.min(r.bbox[0], r.bbox[2])));
  const maxX = Math.max(...selected.map((r) => Math.max(r.bbox[0], r.bbox[2])));
  const minY = Math.min(...selected.map((r) => Math.min(r.bbox[1], r.bbox[3])));
  const maxY = Math.max(...selected.map((r) => Math.max(r.bbox[1], r.bbox[3])));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  return regions.map((region) => {
    if (!selectedIds.has(region.id)) return region;
    const [x1, y1, x2, y2] = region.bbox;
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    let nx1 = Math.min(x1, x2);
    let ny1 = Math.min(y1, y2);
    if (axis === 'left') nx1 = minX;
    else if (axis === 'centerX') nx1 = midX - w / 2;
    else if (axis === 'right') nx1 = maxX - w;
    else if (axis === 'top') ny1 = minY;
    else if (axis === 'centerY') ny1 = midY - h / 2;
    else if (axis === 'bottom') ny1 = maxY - h;

    return {
      ...region,
      bbox: [Math.round(nx1), Math.round(ny1), Math.round(nx1 + w), Math.round(ny1 + h)],
    };
  });
};

export const distributeRegions = (
  regions: readonly AioTextRegion[],
  selectedIds: ReadonlySet<string>,
  axis: DistributeAxis,
): AioTextRegion[] => {
  const selected = regions.filter((r) => selectedIds.has(r.id));
  if (selected.length < 3) return [...regions];

  const sorted = [...selected].sort((a, b) =>
    axis === 'horizontal'
      ? Math.min(a.bbox[0], a.bbox[2]) - Math.min(b.bbox[0], b.bbox[2])
      : Math.min(a.bbox[1], a.bbox[3]) - Math.min(b.bbox[1], b.bbox[3]),
  );

  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (!first || !last) return [...regions];
  const startCoord =
    axis === 'horizontal'
      ? Math.min(first.bbox[0], first.bbox[2])
      : Math.min(first.bbox[1], first.bbox[3]);
  const endCoord =
    axis === 'horizontal'
      ? Math.max(last.bbox[0], last.bbox[2])
      : Math.max(last.bbox[1], last.bbox[3]);
  const totalSize = sorted.reduce(
    (sum, r) =>
      sum +
      (axis === 'horizontal'
        ? Math.abs(r.bbox[2] - r.bbox[0])
        : Math.abs(r.bbox[3] - r.bbox[1])),
    0,
  );
  const gap = (endCoord - startCoord - totalSize) / (sorted.length - 1);

  const nextBboxes = new Map<string, TypographyBounds>();
  let cursor = startCoord;
  for (const r of sorted) {
    const w = Math.abs(r.bbox[2] - r.bbox[0]);
    const h = Math.abs(r.bbox[3] - r.bbox[1]);
    const rx1 = Math.min(r.bbox[0], r.bbox[2]);
    const ry1 = Math.min(r.bbox[1], r.bbox[3]);
    if (axis === 'horizontal') {
      nextBboxes.set(r.id, [Math.round(cursor), ry1, Math.round(cursor + w), ry1 + h]);
      cursor += w + gap;
    } else {
      nextBboxes.set(r.id, [rx1, Math.round(cursor), rx1 + w, Math.round(cursor + h)]);
      cursor += h + gap;
    }
  }

  return regions.map((r) => {
    const updated = nextBboxes.get(r.id);
    return updated ? { ...r, bbox: updated } : r;
  });
};

const segmentIntersectsRect = (
  p1: TypographyPoint,
  p2: TypographyPoint,
  bbox: TypographyBounds,
): boolean => {
  const minX = Math.min(bbox[0], bbox[2]);
  const maxX = Math.max(bbox[0], bbox[2]);
  const minY = Math.min(bbox[1], bbox[3]);
  const maxY = Math.max(bbox[1], bbox[3]);
  for (let i = 0; i <= 16; i += 1) {
    const t = i / 16;
    const x = p1[0] + (p2[0] - p1[0]) * t;
    const y = p1[1] + (p2[1] - p1[1]) * t;
    if (x >= minX && x <= maxX && y >= minY && y <= maxY) return true;
  }
  return false;
};

export const findRegionsIntersectedByStroke = (
  regions: readonly AioTextRegion[],
  strokePoints: readonly TypographyPoint[],
): string[] => {
  if (strokePoints.length === 0) return [];
  const hits: string[] = [];
  for (const region of regions) {
    if (strokePoints.length === 1) {
      const pt = strokePoints[0];
      if (pt && segmentIntersectsRect(pt, pt, region.bbox)) {
        hits.push(region.id);
      }
      continue;
    }
    for (let i = 1; i < strokePoints.length; i += 1) {
      const p1 = strokePoints[i - 1];
      const p2 = strokePoints[i];
      if (p1 && p2 && segmentIntersectsRect(p1, p2, region.bbox)) {
        hits.push(region.id);
        break;
      }
    }
  }
  return hits;
};

export const planStrikeThroughAction = (
  regions: readonly AioTextRegion[],
  hitIds: readonly string[],
  mode: StrikeThroughMode,
): AioTextRegion[] => {
  const hitSet = new Set(hitIds);
  if (hitSet.size === 0) return [...regions];
  if (mode === 'delete') {
    return regions.filter((r) => !hitSet.has(r.id));
  }
  if (mode === 'merge') {
    const targets = regions.filter((r) => hitSet.has(r.id));
    const primary = targets[0];
    if (targets.length < 2 || !primary) return [...regions];
    const mergedBbox: TypographyBounds = [
      Math.min(...targets.map((r) => Math.min(r.bbox[0], r.bbox[2]))),
      Math.min(...targets.map((r) => Math.min(r.bbox[1], r.bbox[3]))),
      Math.max(...targets.map((r) => Math.max(r.bbox[0], r.bbox[2]))),
      Math.max(...targets.map((r) => Math.max(r.bbox[1], r.bbox[3]))),
    ];
    const mergedText = targets
      .map((r) => (r.translatedText ?? r.recognizedText ?? '').trim())
      .filter(Boolean)
      .join(' ');
    const next: AioTextRegion[] = [];
    let inserted = false;
    for (const r of regions) {
      if (!hitSet.has(r.id)) {
        next.push(r);
        continue;
      }
      if (!inserted) {
        inserted = true;
        next.push({
          ...primary,
          bbox: mergedBbox,
          translatedText: mergedText || primary.translatedText,
          renderText: mergedText || primary.renderText,
        });
      }
    }
    return next;
  }
  const expanded: AioTextRegion[] = [];
  for (const r of regions) {
    if (!hitSet.has(r.id)) {
      expanded.push(r);
      continue;
    }
    const [x1, y1, x2, y2] = r.bbox;
    const midY = Math.round((y1 + y2) / 2);
    expanded.push(
      { ...r, bbox: [x1, y1, x2, midY] },
      { ...r, id: `${r.id}-split`, bbox: [x1, midY, x2, y2] },
    );
  }
  return expanded;
};

export type ErgonomicShortcutAction =
  | { readonly type: 'navigate_region'; readonly nextIndex: number; readonly autoPan: boolean }
  | { readonly type: 'toggle_hide_boxes'; readonly hide: boolean }
  | { readonly type: 'select_favorite_slot'; readonly slot: number }
  | { readonly type: 'hover_focus_enabled'; readonly enabled: boolean }
  | { readonly type: 'none' };

export const resolveErgonomicShortcutAction = (params: {
  readonly mode: ErgonomicWorkflowMode;
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly activeIndex: number;
  readonly totalRegions: number;
}): ErgonomicShortcutAction => {
  const { mode, key, ctrlKey, activeIndex, totalRegions } = params;
  if (key === 'v' || key === 'V') {
    return { type: 'toggle_hide_boxes', hide: true };
  }
  if (/^[1-9]$/.test(key) && !ctrlKey) {
    return { type: 'select_favorite_slot', slot: Number(key) };
  }
  if (
    ctrlKey &&
    (key === 'Enter' || key === 'ArrowDown' || key === 'ArrowUp') &&
    totalRegions > 0
  ) {
    const delta = key === 'ArrowUp' ? -1 : 1;
    const nextIndex = (activeIndex + delta + totalRegions) % totalRegions;
    return {
      type: 'navigate_region',
      nextIndex,
      autoPan: mode === 'translate',
    };
  }
  return { type: 'none' };
};

export const computeAutoPanAnchorOffset = (params: {
  readonly regionBbox: TypographyBounds;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly zoom: number;
  readonly anchorRatioY?: number;
}): { readonly x: number; readonly y: number } => {
  const cx = (params.regionBbox[0] + params.regionBbox[2]) / 2;
  const cy = (params.regionBbox[1] + params.regionBbox[3]) / 2;
  const anchorY = params.viewportHeight * (params.anchorRatioY ?? 0.42);
  return {
    x: Math.round(params.viewportWidth / 2 - cx * params.zoom),
    y: Math.round(anchorY - cy * params.zoom),
  };
};
