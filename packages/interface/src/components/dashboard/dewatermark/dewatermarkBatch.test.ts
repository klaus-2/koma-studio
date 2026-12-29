import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { applyDewatermarkMock } = vi.hoisted(() => ({
  applyDewatermarkMock: vi.fn(),
}));

vi.mock('./dewatermarkApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dewatermarkApi')>();
  return { ...actual, applyDewatermark: applyDewatermarkMock };
});

import { createDirectPageFile } from '../../../utils/page-source';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import { buildDewatermarkZip, composeApplySettings, runDewatermarkBatch } from './dewatermarkBatch';
import type { DewatermarkApplySettings } from './dewatermarkTypes';

const DEFAULT_FILTERS = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  sharpen: 0,
  levels: { black: 0, white: 255, gamma: 1 },
  grayscale: false,
  inverted: false,
};

const makePage = (id: string, name: string): WatermarkLoadedImage => ({
  id,
  file: createDirectPageFile(new File([`orig-${id}`], name, { type: 'image/png' })),
  url: `blob:${id}`,
  thumbnailUrl: `blob:${id}`,
  width: 20,
  height: 30,
  rotation: 0,
  filters: DEFAULT_FILTERS,
});

const SETTINGS: DewatermarkApplySettings = composeApplySettings(
  { strength: 1, alphaThreshold: 0.03, dehalo: 0.25, fillOpaque: true, offsetX: 0, offsetY: 0 },
  'fixed',
  64,
  0.18,
  [],
);

let createUrlSpy: ReturnType<typeof vi.spyOn>;
let revokeUrlSpy: ReturnType<typeof vi.spyOn>;
let urlCount = 0;

beforeEach(() => {
  urlCount = 0;
  createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    urlCount += 1;
    return `blob:batch-${urlCount}`;
  });
  revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  applyDewatermarkMock.mockResolvedValue({
    blob: new Blob(['clean'], { type: 'image/png' }),
    status: 'cleaned',
    matches: 1,
    offsetX: 0,
    offsetY: 0,
    matchScore: 0.9,
  });
});

afterEach(() => {
  createUrlSpy.mockRestore();
  revokeUrlSpy.mockRestore();
  applyDewatermarkMock.mockReset();
});

describe('runDewatermarkBatch', () => {
  it('includes untouched originals in chapter order when only one page has a result', async () => {
    const page = makePage('p2', '02.png');
    const outcome = await runDewatermarkBatch(
      [page], 'tpl', () => SETTINGS, 'png', 0.9, new AbortController().signal, () => {},
    );
    const archive = await buildDewatermarkZip(
      [makePage('p1', '../01.jpg'), page, makePage('p3', 'folder\\01.jpg')],
      outcome?.entries ?? [],
    );
    const files = unzipSync(new Uint8Array(await archive.arrayBuffer()));
    expect(Object.keys(files)).toEqual(['01.jpg', '02-clean.png', '01-2.jpg']);
    expect(Object.values(files).map((bytes) => strFromU8(bytes))).toEqual(['orig-p1', 'clean', 'orig-p3']);
  });

  it('keeps an imported correction in chapter order when applying a template again', async () => {
    const repair = new Blob(['retouched'], { type: 'image/png' });
    const outcome = await runDewatermarkBatch(
      [makePage('p1', '01.jpg'), makePage('p2', '02.jpg')],
      'tpl',
      () => SETTINGS,
      'image/jpeg',
      0.9,
      new AbortController().signal,
      () => {},
      new Map([['p2', {
        sourceImageId: 'p2', name: 'prior.png', previewUrl: 'blob:prior', blob: repair, status: 'cleaned',
        matches: 0, offsetX: 0, offsetY: 0, matchScore: null, repairSource: 'import',
      }]]),
    );
    expect(applyDewatermarkMock).toHaveBeenCalledTimes(1);
    expect(outcome?.entries.map((entry) => entry.name)).toEqual(['01-clean.jpg', '02-clean.png']);
    expect(outcome?.entries[1]?.blob).toBe(repair);
    expect(outcome?.entries[1]?.repairSource).toBe('import');
    expect(outcome?.entries[1]?.matchScore).toBeNull();
  });

  it('preserves the source format, name and bytes of unmatched and unmarked pages', async () => {
    for (const status of ['no_match', 'skipped']) {
      applyDewatermarkMock.mockResolvedValueOnce({
        blob: new Blob(['recompressed'], { type: 'image/jpeg' }),
        status,
        matches: 0,
        offsetX: 0,
        offsetY: 0,
        matchScore: 0,
      });
    }
    const outcome = await runDewatermarkBatch(
      [makePage('p1', 'folder/01.png'), makePage('p2', '01.png')],
      'tpl',
      () => SETTINGS,
      'image/jpeg',
      0.9,
      new AbortController().signal,
      () => {},
    );
    expect(outcome?.entries.map((entry) => entry.name)).toEqual(['01.png', '01-2.png']);
    expect(await outcome?.entries[0]?.blob.text()).toBe('orig-p1');
    expect(await outcome?.entries[1]?.blob.text()).toBe('orig-p2');
  });

  it('keeps the original bytes and continues when one page fails', async () => {
    applyDewatermarkMock
      .mockResolvedValueOnce({
        blob: new Blob(['clean'], { type: 'image/png' }),
        status: 'cleaned',
        matches: 1,
        offsetX: 1,
        offsetY: 2,
        matchScore: 0.8,
      })
      .mockRejectedValueOnce(new Error('backend down'));

    const outcome = await runDewatermarkBatch(
      [makePage('p1', '01.png'), makePage('p2', '02.png')],
      'tpl',
      () => SETTINGS,
      'png',
      90,
      new AbortController().signal,
      () => {},
    );

    expect(outcome?.failedCount).toBe(1);
    expect(outcome?.entries.map((entry) => entry.status)).toEqual(['cleaned', 'skipped']);
    expect(await outcome?.entries[1]?.blob.text()).toBe('orig-p2');
  });

  it('releases existing previews when a later page cannot start', async () => {
    await expect(runDewatermarkBatch(
      [makePage('p1', '01.png'), makePage('p2', '02.png')],
      'tpl', () => SETTINGS, 'png', 1, new AbortController().signal,
      (index) => { if (index === 1) throw new Error('cannot start'); },
    )).rejects.toThrow('cannot start');
    expect(revokeUrlSpy).toHaveBeenCalledExactlyOnceWith('blob:batch-1');
  });

  it('discards partial results when the run is aborted', async () => {
    const controller = new AbortController();
    applyDewatermarkMock.mockImplementation(async () => {
      controller.abort();
      return {
        blob: new Blob(['clean'], { type: 'image/png' }),
        status: 'cleaned',
        matches: 1,
        offsetX: 0,
        offsetY: 0,
        matchScore: 1,
      };
    });

    const outcome = await runDewatermarkBatch(
      [makePage('p1', '01.png'), makePage('p2', '02.png')],
      'tpl',
      () => SETTINGS,
      'png',
      90,
      controller.signal,
      () => {},
    );

    expect(outcome).toBeNull();
    expect(applyDewatermarkMock).toHaveBeenCalledTimes(1);
  });
});
