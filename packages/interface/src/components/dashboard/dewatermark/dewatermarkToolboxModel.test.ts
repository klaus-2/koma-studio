import { describe, expect, it } from 'vitest';

import {
  alignmentHintKey,
  alignmentLabelKey,
  canEstimateWatermark,
  matchScorePercent,
  pageStatusLabelKey,
  parseDewatermarkAlignment,
} from './dewatermarkToolboxModel';
import { DEWATERMARK_ALIGNMENTS } from './dewatermarkTypes';

describe('dewatermarkToolboxModel', () => {
  it('parses only the supported alignment modes', () => {
    for (const alignment of DEWATERMARK_ALIGNMENTS) {
      expect(parseDewatermarkAlignment(alignment)).toBe(alignment);
      expect(alignmentLabelKey(alignment)).toBe(`dewatermark.alignment.${alignment}`);
      expect(alignmentHintKey(alignment)).toBe(`dewatermark.alignment.hint.${alignment}`);
    }
    expect(parseDewatermarkAlignment('auto_shift')).toBeNull();
  });

  it('maps page status to the chip label keys', () => {
    expect(pageStatusLabelKey('cleaned')).toBe('dewatermark.compare.cleaned');
    expect(pageStatusLabelKey('no_match')).toBe('dewatermark.pageStatus.noMatch');
    expect(pageStatusLabelKey('skipped')).toBe('dewatermark.pageStatus.skipped');
    expect(matchScorePercent(0.456)).toBe(46);
  });

  it('enables estimate only when the mode has enough pages and boxes', () => {
    expect(canEstimateWatermark(true, 4, 'fixed', 0)).toBe(false);
    expect(canEstimateWatermark(false, 1, 'fixed', 0)).toBe(false);
    expect(canEstimateWatermark(false, 2, 'fixed', 0)).toBe(true);
    expect(canEstimateWatermark(false, 2, 'nearby', 0)).toBe(true);
    expect(canEstimateWatermark(false, 2, 'vertical', 0)).toBe(false);
    expect(canEstimateWatermark(false, 2, 'anywhere', 1)).toBe(true);
    expect(canEstimateWatermark(false, 2, 'manual', 1)).toBe(false);
    expect(canEstimateWatermark(false, 2, 'manual', 2)).toBe(true);
    expect(canEstimateWatermark(false, 1, 'manual', 2)).toBe(true);
  });
});
