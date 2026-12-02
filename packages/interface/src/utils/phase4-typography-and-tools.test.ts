import { describe, expect, it } from 'vitest';
import {
  computePageMedianFontSize,
  estimateOcrProjectionLineSpacing,
  wrapLinesDiamondDP,
} from './renderText.measure.horizontal';
import {
  applyInkBrushFilterToImageData,
  applyVerticalKinsoku,
  buildCubicBezierArcLengthLut,
  computeHomographyMatrix,
  computeWarpOffset,
  parseRubySegments,
  sampleBezierAtDistance,
  toCssMatrix3d,
  tokenizeTateChuYoko,
} from './renderText.warp';
import {
  computeConcentricStrokeWidths,
  isLightRgbColor,
} from './renderText.draw';
import {
  applyLayoutAutoFixes,
  buildReferenceStyleRecipe,
  reviewRegionLayout,
} from '../typography/layoutReview';
import {
  alignRegions,
  applyRedactionBoxesToImageData,
  computeAutoPanAnchorOffset,
  distributeRegions,
  extractTouchedMaskComponents,
  findRegionsIntersectedByStroke,
  planStrikeThroughAction,
  resolveErgonomicShortcutAction,
} from './manualEditorTools';
import { solvePoissonTileRedBlackSOR } from '../components/dashboard/cleaner/poissonHealingSolver';
import {
  applyGlobalReplacements,
  preserveCaseReplace,
} from '../components/dashboard/search-replace/searchReplaceEngine';
import {
  parseBatchPresetYaml,
  previewConditionalBatch,
  serializeBatchPresetYaml,
} from '../components/dashboard/batch-editor/conditionalBatchEngine';
import type { AioTextRegion } from '../types/dashboard.types';
import type { RenderTextStyle } from '../typography/renderStyle';

const makeStyle = (overrides: Partial<RenderTextStyle> = {}): RenderTextStyle => ({
  fontFamily: 'Arial',
  fontSize: 16,
  minFontSize: 8,
  autoFontSize: true,
  lineSpacing: 1.2,
  textOrientation: 'horizontal',
  textPathMode: 'normal',
  circularRadiusScale: 0.78,
  circularStartAngle: -90,
  circularLetterSpacing: 1,
  rotation: 0,
  skewX: 0,
  skewY: 0,
  alignment: 'center',
  bold: false,
  italic: false,
  uppercase: false,
  underline: false,
  opacity: 1,
  shadowEnabled: false,
  shadowColor: '#000000',
  shadowGradientEnabled: false,
  shadowGradientStartColor: '#000000',
  shadowGradientEndColor: '#000000',
  shadowGradientAngle: 90,
  shadowOpacity: 1,
  shadowBlur: 0,
  shadowOffsetX: 0,
  shadowOffsetY: 0,
  color: '#111111',
  gradientEnabled: false,
  gradientStartColor: '#111111',
  gradientEndColor: '#111111',
  gradientAngle: 90,
  detectGradient: false,
  hyphenationEnabled: false,
  outlineColor: '#ffffff',
  outlineOpacity: 1,
  outlineWidth: 0,
  textEffectPreset: 'none',
  textEffectIntensity: 1,
  ...overrides,
});

const makeRegion = (id: string, bbox: [number, number, number, number], text = 'Hello world'): AioTextRegion => ({
  id,
  bbox,
  score: 0.9,
  source: 'model',
  modelKey: 'test',
  recognizedText: text,
  translatedText: text,
  renderText: text,
  renderStyle: makeStyle(),
});

describe('Phase 4 Typography v2', () => {
  it('packs diamond DP lines, computes median font size, and estimates line spacing', () => {
    const dp = wrapLinesDiamondDP([30, 40, 45, 35, 30], 6, [75, 110, 75], 3);
    expect(dp.length).toBe(3);
    expect(dp.flat()).toEqual([0, 1, 2, 3, 4]);
    expect(computePageMedianFontSize([14, 18, 16, 20, 16])).toBe(16);
    expect(
      estimateOcrProjectionLineSpacing([
        [0, 10, 50, 30],
        [0, 36, 50, 56],
      ]),
    ).toBeCloseTo(1.3, 2);
  });

  it('handles CJK ruby, tate-chu-yoko, kinsoku, bezier LUT, homography, warp, and ink brush', () => {
    expect(parseRubySegments('｜東京《とうきょう》へ')).toEqual([
      { base: '東京', ruby: 'とうきょう' },
      { base: 'へ', ruby: null },
    ]);
    const tcy = tokenizeTateChuYoko('第24話!?');
    expect(tcy.some((t) => t.text === '24' && t.tateChuYoko)).toBe(true);
    expect(tcy.some((t) => t.text === '!?' && t.tateChuYoko)).toBe(true);

    const kinsoku = applyVerticalKinsoku(['これは', '。テスト']);
    expect(kinsoku[0]?.endsWith('。')).toBe(true);

    const lut = buildCubicBezierArcLengthLut([0, 0], [30, 50], [70, 50], [100, 0], 50);
    const mid = sampleBezierAtDistance(lut, (lut[lut.length - 1]?.distance ?? 0) / 2);
    expect(mid.x).toBeGreaterThan(20);
    expect(mid.x).toBeLessThan(80);

    const h = computeHomographyMatrix(
      [[0, 0], [100, 0], [100, 100], [0, 100]],
      [[10, 0], [90, 0], [100, 100], [0, 100]],
    );
    expect(toCssMatrix3d(h)).toContain('matrix3d(');
    expect(computeWarpOffset(0.5, 'bend', 20).dy).toBeCloseTo(20, 4);

    const img = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i += 1) {
      img[i * 4 + 3] = 255;
    }
    applyInkBrushFilterToImageData(img, 16, 16, 0.8, 3);
    expect(img[3]).toBeLessThan(255);
  });

  it('computes concentric strokes, light RGB detection, and LayoutReviewAgent auto-fixes', () => {
    expect(computeConcentricStrokeWidths(6, 20)[0]).toBe(6);
    expect(isLightRgbColor('#f5f5f5')).toBe(true);
    expect(isLightRgbColor('#111111')).toBe(false);

    const lowContrastRegion: AioTextRegion = {
      ...makeRegion('r1', [0, 0, 100, 60], 'Light text'),
      renderStyle: makeStyle({ color: '#ffffff', outlineWidth: 0 }),
    };
    const review = reviewRegionLayout('img1', [lowContrastRegion], {
      supportedCodePoints: new Set(Array.from('Light ex').map((c) => c.codePointAt(0) ?? 0)),
    });
    expect(review.issues.some((i) => i.kind === 'low_contrast')).toBe(true);
    const fixed = applyLayoutAutoFixes([lowContrastRegion], review.proposals);
    expect(fixed[0]?.renderStyle?.outlineWidth).toBeGreaterThan(0);

    const recipe = buildReferenceStyleRecipe({
      fgRgb: [255, 220, 40],
      outlineRgb: [0, 0, 0],
      outlineWidth: 3,
      bold: true,
    });
    expect(recipe.outlineWidth).toBe(3);
    expect(recipe.bold).toBe(true);
  });
});

describe('Phase 4 Manual Tools, Search/Replace & Batch Editor', () => {
  it('runs Poisson Red-Black SOR healing and incremental mask component extraction', () => {
    const w = 16;
    const h = 16;
    const target = new Uint8ClampedArray(w * h * 4).fill(200);
    const source = new Uint8ClampedArray(w * h * 4).fill(120);
    const mask = new Uint8Array(w * h);
    mask[8 * w + 8] = 255;
    const res = solvePoissonTileRedBlackSOR({
      targetRgba: target,
      sourceRgba: source,
      mask,
      width: w,
      height: h,
      maxIterations: 40,
    });
    expect(res.cancelled).toBe(false);
    expect(res.iterations).toBe(40);

    const bigMask = new Uint8Array(200 * 200);
    bigMask[100 * 200 + 100] = 255;
    const crops = extractTouchedMaskComponents(bigMask, 200, 200, [95, 95, 105, 105], 50);
    expect(crops).toEqual([[50, 50, 151, 151]]);
  });

  it('aligns, distributes, redacts, strike-throughs, and handles ergonomic shortcuts', () => {
    const r1 = makeRegion('r1', [10, 10, 50, 30]);
    const r2 = makeRegion('r2', [30, 50, 70, 70]);
    const r3 = makeRegion('r3', [90, 90, 130, 110]);
    const aligned = alignRegions([r1, r2], new Set(['r1', 'r2']), 'left');
    expect(aligned[1]?.bbox[0]).toBe(10);

    const distributed = distributeRegions([r1, r2, r3], new Set(['r1', 'r2', 'r3']), 'horizontal');
    expect(distributed[1]?.bbox[0]).toBe(50);

    const hits = findRegionsIntersectedByStroke([r1, r2], [[20, 20], [40, 60]]);
    expect(hits).toEqual(['r1', 'r2']);
    expect(planStrikeThroughAction([r1, r2], hits, 'merge').length).toBe(1);

    const nav = resolveErgonomicShortcutAction({
      mode: 'translate',
      key: 'Enter',
      ctrlKey: true,
      activeIndex: 0,
      totalRegions: 3,
    });
    expect(nav).toEqual({ type: 'navigate_region', nextIndex: 1, autoPan: true });

    const pan = computeAutoPanAnchorOffset({
      regionBbox: [100, 100, 200, 150],
      viewportWidth: 1000,
      viewportHeight: 800,
      zoom: 1,
    });
    expect(pan.x).toBe(350);

    const rgba = new Uint8ClampedArray(10 * 10 * 4).fill(255);
    const redacted = applyRedactionBoxesToImageData(rgba, 10, 10, [
      { id: 'red-1', bbox: [2, 2, 4, 4] },
    ]);
    expect(redacted[(2 * 10 + 2) * 4]).toBe(0);
  });

  it('supports Preserve-Case regex replace with inline ranges and Conditional Batch AND/OR YAML', () => {
    expect(preserveCaseReplace('HELLO', 'world')).toBe('WORLD');
    expect(preserveCaseReplace('Hello', 'world')).toBe('World');

    const region: AioTextRegion = {
      ...makeRegion('r1', [0, 0, 100, 50], 'Hello hero!'),
      renderTextStyleRanges: [{ start: 6, end: 10, style: { bold: true } }],
    };
    const replaced = applyGlobalReplacements(
      [{ imageId: 'p1', regions: [region] }],
      {
        query: '(hero)',
        replacement: 'champion',
        useRegex: true,
        caseSensitive: false,
        wholeWord: true,
        preserveCase: true,
      },
    );
    const updated = replaced.updatedPages[0]?.regions[0];
    expect(updated?.translatedText).toBe('Hello champion!');
    expect(updated?.renderTextStyleRanges?.[0]?.end).toBe(14);
    expect(replaced.undoSnapshot.pages[0]?.regions[0]?.translatedText).toBe('Hello hero!');

    const ruleSet = {
      name: 'Low Conf Rule',
      combinator: 'AND' as const,
      rules: [
        { id: '1', field: 'text_contains' as const, value: 'hero' },
        { id: '2', field: 'confidence_gte' as const, value: '0.8' },
      ],
      action: { type: 'replace_text' as const, find: 'hero', replace: 'legend' },
    };
    const previews = previewConditionalBatch([{ imageId: 'p1', regions: [region] }], ruleSet);
    expect(previews.length).toBe(1);
    expect(previews[0]?.afterText).toBe('Hello legend!');

    const yaml = serializeBatchPresetYaml(ruleSet);
    const parsed = parseBatchPresetYaml(yaml);
    expect(parsed?.name).toBe('Low Conf Rule');
    expect(parsed?.rules.length).toBe(2);
  });
});
