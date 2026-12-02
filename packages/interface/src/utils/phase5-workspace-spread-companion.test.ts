import { describe, expect, it } from 'vitest';
import {
  KomaContentAddressedStore,
  createLazyPageMaterializer,
  decodeSparseTiles64,
  encodeSparseTiles64,
} from '../workspace/komaDeduplicatedStore';
import { buildBookSpreads } from '../components/dashboard/book-spread/bookSpreadModel';
import { isValidLoopbackEndpoint } from '../../../../apps/browser-extension/src/pairing';

describe('Phase 5 Workspace Deduplication, Book Spread & MV3 Companion', () => {
  it('deduplicates sparse 64x64 tiles and evicts LRU materialized pages', () => {
    const store = new KomaContentAddressedStore();
    const rgba = new Uint8ClampedArray(128 * 128 * 4);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const p1 = (y * 128 + x) * 4;
        rgba[p1] = 180;
        rgba[p1 + 3] = 255;
        const p2 = (y * 128 + (x + 64)) * 4;
        rgba[p2] = 180;
        rgba[p2 + 3] = 255;
      }
    }
    const manifest = encodeSparseTiles64(store, rgba, 128, 128);
    expect(manifest.tiles.length).toBe(2);
    expect(store.uniqueBlobCount).toBe(1);

    const restored = decodeSparseTiles64(store, manifest);
    expect(restored[0]).toBe(180);
    expect(restored[(100 * 128 + 10) * 4 + 3]).toBe(0);

    const lru = createLazyPageMaterializer<string>(2);
    lru.put('p1', 'a');
    lru.put('p2', 'b');
    lru.get('p1');
    lru.put('p3', 'c');
    expect(lru.loadedIds()).toEqual(['p1', 'p3']);
  });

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
