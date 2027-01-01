import { describe, expect, it } from 'vitest';
import type { AioTextRegion } from '../types/dashboard.types';
import { DEFAULT_RENDER_STYLE } from '../constants/dashboard.constants';
import { matchOriginalStyle, sampleLettering } from './matchOriginal';

const makeImageData = (
  width: number,
  height: number,
  fill: [number, number, number],
  draw?: (setPixel: (x: number, y: number, rgb: [number, number, number]) => void) => void,
): ImageData => {
  const data = new Uint8ClampedArray(width * height * 4);
  const setPixel = (x: number, y: number, rgb: [number, number, number]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    data[offset] = rgb[0];
    data[offset + 1] = rgb[1];
    data[offset + 2] = rgb[2];
    data[offset + 3] = 255;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      setPixel(x, y, fill);
    }
  }
  draw?.(setPixel);
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
};

const baseRegion = (overrides: Partial<AioTextRegion> = {}): AioTextRegion => ({
  id: 'r-1',
  bbox: [10, 20, 150, 120],
  score: 0.95,
  source: 'model',
  modelKey: 'det',
  detectedRenderMode: 'text_bubble',
  recognizedText: 'Line 1\nLine 2',
  translatedText: 'Hello world',
  renderStyle: { ...DEFAULT_RENDER_STYLE },
  ...overrides,
});

describe('sampleLettering', () => {
  it('samples dark lettering on a flat white bubble without a false-positive outline', () => {
    const img = makeImageData(60, 40, [250, 250, 250], (setPixel) => {
      for (let y = 10; y < 18; y++) {
        for (let x = 10; x < 50; x++) setPixel(x, y, [15, 15, 15]);
      }
      for (let y = 24; y < 32; y++) {
        for (let x = 10; x < 50; x++) setPixel(x, y, [15, 15, 15]);
      }
    });
    const sample = sampleLettering(img);
    expect(sample).not.toBeNull();
    expect(sample?.lines).toBe(2);
    expect(sample?.outlineColor).toBeNull();
    expect(sample?.foreground[0]).toBeLessThan(30);
  });

  it('detects a bright white outline halo around dark text on a mid-tone spiky bubble', () => {
    const img = makeImageData(80, 50, [175, 185, 180], (setPixel) => {
      for (let y = 14; y < 34; y++) {
        for (let x = 14; x < 66; x++) setPixel(x, y, [252, 252, 252]);
      }
      for (let y = 18; y < 30; y++) {
        for (let x = 18; x < 62; x++) setPixel(x, y, [12, 12, 12]);
      }
    });
    const sample = sampleLettering(img);
    expect(sample).not.toBeNull();
    expect(sample?.outlineColor).not.toBeNull();
    expect(sample?.outlineColor?.[0]).toBeGreaterThan(240);
  });

  it('samples light lettering on a mid-tone purple system panel (background > 128)', () => {
    const img = makeImageData(80, 60, [160, 125, 220], (setPixel) => {
      for (let y = 12; y < 20; y++) {
        for (let x = 12; x < 68; x++) setPixel(x, y, [252, 240, 255]);
      }
      for (let y = 34; y < 42; y++) {
        for (let x = 12; x < 68; x++) setPixel(x, y, [252, 240, 255]);
      }
    });
    const sample = sampleLettering(img);
    expect(sample).not.toBeNull();
    expect(sample?.lines).toBe(2);
    expect(sample?.foreground[0]).toBeGreaterThan(235);
    expect(sample?.outlineColor).toBeNull();
  });
});

describe('matchOriginalStyle', () => {
  it('applies detected white halo outline even inside a normal text_bubble classification', () => {
    const next = matchOriginalStyle(baseRegion(), {
      foreground: [15, 15, 15],
      lines: 2,
      bold: true,
      outlineColor: [255, 255, 255],
    });
    expect(next.renderStyle?.bold).toBe(true);
    expect(next.renderStyle?.color).toBe('#0f0f0f');
    expect(next.renderStyle?.outlineWidth).toBeGreaterThan(0);
    expect(next.renderStyle?.outlineColor).toBe('#ffffff');
    expect(next.renderStyle?.fontSize).toBe(50);
  });

  it('keeps style untouched when the style field is locked', () => {
    const locked = baseRegion({ lockedFields: { style: true } });
    expect(matchOriginalStyle(locked, null)).toBe(locked);
  });
});
