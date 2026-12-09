import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  canvasToManagedBlobUrl,
  getManagedBlob,
  getManagedBlobFingerprint,
  isManagedBlobUrl,
  registerManagedBlobUrl,
  releaseManagedBlobUrl,
  retainManagedBlobUrl,
} from './managedBlobUrl';

const created = vi.fn((_blob: Blob) => 'blob:managed-test');
const revoked = vi.fn((_url: string) => undefined);

beforeAll(() => {
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: created });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoked });
});

afterEach(() => {
  vi.clearAllMocks();
  created.mockImplementation(() => `blob:managed-${Math.random()}`);
});

describe('managed blob URLs', () => {
  it('registers a blob with a fingerprint and resolves it in O(1)', () => {
    const blob = new Blob(['alpha'], { type: 'image/png' });
    const url = registerManagedBlobUrl(blob);
    expect(getManagedBlob(url)).toBe(blob);
    expect(getManagedBlobFingerprint(url)).toContain(':5:');
    expect(isManagedBlobUrl(url)).toBe(true);
    releaseManagedBlobUrl(url);
  });

  it('retains and releases by reference count and is safe on double-release', () => {
    const url = registerManagedBlobUrl(new Blob(['beta']));
    retainManagedBlobUrl(url);
    releaseManagedBlobUrl(url);
    expect(isManagedBlobUrl(url)).toBe(true);
    releaseManagedBlobUrl(url);
    expect(isManagedBlobUrl(url)).toBe(false);
    releaseManagedBlobUrl(url);
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(revoked).toHaveBeenCalledWith(url);
  });

  it('ignores unregistered and data URLs', () => {
    expect(() => releaseManagedBlobUrl('data:image/png;base64,AA')).not.toThrow();
    expect(() => retainManagedBlobUrl('blob:unknown')).not.toThrow();
  });

  it('changes fingerprint when a new blob is registered', () => {
    const first = registerManagedBlobUrl(new Blob(['first']));
    const second = registerManagedBlobUrl(new Blob(['second']));
    expect(getManagedBlobFingerprint(first)).not.toBe(getManagedBlobFingerprint(second));
    releaseManagedBlobUrl(first);
    releaseManagedBlobUrl(second);
  });

  it('creates a managed URL from a canvas', async () => {
    const blob = new Blob(['canvas']);
    const canvas = {
      toBlob: (callback: BlobCallback): void => callback(blob),
    } as unknown as HTMLCanvasElement;
    const url = await canvasToManagedBlobUrl(canvas);
    expect(getManagedBlob(url)).toBe(blob);
    releaseManagedBlobUrl(url);
  });
});
