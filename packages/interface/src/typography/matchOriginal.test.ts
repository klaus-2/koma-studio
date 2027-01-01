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
  it('detects tilted text rotation and unrotated ink span for angled lettering', () => {
    const width = 140;
    const height = 120;
    const angleDeg = -25;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const cx = width / 2;
    const cy = height / 2;
    const img = makeImageData(width, height, [15, 15, 18], (setPixel) => {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const dx = x - cx;
          const dy = y - cy;
          // Rotate back by -angleDeg to draw two horizontal bands in rotated space
          const u = dx * cos + dy * sin;
          const v = -dx * sin + dy * cos;
          const inLine1 = u >= -48 && u <= 48 && v >= -26 && v <= -10;
          const inLine2 = u >= -42 && u <= 42 && v >= 8 && v <= 22;
          if (inLine1 || inLine2) setPixel(x, y, [245, 245, 245]);
        }
      }
    });
    const sample = sampleLettering(img);
    expect(sample).not.toBeNull();
    expect(sample?.rotation).toBeLessThan(-20);
    expect(sample?.rotation).toBeGreaterThan(-30);
    expect(sample?.lines).toBe(2);
    expect(sample?.inkWidth).toBeGreaterThan(80);
    expect(sample?.inkHeight).toBeLessThan(65);
  });
});

describe('matchOriginalStyle', () => {
  it('applies detected white halo outline and fits size from measured line height', () => {
    const next = matchOriginalStyle(baseRegion({ bubbleBbox: [0, 0, 200, 160] }), {
      foreground: [15, 15, 15],
      lines: 2,
      bold: true,
      outlineColor: [255, 255, 255],
      rotation: 0,
      inkWidth: 110,
      inkHeight: 80,
      avgLineHeight: 36,
      centerOffsetX: 0,
      centerOffsetY: 0,
      cropWidth: 140,
      cropHeight: 100,
    });
    expect(next.renderStyle?.bold).toBe(true);
    expect(next.renderStyle?.color).toBe('#0f0f0f');
    expect(next.renderStyle?.outlineWidth).toBeGreaterThan(0);
    expect(next.renderStyle?.outlineColor).toBe('#ffffff');
    expect(next.renderStyle?.fontSize).toBe(40);
    expect(next.renderStyle?.rotation).toBe(0);
    expect(next.bbox).toEqual([10, 20, 150, 120]);
  });

  it('rotates and auto-fits box geometry to angled original lettering without manual resizing', () => {
    const region = baseRegion({
      bbox: [190, 352, 339, 477],
      detectedRenderMode: 'text_free',
    });
    const next = matchOriginalStyle(
      region,
      {
        foreground: [248, 248, 248],
        lines: 2,
        bold: false,
        outlineColor: null,
        rotation: -25.5,
        inkWidth: 117,
        inkHeight: 67,
        avgLineHeight: 27,
        centerOffsetX: 0,
        centerOffsetY: 0,
        cropWidth: 149,
        cropHeight: 125,
      },
      { width: 763, height: 873 },
    );
    expect(next.renderStyle?.rotation).toBe(-25);
    expect(next.renderStyle?.fontSize).toBe(30);
    expect(next.renderStyle?.autoFontSize).toBe(true);
    expect(next.shape?.kind).toBe('square');
    // Unrotated height should be tighter than the diagonal 125px box
    expect(next.bbox[3] - next.bbox[1]).toBeLessThan(125);
    expect(next.bbox[2] - next.bbox[0]).toBeGreaterThan(120);
  });

  it('keeps style untouched when the style field is locked', () => {
    const locked = baseRegion({ lockedFields: { style: true } });
    expect(matchOriginalStyle(locked, null)).toBe(locked);
  });
});
