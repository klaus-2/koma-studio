import { afterEach, describe, expect, it, vi } from 'vitest';

import { isManagedBlobUrl, releaseManagedBlobUrl } from '../../utils/managedBlobUrl';
import { commitSegmentBrush } from './segmentBrushCommit';

const makeCanvas = (payload: string): HTMLCanvasElement =>
  ({
    width: 4,
    height: 4,
    toBlob: (callback: BlobCallback): void => callback(new Blob([payload])),
    getContext: () => ({
      drawImage: vi.fn(),
    }),
  }) as unknown as HTMLCanvasElement;

afterEach(() => vi.restoreAllMocks());

describe('commitSegmentBrush', () => {
  it('commits local and scaled managed URLs and clears the offscreen canvas', async () => {
    const offscreen = makeCanvas('scaled');
    vi.spyOn(document, 'createElement').mockReturnValue(offscreen);
    const onLocalUrl = vi.fn();
    const onCommit = vi.fn();

    await commitSegmentBrush({
      canvas: makeCanvas('local'),
      targetWidth: 8,
      targetHeight: 8,
      onLocalUrl,
      onCommit,
    });

    expect(onLocalUrl).toHaveBeenCalledWith(expect.stringMatching(/^blob:/));
    expect(onCommit).toHaveBeenCalledWith(expect.stringMatching(/^blob:/));
    expect(offscreen.width).toBe(0);
    expect(offscreen.height).toBe(0);
  });

  it('drops stale commits without notifying callers', async () => {
    const canvas = makeCanvas('stale');
    vi.spyOn(document, 'createElement').mockImplementation(() => makeCanvas('offscreen'));
    const firstLocal = vi.fn();
    const firstCommit = vi.fn();
    const first = commitSegmentBrush({
      canvas,
      targetWidth: 8,
      targetHeight: 8,
      onLocalUrl: firstLocal,
      onCommit: firstCommit,
    });
    const secondLocal = vi.fn();
    const secondCommit = vi.fn();
    const second = commitSegmentBrush({
      canvas,
      targetWidth: 8,
      targetHeight: 8,
      onLocalUrl: secondLocal,
      onCommit: secondCommit,
    });

    await Promise.all([first, second]);

    expect(firstLocal).not.toHaveBeenCalled();
    expect(firstCommit).not.toHaveBeenCalled();
    expect(secondLocal).toHaveBeenCalledTimes(1);
    expect(secondCommit).toHaveBeenCalledTimes(1);
    releaseManagedBlobUrl(secondLocal.mock.calls[0]?.[0] as string);
    releaseManagedBlobUrl(secondCommit.mock.calls[0]?.[0] as string);
  });

  it('releases the previous local managed URL when a new stroke commits on the same canvas', async () => {
    const canvas = makeCanvas('stroke');
    vi.spyOn(document, 'createElement').mockImplementation(() => makeCanvas('offscreen'));
    const locals: string[] = [];
    const commits: string[] = [];

    await commitSegmentBrush({
      canvas,
      targetWidth: 8,
      targetHeight: 8,
      onLocalUrl: (url) => locals.push(url),
      onCommit: (url) => commits.push(url),
    });
    await commitSegmentBrush({
      canvas,
      targetWidth: 8,
      targetHeight: 8,
      onLocalUrl: (url) => locals.push(url),
      onCommit: (url) => commits.push(url),
    });

    expect(locals).toHaveLength(2);
    expect(isManagedBlobUrl(locals[0] ?? '')).toBe(false);
    expect(isManagedBlobUrl(locals[1] ?? '')).toBe(true);
    releaseManagedBlobUrl(locals[1]);
    commits.forEach(releaseManagedBlobUrl);
  });
});
