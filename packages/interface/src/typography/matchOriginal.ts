import type { AioTextRegion, LoadedImage } from '../types/dashboard.types';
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

export function sampleLettering({ data, width, height }: ImageData): OriginalLetteringSample | null {
  const total = width * height;
  if (total === 0) return null;
  const histogram = new Uint32Array(256);
  const levels = new Uint8Array(total);
  for (let pixel = 0; pixel < total; pixel++) {
    const offset = pixel * 4;
    const level = Math.round((data[offset] ?? 0) * 0.299 + (data[offset + 1] ?? 0) * 0.587 + (data[offset + 2] ?? 0) * 0.114);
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
  const coverThreshold = Math.max(35, Math.round(peak * 0.4));
  const inkThreshold = Math.max(45, Math.round(peak * 0.6));
  const inkMask = new Uint8Array(total);
  const ink: Rgb = [0, 0, 0];
  let count = 0;
  let strokeRuns = 0;
  let lines = 0;
  let activeRows = 0;
  let gap = 2;
  for (let row = 0; row < height; row++) {
    let covered = 0;
    let inRun = false;
    for (let column = 0; column < width; column++) {
      const pixel = row * width + column;
      const diff = lightInk ? (levels[pixel] ?? 0) - background : background - (levels[pixel] ?? 0);
      if (diff >= coverThreshold) covered++;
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
    if (covered < width * 0.035) {
      gap++;
    } else {
      if (gap >= 2) lines++;
      gap = 0;
      activeRows++;
    }
  }
  if (count < total * 0.005 || count > total * 0.5 || !lines || activeRows === 0) return null;
  const foreground: Rgb = [ink[0] / count, ink[1] / count, ink[2] / count];
  const outlineColor = sampleHaloOutline(data, levels, inkMask, width, height, background, lightInk);
  const avgLineHeight = activeRows / lines;
  const avgStrokeWidth = strokeRuns > 0 ? count / strokeRuns : 0;
  const bold = count / (width * activeRows) > 0.28 || (avgLineHeight > 0 && avgStrokeWidth / avgLineHeight >= 0.14);
  return { foreground, lines, bold, outlineColor };
}

export async function readOriginalLettering(image: LoadedImage, region: AioTextRegion) {
  const [left, top, right, bottom] = region.bbox;
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1 || image.rotation !== 0 || !globalThis.createImageBitmap) return null;
  const scale = Math.min(1, 320 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  const bitmap = await createImageBitmap(await image.file.toBlob(), Math.floor(left), Math.floor(top), Math.ceil(width), Math.ceil(height));
  try {
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return sampleLettering(context.getImageData(0, 0, canvas.width, canvas.height));
  } finally {
    bitmap.close();
  }
}

export function matchOriginalStyle(region: AioTextRegion, sample: OriginalLetteringSample | null): AioTextRegion {
  const style = region.renderStyle;
  if (!style || isRegionFieldLocked(region, 'style')) return region;
  const mode = resolveRenderTextMode(region);
  const darkBubble = mode === 'text_inside_black_bubble';
  const ink = region.detectedForegroundRgb ?? sample?.foreground ?? (darkBubble ? [255, 255, 255] : [20, 20, 20]);
  const color = rgbTripletToHexValue(ink);
  const light = ink[0] * 0.299 + ink[1] * 0.587 + ink[2] * 0.114 > 140;
  const lines = sample?.lines ?? region.recognizedText?.trim().split(/\r?\n/).length ?? 1;
  const height = region.bbox[3] - region.bbox[1];
  const fontSize = Math.min(FONT_SIZE_LIMIT, Math.max(RENDER_SIZE_MIN, Math.round(height / lines)));
  const hasHalo = sample?.outlineColor !== null && sample?.outlineColor !== undefined;
  const outline = hasHalo || mode === 'text_sfx' || mode === 'text_free' || light !== darkBubble;
  const outlineColor = sample?.outlineColor
    ? rgbTripletToHexValue(sample.outlineColor)
    : light ? '#111111' : '#ffffff';
  return {
    ...region,
    stylePresetId: null,
    renderStyle: applyDetectedGradientToStyle(region, {
      ...style,
      fontSize,
      minFontSize: RENDER_SIZE_MIN,
      autoFontSize: true,
      alignment: 'center',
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
