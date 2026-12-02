export const SPARSE_TILE_SIZE = 64;

export interface SparseTileBlobEntry {
  readonly tileX: number;
  readonly tileY: number;
  readonly sha256: string;
}

export interface SparseLayerManifest {
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly SparseTileBlobEntry[];
}

export interface LazyPageMaterializer<T> {
  get(pageId: string): T | undefined;
  put(pageId: string, value: T): void;
  evictAll(): void;
  loadedIds(): string[];
}

const computeFnv1aShaLikeDigest = (bytes: Uint8Array): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= b + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${bytes.length}`;
};

export class KomaContentAddressedStore {
  private readonly blobs = new Map<string, Uint8Array>();

  put(bytes: Uint8Array): string {
    const hash = computeFnv1aShaLikeDigest(bytes);
    if (!this.blobs.has(hash)) {
      this.blobs.set(hash, new Uint8Array(bytes));
    }
    return hash;
  }

  get(hash: string): Uint8Array | undefined {
    return this.blobs.get(hash);
  }

  has(hash: string): boolean {
    return this.blobs.has(hash);
  }

  get uniqueBlobCount(): number {
    return this.blobs.size;
  }
}

export const encodeSparseTiles64 = (
  store: KomaContentAddressedStore,
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): SparseLayerManifest => {
  const tiles: SparseTileBlobEntry[] = [];
  for (let y0 = 0; y0 < height; y0 += SPARSE_TILE_SIZE) {
    const th = Math.min(SPARSE_TILE_SIZE, height - y0);
    for (let x0 = 0; x0 < width; x0 += SPARSE_TILE_SIZE) {
      const tw = Math.min(SPARSE_TILE_SIZE, width - x0);
      const buf = new Uint8Array(tw * th * 4);
      let nonZero = false;
      for (let row = 0; row < th; row += 1) {
        const srcStart = ((y0 + row) * width + x0) * 4;
        const slice = rgba.subarray(srcStart, srcStart + tw * 4);
        buf.set(slice, row * tw * 4);
        if (!nonZero) {
          for (let k = 0; k < slice.length; k += 1) {
            if ((slice[k] ?? 0) !== 0) {
              nonZero = true;
              break;
            }
          }
        }
      }
      if (!nonZero) continue;
      const sha256 = store.put(buf);
      tiles.push({
        tileX: Math.floor(x0 / SPARSE_TILE_SIZE),
        tileY: Math.floor(y0 / SPARSE_TILE_SIZE),
        sha256,
      });
    }
  }
  return { width, height, tiles };
};

export const decodeSparseTiles64 = (
  store: KomaContentAddressedStore,
  manifest: SparseLayerManifest,
): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(manifest.width * manifest.height * 4);
  for (const tile of manifest.tiles) {
    const raw = store.get(tile.sha256);
    if (!raw) continue;
    const x0 = tile.tileX * SPARSE_TILE_SIZE;
    const y0 = tile.tileY * SPARSE_TILE_SIZE;
    const tw = Math.min(SPARSE_TILE_SIZE, manifest.width - x0);
    const th = Math.min(SPARSE_TILE_SIZE, manifest.height - y0);
    for (let row = 0; row < th; row += 1) {
      const srcStart = row * tw * 4;
      const dstStart = ((y0 + row) * manifest.width + x0) * 4;
      out.set(raw.subarray(srcStart, srcStart + tw * 4), dstStart);
    }
  }
  return out;
};

export const createLazyPageMaterializer = <T>(
  maxLoadedPages = 12,
): LazyPageMaterializer<T> => {
  const cap = Math.max(1, maxLoadedPages);
  const cache = new Map<string, T>();

  return {
    get(pageId: string): T | undefined {
      const found = cache.get(pageId);
      if (found === undefined) return undefined;
      cache.delete(pageId);
      cache.set(pageId, found);
      return found;
    },
    put(pageId: string, value: T): void {
      if (cache.has(pageId)) cache.delete(pageId);
      cache.set(pageId, value);
      while (cache.size > cap) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    },
    evictAll(): void {
      cache.clear();
    },
    loadedIds(): string[] {
      return Array.from(cache.keys());
    },
  };
};
