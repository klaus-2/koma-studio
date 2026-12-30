import { describe, expect, it } from 'vitest';

import {
  estimateValidationKey,
  mapDetectedBoxes,
  mapSkippedSampleIds,
  planEstimateSamples,
} from './dewatermarkSamples';
import type { DewatermarkEstimateResult, DewatermarkRoi } from './dewatermarkTypes';

const box = (x: number): DewatermarkRoi => ({ x, y: 2, width: 20, height: 10 });

describe('planEstimateSamples', () => {
  it('puts the first boxed page first, then other boxed pages, then selected samples', () => {
    const plan = planEstimateSamples(
      ['p1', 'p2', 'p3', 'p4'],
      ['p1', 'p2', 'p3', 'p4'],
      { p3: [box(3)], p2: [box(2), box(8)] },
    );

    expect(plan.imageIds).toEqual(['p2', 'p3', 'p1', 'p4']);
    expect(plan.boxes).toEqual([
      { pageIndex: 0, ...box(2) },
      { pageIndex: 0, ...box(8) },
      { pageIndex: 1, ...box(3) },
    ]);
  });

  it('uses the first selected sample when no page has a box', () => {
    const plan = planEstimateSamples(['p1', 'p2', 'p3'], ['p3', 'p1'], {});
    expect(plan.imageIds).toEqual(['p1', 'p3']);
    expect(plan.boxes).toEqual([]);
  });

  it('keeps every selected page and places late references first', () => {
    const chapterIds = Array.from({ length: 100 }, (_, index) => 'p' + (index + 1));
    const boxesByImage = { p100: [box(1)], p99: [box(2)] };
    const plan = planEstimateSamples(chapterIds, chapterIds, boxesByImage);
    expect(plan.imageIds).toEqual(['p99', 'p100', ...chapterIds.slice(0, 98)]);
    expect(plan.boxes).toEqual([{ pageIndex: 0, ...box(2) }, { pageIndex: 1, ...box(1) }]);
    expect(planEstimateSamples(chapterIds, ['p34', 'p99'], boxesByImage).imageIds).toEqual(['p99', 'p34']);
  });
});

describe('estimateValidationKey', () => {
  it('requires boxes for manual, vertical, and anywhere modes', () => {
    expect(estimateValidationKey('manual', 1, 4)).toBe('dewatermark.error.manualNeedsBoxes');
    expect(estimateValidationKey('vertical', 0, 4)).toBe('dewatermark.error.boxRequired');
    expect(estimateValidationKey('anywhere', 0, 4)).toBe('dewatermark.error.boxRequired');
    expect(estimateValidationKey('fixed', 0, 1)).toBe('dewatermark.error.minSamples');
    expect(estimateValidationKey('nearby', 0, 2)).toBeNull();
    expect(estimateValidationKey('manual', 2, 2)).toBeNull();
    expect(estimateValidationKey('manual', 2, 1)).toBeNull();
  });
});

describe('estimate mapping', () => {
  it('maps skipped pages and detected boxes through the sent sample order', () => {
    const estimate: DewatermarkEstimateResult = {
      templateId: 'tpl',
      bbox: { x: 10, y: 20, width: 30, height: 40 },
      sampleCount: 2,
      referenceWidth: 100,
      referenceHeight: 100,
      coverageRatio: 0.2,
      meanAlpha: 0.3,
      maxAlpha: 0.4,
      confidence: 0.9,
      alphaPreviewDataUrl: 'data:image/png;base64,AA==',
      colorPreviewDataUrl: 'data:image/png;base64,AA==',
      offsets: [{ pageIndex: 1, dx: 3, dy: -2, score: 0.8 }],
      skippedPages: [0, 9],
      warnings: [],
    };

    expect(mapSkippedSampleIds(estimate.skippedPages, ['a', 'b'])).toEqual(['a']);
    expect(mapDetectedBoxes(estimate, ['a', 'b'])).toEqual({
      b: { x: 13, y: 18, width: 30, height: 40 },
    });
  });
});
