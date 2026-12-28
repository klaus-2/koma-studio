import type { AioTextRegion, LoadedImage, PreparedDownloadEntry } from '@/types/dashboard.types';
import { getImageExtensionFromMime, removeFileExtension } from '@/utils/dashboard.utils';
import { hasValidPageLayout, linkedPageRects } from '../lib/aio-page-links';
import { encodeCanvasToBlob } from './export-download.encode';

type PageRect = ReturnType<typeof linkedPageRects>[number];

export function partitionLinkedRegions(regions: readonly AioTextRegion[], rects: readonly PageRect[]): AioTextRegion[][] {
  const parts = rects.map((): AioTextRegion[] => []);
  for (const region of regions) {
    const center = (region.bbox[1] + region.bbox[3]) / 2;
    const index = rects.findIndex((rect) => center < rect.top + rect.height);
    const group = parts[index < 0 ? parts.length - 1 : index];
    group?.push(region);
  }
  return parts;
}

async function splitBlob(
  blob: Blob,
  image: LoadedImage,
  rects: readonly PageRect[],
  format: string,
  quality: number,
): Promise<Blob[]> {
  const source = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  try {
    const chunks: Blob[] = [];
    const scaleX = source.width / image.width;
    const scaleY = source.height / image.height;
    for (const { left, top, width, height } of rects) {
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not create the export canvas.');
      context.drawImage(source, left * scaleX, top * scaleY, width * scaleX, height * scaleY, 0, 0, width, height);
      chunks.push(await encodeCanvasToBlob(canvas, format, quality));
    }
    return chunks;
  } finally {
    source.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

interface LinkedPageExportOptions {
  format: string;
  quality: number;
  textOnly: boolean;
  regions: readonly AioTextRegion[];
  inpainted?: Blob;
}

export async function splitLinkedEntry(
  image: LoadedImage,
  entry: PreparedDownloadEntry,
  options: LinkedPageExportOptions,
): Promise<PreparedDownloadEntry[]> {
  const pages = image.linkedPages;
  if (!pages || !hasValidPageLayout(image)) throw new Error('Invalid linked page dimensions.');
  const rects = linkedPageRects(pages, image.width);
  const text = partitionLinkedRegions(options.regions, rects);
  const blobs = options.textOnly ? [] : await splitBlob(entry.blob, image, rects, options.format, options.quality);
  let clean: Blob[] = [];
  if (options.inpainted) {
    clean = options.inpainted === entry.blob && options.format === 'image/png'
      ? blobs
      : await splitBlob(options.inpainted, image, rects, 'image/png', 1);
  }
  return pages.map((page, index) => ({
    fileName: removeFileExtension(page.file.name) + '.' + (options.textOnly ? 'txt' : getImageExtensionFromMime(options.format)),
    sourceImageId: image.id,
    blob: blobs[index] ?? entry.blob,
    linkedPage: { name: page.file.name, regions: text[index] ?? [], inpainted: clean[index] },
  }));
}
