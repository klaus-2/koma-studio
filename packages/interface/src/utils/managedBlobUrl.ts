interface ManagedBlobRecord {
  readonly blob: Blob;
  refCount: number;
  readonly fingerprint: string;
}

const records = new Map<string, ManagedBlobRecord>();
let fingerprintSequence = 0;

const createFingerprint = (blob: Blob): string => {
  fingerprintSequence += 1;
  return `${blob.type || 'application/octet-stream'}:${blob.size}:${fingerprintSequence}`;
};

export const registerManagedBlobUrl = (blob: Blob): string => {
  const url = URL.createObjectURL(blob);
  records.set(url, { blob, refCount: 1, fingerprint: createFingerprint(blob) });
  return url;
};

export const getManagedBlob = (url: string): Blob | undefined => records.get(url)?.blob;

export const getManagedBlobFingerprint = (url: string): string | undefined =>
  records.get(url)?.fingerprint;

export const isManagedBlobUrl = (url: string): boolean => records.has(url);

export const retainManagedBlobUrl = (url: string): void => {
  const record = records.get(url);
  if (record) record.refCount += 1;
};

export const releaseManagedBlobUrl = (url: string | null | undefined): void => {
  if (!url) return;
  const record = records.get(url);
  if (!record) return;
  record.refCount -= 1;
  if (record.refCount > 0) return;
  URL.revokeObjectURL(url);
  records.delete(url);
};

export const releaseManagedBlobUrls = (
  urls: Iterable<string | null | undefined>,
): void => {
  for (const url of urls) releaseManagedBlobUrl(url);
};

export const releaseManualEditBlobUrls = (
  edit: {
    readonly paintLayerDataUrl?: string | null;
    readonly baseImageDataUrl?: string | null;
    readonly wandMaskDataUrl?: string | null;
    readonly segmentBrushDataUrl?: string | null;
  } | null | undefined,
): void => {
  if (!edit) return;
  releaseManagedBlobUrl(edit.paintLayerDataUrl);
  releaseManagedBlobUrl(edit.baseImageDataUrl);
  releaseManagedBlobUrl(edit.wandMaskDataUrl);
  releaseManagedBlobUrl(edit.segmentBrushDataUrl);
};

export const canvasToManagedBlobUrl = (
  canvas: HTMLCanvasElement,
  type = 'image/png',
  quality = 1,
): Promise<string> =>
  new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('canvas.toBlob returned no blob'));
        return;
      }
      resolve(registerManagedBlobUrl(blob));
    }, type, quality);
  });
