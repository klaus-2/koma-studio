import { buildRequestId, runRenderJob } from '@/components/dashboard/stitch/stitchRender';
import {
  calculateAxisOffset,
  getRotatedDimensions,
  resolveStitchOutputMetrics,
  STITCH_MAX_SAFE_AXIS,
} from '@/components/dashboard/stitch/stitchUtils';
import { DEFAULT_FILTERS } from '@/constants/dashboard.constants';
import type { AioLinkedPage, LoadedImage } from '@/types/dashboard.types';
import { createDirectPageFile, materializePageForProcessing, releasePage } from '@/utils/page-source';
import { removeFileExtension } from '@/utils/dashboard.utils';
import { DIRECT_IMAGES_CHAPTER_ID } from './aio-chapters';

const MAX_DETECTOR_PIXELS = 32_000_000;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export class PageLinkSizeError extends Error {}

const chapterKey = (image: LoadedImage): string => image.chapterId?.trim() || DIRECT_IMAGES_CHAPTER_ID;

export function linkRange(images: readonly LoadedImage[], startId: string, endId: string): LoadedImage[] {
  const start = images.find((image) => image.id === startId);
  if (!start || startId === endId) return [];
  const chapter = chapterKey(start);
  const visible = images.filter((image) => chapterKey(image) === chapter);
  const from = visible.indexOf(start);
  const to = visible.findIndex((image) => image.id === endId);
  return to < 0 ? [] : visible.slice(Math.min(from, to), Math.max(from, to) + 1);
}

export function linkedPageRects(pages: readonly AioLinkedPage[], width: number) {
  let top = 0;
  return pages.map((page) => {
    const size = getRotatedDimensions(page);
    const left = calculateAxisOffset(width, size.width, 'center');
    const rect = { ...size, left, top };
    top += size.height;
    return rect;
  });
}

async function pageSource(image: LoadedImage): Promise<AioLinkedPage> {
  const { id, rotation, filters } = image;
  if (image.file.kind === 'direct' && image.width > 0 && image.height > 0) {
    return { id, rotation, filters, file: image.file.resident, width: image.width, height: image.height };
  }
  try {
    const materialized = await materializePageForProcessing(image);
    return { id, rotation, filters, ...materialized };
  } finally {
    releasePage(image);
  }
}

export async function collectPageSources(images: readonly LoadedImage[]): Promise<AioLinkedPage[]> {
  const pages: AioLinkedPage[] = [];
  let width = 0;
  let height = 0;
  for (const image of images) {
    const sources = image.linkedPages ?? [await pageSource(image)];
    for (const source of sources) {
      const size = getRotatedDimensions(source);
      width = Math.max(width, size.width);
      height += size.height;
      if (size.width <= 0 || size.height <= 0 || width > STITCH_MAX_SAFE_AXIS ||
          height > STITCH_MAX_SAFE_AXIS || width * height > MAX_DETECTOR_PIXELS) {
        throw new PageLinkSizeError();
      }
      pages.push(source);
    }
  }
  return pages;
}

export async function buildLinkedImage(pages: AioLinkedPage[], chapter: LoadedImage): Promise<LoadedImage> {
  const first = pages[0];
  if (!first) throw new Error('Empty page group');
  const { chapterId, chapterLabel } = chapter;
  if (pages.length === 1) {
    return { ...first, file: createDirectPageFile(first.file), chapterId, chapterLabel, url: '' };
  }
  const { blob, width, height } = await runRenderJob({
    requestId: buildRequestId(),
    images: pages,
    layoutMode: 'webtoon',
    gap: 0,
    mimeType: 'image/png',
    quality: 1,
    background: 'transparent',
    alignMode: 'center',
  }).promise;
  if (blob.size > MAX_IMAGE_BYTES) throw new PageLinkSizeError();
  const name = `${removeFileExtension(first.file.name)} (+${pages.length - 1}).png`;
  return {
    id: crypto.randomUUID(),
    file: createDirectPageFile(new File([blob], name, { type: 'image/png' })),
    width,
    height,
    rotation: 0,
    filters: { ...DEFAULT_FILTERS, levels: { ...DEFAULT_FILTERS.levels } },
    url: '',
    chapterId,
    chapterLabel,
    linkedPages: pages,
  };
}

export function hasValidPageLayout(image: Pick<LoadedImage, 'width' | 'height' | 'linkedPages'>): boolean {
  const pages = image.linkedPages;
  if (!pages || pages.length < 2) return false;
  if (pages.some((page) => {
    const dims = getRotatedDimensions(page);
    return dims.width <= 0 || dims.height <= 0 ||
      dims.width > STITCH_MAX_SAFE_AXIS || dims.height > STITCH_MAX_SAFE_AXIS;
  })) {
    return false;
  }
  const size = resolveStitchOutputMetrics([...pages], 'webtoon', 0);
  return size.width === image.width && size.height === image.height &&
    size.width > 0 && size.height > 0 &&
    size.width <= STITCH_MAX_SAFE_AXIS && size.height <= STITCH_MAX_SAFE_AXIS &&
    size.width * size.height <= MAX_DETECTOR_PIXELS;
}
