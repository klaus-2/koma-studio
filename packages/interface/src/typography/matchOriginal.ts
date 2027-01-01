import type { AioTextRegion, LoadedImage } from '../types/dashboard.types';
import { createDefaultTypographyShape } from './types';
import { applyDetectedGradientToStyle, rgbTripletToHexValue } from '../utils/dashboard.rendering.utils';
import { isRegionFieldLocked } from '../utils/region-lock';
import { resolveRenderTextMode } from '../utils/renderModes';
import { FONT_SIZE_LIMIT, RENDER_SIZE_MIN } from '../utils/renderSizeDefaults';

type Rgb = [number, number, number];

export interface OriginalLetteringSample {
  readonly foreground: Rgb;
  readonly lines: number;
  readonly bold: boolean;
  readonly outlineColor: Rgb | null;
  readonly rotation: number;
  readonly inkWidth: number;
  readonly inkHeight: number;
  readonly avgLineHeight: number;
  readonly centerOffsetX: number;
  readonly centerOffsetY: number;
  readonly cropWidth: number;
  readonly cropHeight: number;
}

const percentileFromHist = (hist: Uint32Array, total: number, ratio: number): number => {
  const target = Math.max(1, Math.round(total * ratio));
  let seen = 0;
  for (let level = 0; level < 256; level++) {
    seen += hist[level] ?? 0;
    if (seen >= target) return level;
  }
  return 255;
};

const sampleBorderMedian = (levels: Uint8Array, width: number, height: number): number => {
  const borderHist = new Uint32Array(256);
  let total = 0;
  for (let x = 0; x < width; x++) {
    const top = levels[x] ?? 0;
    borderHist[top] = (borderHist[top] ?? 0) + 1;
    total++;
    if (height > 1) {
      const bottom = levels[(height - 1) * width + x] ?? 0;
      borderHist[bottom] = (borderHist[bottom] ?? 0) + 1;
      total++;
    }
  }
  for (let y = 1; y < height - 1; y++) {
    const left = levels[y * width] ?? 0;
    borderHist[left] = (borderHist[left] ?? 0) + 1;
    total++;
    if (width > 1) {
      const right = levels[y * width + width - 1] ?? 0;
      borderHist[right] = (borderHist[right] ?? 0) + 1;
      total++;
    }
  }
  return percentileFromHist(borderHist, total, 0.5);
};

const sampleHaloOutline = (
  data: Uint8ClampedArray,
  levels: Uint8Array,
  inkMask: Uint8Array,
  width: number,
  height: number,
  background: number,
  lightInk: boolean,
): Rgb | null => {
  let ringTotal = 0;
  let haloCount = 0;
  const haloRgb: Rgb = [0, 0, 0];

  for (let row = 0; row < height; row++) {
    const r0 = Math.max(0, row - 2);
    const r1 = Math.min(height - 1, row + 2);
    for (let column = 0; column < width; column++) {
      const idx = row * width + column;
      if (inkMask[idx]) continue;
      let nearInk = false;
      const c0 = Math.max(0, column - 2);
      const c1 = Math.min(width - 1, column + 2);
      for (let nr = r0; nr <= r1 && !nearInk; nr++) {
        const rowOffset = nr * width;
        for (let nc = c0; nc <= c1; nc++) {
          if (inkMask[rowOffset + nc]) {
            nearInk = true;
            break;
          }
        }
      }
      if (!nearInk) continue;
      ringTotal++;
      const level = levels[idx] ?? 0;
      const isContrastingHalo = lightInk
        ? level <= 55 && background >= 75
        : level >= 230 && background <= 215;
      if (!isContrastingHalo) continue;
      const offset = idx * 4;
      haloRgb[0] += data[offset] ?? 0;
      haloRgb[1] += data[offset + 1] ?? 0;
      haloRgb[2] += data[offset + 2] ?? 0;
      haloCount++;
    }
  }
  if (ringTotal === 0 || haloCount < 8 || haloCount / ringTotal < 0.22) return null;
  return [haloRgb[0] / haloCount, haloRgb[1] / haloCount, haloRgb[2] / haloCount];
};

const percentileSorted = (values: Float32Array, ratio: number): number => {
  if (values.length === 0) return 0;
  const index = Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * ratio)));
  return values[index] ?? 0;
};

const scoreProjectionAngle = (
  dx: Float32Array,
  dy: Float32Array,
  degrees: number,
): number => {
  const rad = (-degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  let vmin = Infinity;
  let vmax = -Infinity;
  const count = dx.length;
  for (let i = 0; i < count; i++) {
    const v = (dx[i] ?? 0) * sin + (dy[i] ?? 0) * cos;
    if (v < vmin) vmin = v;
    if (v > vmax) vmax = v;
  }
  const span = Math.ceil(vmax - vmin) + 3;
  if (!Number.isFinite(span) || span < 4 || span > 2048) return 0;
  const bins = new Uint32Array(span);
  for (let i = 0; i < count; i++) {
    const v = (dx[i] ?? 0) * sin + (dy[i] ?? 0) * cos;
    const bin = Math.floor(v - vmin);
    if (bin >= 0 && bin < span) bins[bin] = (bins[bin] ?? 0) + 1;
  }
  let energy = 0;
  for (let i = 0; i < span; i++) {
    const cur = bins[i] ?? 0;
    energy += cur * cur;
    if (i > 0) {
      const diff = cur - (bins[i - 1] ?? 0);
      energy += 0.5 * diff * diff;
    }
  }
  return energy;
};

const estimateLetteringRotation = (dx: Float32Array, dy: Float32Array): number => {
  if (dx.length < 16) return 0;
  const scoreZero = scoreProjectionAngle(dx, dy, 0);
  if (scoreZero <= 0) return 0;

  let bestDeg = 0;
  let bestScore = scoreZero;
  for (let deg = -44; deg <= 44; deg += 2) {
    const score = scoreProjectionAngle(dx, dy, deg);
    if (score > bestScore) {
      bestScore = score;
      bestDeg = deg;
    }
  }
  const coarse = bestDeg;
  for (let step = -4; step <= 4; step++) {
    const deg = coarse + step * 0.5;
    if (deg < -45 || deg > 45) continue;
    const score = scoreProjectionAngle(dx, dy, deg);
    if (score > bestScore) {
      bestScore = score;
      bestDeg = deg;
    }
  }
  if (Math.abs(bestDeg) >= 3 && bestScore >= scoreZero * 1.25) {
    return Math.round(bestDeg * 2) / 2;
  }
  return 0;
};

export function sampleLettering({ data, width, height }: ImageData): OriginalLetteringSample | null {
  const total = width * height;
  if (total === 0) return null;
  const histogram = new Uint32Array(256);
  const levels = new Uint8Array(total);
  for (let pixel = 0; pixel < total; pixel++) {
    const offset = pixel * 4;
    const level = Math.round(
      (data[offset] ?? 0) * 0.299 + (data[offset + 1] ?? 0) * 0.587 + (data[offset + 2] ?? 0) * 0.114,
    );
    levels[pixel] = level;
    histogram[level] = (histogram[level] ?? 0) + 1;
  }
  const background = sampleBorderMedian(levels, width, height);
  const p05 = percentileFromHist(histogram, total, 0.05);
  const p95 = percentileFromHist(histogram, total, 0.95);
  const darkContrast = background - p05;
  const lightContrast = p95 - background;
  const peak = Math.max(darkContrast, lightContrast);
  if (peak < 45) return null;

  const lightInk = lightContrast > darkContrast;
  const inkThreshold = Math.max(45, Math.round(peak * 0.6));
  const inkMask = new Uint8Array(total);
  const ink: Rgb = [0, 0, 0];
  let count = 0;
  let strokeRuns = 0;
  for (let row = 0; row < height; row++) {
    let inRun = false;
    for (let column = 0; column < width; column++) {
      const pixel = row * width + column;
      const diff = lightInk ? (levels[pixel] ?? 0) - background : background - (levels[pixel] ?? 0);
      if (diff >= inkThreshold) {
        inkMask[pixel] = 1;
        ink[0] += data[pixel * 4] ?? 0;
        ink[1] += data[pixel * 4 + 1] ?? 0;
        ink[2] += data[pixel * 4 + 2] ?? 0;
        count++;
        if (!inRun) {
          strokeRuns++;
          inRun = true;
        }
      } else {
        inRun = false;
      }
    }
  }
  if (count < total * 0.005 || count > total * 0.5) return null;

  const cx = width / 2;
  const cy = height / 2;
  const dx = new Float32Array(count);
  const dy = new Float32Array(count);
  let cursor = 0;
  for (let row = 0; row < height; row++) {
    const rowOffset = row * width;
    for (let column = 0; column < width; column++) {
      if (inkMask[rowOffset + column]) {
        dx[cursor] = column - cx;
        dy[cursor] = row - cy;
        cursor++;
      }
    }
  }

  const rotation = estimateLetteringRotation(dx, dy);
  const rad = (-rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const uVals = new Float32Array(count);
  const vVals = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const x = dx[i] ?? 0;
    const y = dy[i] ?? 0;
    uVals[i] = x * cos - y * sin;
    vVals[i] = x * sin + y * cos;
  }
  uVals.sort();
  vVals.sort();
  const uMin = percentileSorted(uVals, 0.01);
  const uMax = percentileSorted(uVals, 0.99);
  const vMin = percentileSorted(vVals, 0.01);
  const vMax = percentileSorted(vVals, 0.99);
  const inkWidth = Math.max(4, uMax - uMin);
  const inkHeight = Math.max(4, vMax - vMin);

  const projSpan = Math.max(4, Math.ceil(inkHeight) + 2);
  const proj = new Uint32Array(projSpan);
  for (let i = 0; i < count; i++) {
    const v = (dx[i] ?? 0) * sin + (dy[i] ?? 0) * cos;
    const bin = Math.min(projSpan - 1, Math.max(0, Math.floor(v - vMin)));
    proj[bin] = (proj[bin] ?? 0) + 1;
  }
  const lineThreshold = Math.max(2, inkWidth * 0.04);
  let lines = 0;
  let activeRows = 0;
  let gap = 2;
  for (let i = 0; i < projSpan; i++) {
    if ((proj[i] ?? 0) < lineThreshold) {
      gap++;
    } else {
      if (gap >= 2) lines++;
      gap = 0;
      activeRows++;
    }
  }
  if (!lines || activeRows === 0) return null;

  const uCenter = (uMin + uMax) / 2;
  const vCenter = (vMin + vMax) / 2;
  const invRad = (rotation * Math.PI) / 180;
  const invCos = Math.cos(invRad);
  const invSin = Math.sin(invRad);
  const centerOffsetX = uCenter * invCos - vCenter * invSin;
  const centerOffsetY = uCenter * invSin + vCenter * invCos;

  const foreground: Rgb = [ink[0] / count, ink[1] / count, ink[2] / count];
  const outlineColor = sampleHaloOutline(data, levels, inkMask, width, height, background, lightInk);
  const avgLineHeight = activeRows / lines;
  const avgStrokeWidth = strokeRuns > 0 ? count / strokeRuns : 0;
  const bold =
    count / (inkWidth * activeRows) > 0.28 ||
    (avgLineHeight > 0 && avgStrokeWidth / avgLineHeight >= 0.14);

  return {
    foreground,
    lines,
    bold,
    outlineColor,
    rotation,
    inkWidth,
    inkHeight,
    avgLineHeight,
    centerOffsetX,
    centerOffsetY,
    cropWidth: width,
    cropHeight: height,
  };
}

export async function readOriginalLettering(image: LoadedImage, region: AioTextRegion) {
  const sourceBox = region.textBbox ?? region.bbox;
  const [left, top, right, bottom] = sourceBox;
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1 || image.rotation !== 0 || !globalThis.createImageBitmap) return null;
  const scale = Math.min(1, 320 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  const bitmap = await createImageBitmap(
    await image.file.toBlob(),
    Math.floor(left),
    Math.floor(top),
    Math.ceil(width),
    Math.ceil(height),
  );
  try {
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return sampleLettering(context.getImageData(0, 0, canvas.width, canvas.height));
  } finally {
    bitmap.close();
  }
}

const fitRegionGeometryToSample = (
  region: AioTextRegion,
  sample: OriginalLetteringSample | null,
  imageBounds?: { width: number; height: number },
): Pick<AioTextRegion, 'bbox' | 'shape'> => {
  if (!sample || isRegionFieldLocked(region, 'geometry')) {
    return { bbox: region.bbox, shape: region.shape };
  }
  const sourceBox = region.textBbox ?? region.bbox;
  const sourceWidth = Math.max(1, sourceBox[2] - sourceBox[0]);
  const sourceHeight = Math.max(1, sourceBox[3] - sourceBox[1]);
  const scaleX = sourceWidth / Math.max(1, sample.cropWidth);
  const scaleY = sourceHeight / Math.max(1, sample.cropHeight);
  const rotated = Math.abs(sample.rotation) >= 3;

  // Keep speech-bubble expanded boxes when text is straight so translated lines stay roomy.
  if (!rotated && region.bubbleBbox) {
    return { bbox: region.bbox, shape: region.shape };
  }

  const realInkW = sample.inkWidth * scaleX;
  const realInkH = sample.inkHeight * scaleY;
  const padX = Math.max(12, Math.round(realInkW * 0.16));
  const padY = Math.max(10, Math.round(realInkH * 0.22));
  const fitW = rotated
    ? Math.max(24, Math.round(realInkW + padX * 2))
    : Math.max(Math.round(region.bbox[2] - region.bbox[0]), Math.round(realInkW + padX * 2));
  const fitH = rotated
    ? Math.max(20, Math.round(realInkH + padY * 2))
    : Math.max(Math.round(realInkH + padY * 2), Math.round(sourceHeight));

  const centerX = (sourceBox[0] + sourceBox[2]) / 2 + sample.centerOffsetX * scaleX;
  const centerY = (sourceBox[1] + sourceBox[3]) / 2 + sample.centerOffsetY * scaleY;
  const maxW = imageBounds?.width ?? Math.max(region.bbox[2], Math.round(centerX + fitW / 2));
  const maxH = imageBounds?.height ?? Math.max(region.bbox[3], Math.round(centerY + fitH / 2));
  const x1 = Math.max(0, Math.min(maxW - 8, Math.round(centerX - fitW / 2)));
  const y1 = Math.max(0, Math.min(maxH - 8, Math.round(centerY - fitH / 2)));
  const x2 = Math.max(x1 + 8, Math.min(maxW, x1 + fitW));
  const y2 = Math.max(y1 + 8, Math.min(maxH, y1 + fitH));
  const shapeKind = rotated ? 'square' : (region.shape?.kind ?? 'square');
  return {
    bbox: [x1, y1, x2, y2],
    shape: createDefaultTypographyShape(x2 - x1, y2 - y1, shapeKind, 'refined'),
  };
};

export function matchOriginalStyle(
  region: AioTextRegion,
  sample: OriginalLetteringSample | null,
  imageBounds?: { width: number; height: number },
): AioTextRegion {
  const style = region.renderStyle;
  if (!style || isRegionFieldLocked(region, 'style')) return region;
  const mode = resolveRenderTextMode(region);
  const darkBubble = mode === 'text_inside_black_bubble';
  const ink =
    region.detectedForegroundRgb ?? sample?.foreground ?? (darkBubble ? [255, 255, 255] : [20, 20, 20]);
  const color = rgbTripletToHexValue(ink);
  const light = ink[0] * 0.299 + ink[1] * 0.587 + ink[2] * 0.114 > 140;
  const sourceBox = region.textBbox ?? region.bbox;
  const sourceHeight = Math.max(1, sourceBox[3] - sourceBox[1]);
  const lines = sample?.lines ?? region.recognizedText?.trim().split(/\r?\n/).length ?? 1;
  const measuredLineHeight = sample
    ? sample.avgLineHeight * (sourceHeight / Math.max(1, sample.cropHeight))
    : sourceHeight / Math.max(1, lines);
  const fontSize = Math.min(
    FONT_SIZE_LIMIT,
    Math.max(RENDER_SIZE_MIN, Math.round(measuredLineHeight * 1.12)),
  );
  const hasHalo = sample?.outlineColor !== null && sample?.outlineColor !== undefined;
  const outline = hasHalo || mode === 'text_sfx' || mode === 'text_free' || light !== darkBubble;
  const outlineColor = sample?.outlineColor
    ? rgbTripletToHexValue(sample.outlineColor)
    : light
      ? '#111111'
      : '#ffffff';
  const rotation = sample ? Math.round(sample.rotation) : style.rotation;
  const fittedGeometry = fitRegionGeometryToSample(region, sample, imageBounds);

  return {
    ...region,
    bbox: fittedGeometry.bbox,
    shape: fittedGeometry.shape,
    stylePresetId: null,
    renderStyle: applyDetectedGradientToStyle(region, {
      ...style,
      fontSize,
      minFontSize: RENDER_SIZE_MIN,
      autoFontSize: true,
      alignment: 'center',
      rotation,
      skewX: Math.abs(rotation) >= 3 ? 0 : style.skewX,
      skewY: Math.abs(rotation) >= 3 ? 0 : style.skewY,
      bold: sample?.bold ?? style.bold,
      color,
      fillCssValue: color,
      gradientEnabled: false,
      detectGradient: true,
      outlineColor,
      outlineWidth: outline ? Math.min(10, Math.max(1, Math.round(fontSize / 18))) : 0,
      outlineOpacity: 1,
      textEffectPreset: 'none',
      textEffectBaseSnapshot: null,
      shadowEnabled: false,
    }),
  };
}
