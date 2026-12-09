import { canvasToManagedBlobUrl, releaseManagedBlobUrl } from '../../utils/managedBlobUrl';

const sequences = new WeakMap<HTMLCanvasElement, number>();
const localUrls = new WeakMap<HTMLCanvasElement, string>();

interface SegmentBrushCommitArgs {
  readonly canvas: HTMLCanvasElement;
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly onLocalUrl: (url: string) => void;
  readonly onCommit: (url: string) => void;
}

export const commitSegmentBrush = async ({
  canvas,
  targetWidth,
  targetHeight,
  onLocalUrl,
  onCommit,
}: SegmentBrushCommitArgs): Promise<void> => {
  const sequence = (sequences.get(canvas) ?? 0) + 1;
  sequences.set(canvas, sequence);
  const isStale = (): boolean => sequences.get(canvas) !== sequence;

  const localUrl = await canvasToManagedBlobUrl(canvas);
  if (isStale()) {
    releaseManagedBlobUrl(localUrl);
    return;
  }
  const previousLocalUrl = localUrls.get(canvas);
  if (previousLocalUrl && previousLocalUrl !== localUrl) {
    releaseManagedBlobUrl(previousLocalUrl);
  }
  localUrls.set(canvas, localUrl);
  onLocalUrl(localUrl);

  const offscreen = document.createElement('canvas');
  offscreen.width = targetWidth;
  offscreen.height = targetHeight;
  try {
    const context = offscreen.getContext('2d');
    if (!context) return;
    context.drawImage(canvas, 0, 0, targetWidth, targetHeight);
    const scaledUrl = await canvasToManagedBlobUrl(offscreen);
    if (isStale()) {
      releaseManagedBlobUrl(scaledUrl);
      return;
    }
    onCommit(scaledUrl);
  } finally {
    offscreen.width = 0;
    offscreen.height = 0;
  }
};
