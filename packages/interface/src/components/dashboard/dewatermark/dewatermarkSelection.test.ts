import { describe, expect, it } from 'vitest';

import { applyIdRange, idsInPageRange, idsWithBoxes, toggleIdInList } from './dewatermarkSelection';

describe('dewatermarkSelection', () => {
  it('returns the inclusive page range in chapter order', () => {
    expect(idsInPageRange(['p1', 'p2', 'p3', 'p4'], 'p4', 'p2')).toEqual(['p2', 'p3', 'p4']);
    expect(idsInPageRange(['p1', 'p2'], 'missing', 'p2')).toEqual([]);
  });

  it('includes or excludes a range without dropping unrelated pages', () => {
    expect(applyIdRange(['p1'], ['p2', 'p3'], true)).toEqual(['p1', 'p2', 'p3']);
    expect(applyIdRange(['p1', 'p2', 'p3'], ['p2', 'p3'], false)).toEqual(['p1']);
  });

  it('toggles one identifier', () => {
    expect(toggleIdInList(['p1'], 'p2')).toEqual(['p1', 'p2']);
    expect(toggleIdInList(['p1', 'p2'], 'p1')).toEqual(['p2']);
  });

  it('keeps only pages that still have repair boxes', () => {
    const box = { x: 1, y: 2, width: 8, height: 6 };
    const boxesByImage = { p1: [box], p3: [box, box], p4: [] };
    expect(idsWithBoxes(['p1', 'p2', 'p3', 'p4'], boxesByImage)).toEqual(['p1', 'p3']);
    expect(idsWithBoxes(['p4', 'p3', 'p2'], boxesByImage)).toEqual(['p3']);
  });
});
