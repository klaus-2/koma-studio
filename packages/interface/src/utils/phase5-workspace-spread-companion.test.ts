import { describe, expect, it } from 'vitest';
import { buildBookSpreads } from '../components/dashboard/book-spread/bookSpreadModel';
import { isValidLoopbackEndpoint } from '../../../../apps/browser-extension/src/pairing';

describe('Phase 5 Book Spread & MV3 Companion', () => {
  it('builds RTL/LTR book spreads with optional isolated cover', () => {
    const pages = ['cover', 'p2', 'p3', 'p4'];
    const rtlIsolated = buildBookSpreads(pages, { direction: 'rtl', isolateCover: true });
    expect(rtlIsolated).toEqual([
      { index: 0, left: 'cover', right: null },
      { index: 1, left: 'p3', right: 'p2' },
      { index: 2, left: null, right: 'p4' },
    ]);

    const ltrAll = buildBookSpreads(pages, { direction: 'ltr', isolateCover: false });
    expect(ltrAll).toEqual([
      { index: 0, left: 'cover', right: 'p2' },
      { index: 1, left: 'p3', right: 'p4' },
    ]);
  });

  it('validates MV3 companion loopback endpoints strictly', () => {
    expect(isValidLoopbackEndpoint('http://127.0.0.1:8001')).toBe(true);
    expect(isValidLoopbackEndpoint('http://localhost:8001')).toBe(true);
    expect(isValidLoopbackEndpoint('https://evil.example.com')).toBe(false);
    expect(isValidLoopbackEndpoint('http://192.168.1.50:8001')).toBe(false);
  });
});
