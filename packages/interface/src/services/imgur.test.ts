import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopModelsApi } from '@shared/desktop-api';
import type { ImgurUploadItemInput } from '../../../../packages/types/src/imgur';

import { setDesktopBridgeProvider } from '../lib/desktop-bridge';
import { createDesktopBridgeStub } from '../testing/desktop-bridge-stub';
import { runWithConcurrency } from '../utils/concurrency';
import { preprocessImgurImageFiles, uploadImgurImages } from './imgur';

const modelsStub: DesktopModelsApi = {
  listInstalled: async () => [],
  getDiskSpace: async () => ({ freeBytes: 1024 ** 3, totalBytes: 1024 ** 3, path: 'mock' }),
  checkUpdates: async () => [],
  download: async () => ({ queued: true, queueLength: 1 }),
  importOnnx: async () => {
    throw new Error('not used');
  },
  cancel: async () => undefined,
  cancelAll: async () => undefined,
  uninstall: async () => undefined,
  listActive: async () => ({ known: false }),
  on: async () => true,
  off: () => undefined,
};

describe('imgur batch concurrency and chunked upload', () => {
  afterEach(() => {
    setDesktopBridgeProvider(null);
  });

  it('caps concurrent preprocessing to the configured concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const indices = Array.from({ length: 20 }, (_, i) => i);

    const out = await runWithConcurrency(indices, 4, async (idx) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return idx * 2;
    });

    expect(peak).toBeLessThanOrEqual(4);
    expect(out).toEqual(indices.map((i) => i * 2));
  });

  it('preprocesses multiple files with progress callback', async () => {
    const files = Array.from(
      { length: 5 },
      (_, i) => new File([new Uint8Array([1, 2, 3, i])], `page-${i}.png`, { type: 'image/png' }),
    );
    const progress: Array<[number, number]> = [];
    const items = await preprocessImgurImageFiles(files, {
      concurrency: 2,
      onProgress: (done, total) => progress.push([done, total]),
    });

    expect(items).toHaveLength(5);
    expect(progress).toHaveLength(5);
    expect(progress.at(-1)).toEqual([5, 5]);
  });

  it('splits large uploads into chunks and aggregates results in order', async () => {
    const uploadImagesMock = vi.fn(async (payload: { items: ImgurUploadItemInput[] }) => ({
      items: payload.items.map((item) => ({
        id: item.id,
        fileName: item.fileName,
        mimeType: item.mimeType,
        altText: item.altText ?? '',
        directUrl: `https://i.imgur.com/${item.id}.png`,
        deleteHash: '',
        keyLabel: 'primary',
      })),
      rateLimit: {
        limitPerHour: 50,
        usedThisHour: payload.items.length,
        remainingThisHour: 50 - payload.items.length,
        resetsAt: null,
      },
    }));

    setDesktopBridgeProvider({
      desktop: {
        ...createDesktopBridgeStub(modelsStub),
        api: {
          ...createDesktopBridgeStub(modelsStub).api,
          imgur: {
            loadConfig: vi.fn(),
            saveConfig: vi.fn(),
            uploadImages: uploadImagesMock,
          },
        },
      },
    });

    const items: ImgurUploadItemInput[] = Array.from({ length: 5 }, (_, i) => ({
      id: `item-${i}`,
      fileName: `page-${i}.png`,
      mimeType: 'image/png',
      contentBase64: 'AQID',
      altText: `page-${i}`,
      byteLength: 3,
    }));
    const progress: Array<[number, number]> = [];

    const result = await uploadImgurImages(
      { items },
      { chunkSize: 2, onProgress: (done, total) => progress.push([done, total]) },
    );

    expect(uploadImagesMock).toHaveBeenCalledTimes(3);
    expect(result.items.map((item) => item.id)).toEqual([
      'item-0',
      'item-1',
      'item-2',
      'item-3',
      'item-4',
    ]);
    expect(progress).toEqual([
      [2, 5],
      [4, 5],
      [5, 5],
    ]);
  });
});
