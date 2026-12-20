import type { LoadedImage } from '@/types/dashboard.types';
import type { LlmRequestSettings } from '@/utils/customLlm';

export interface AioChapterGroup {
  readonly id: string;
  readonly label: string;
  readonly images: LoadedImage[];
}

export interface AioGlossaryRunGroup {
  readonly images: LoadedImage[];
  readonly llmSettings: LlmRequestSettings | null | undefined;
}

export const DIRECT_IMAGES_CHAPTER_ID = 'direct-images';

/**
 * Group the loaded images by their ingestion chapter, preserving the order in
 * which each chapter first appears. Images without a chapter (direct uploads)
 * share one group so a plain multi-image run stays a single chapter.
 */
export const groupImagesIntoAioChapters = (
  images: readonly LoadedImage[],
): AioChapterGroup[] => {
  const groups = new Map<string, AioChapterGroup>();

  for (const image of images) {
    const id = image.chapterId?.trim() || DIRECT_IMAGES_CHAPTER_ID;
    const existing = groups.get(id);
    if (existing) {
      existing.images.push(image);
      continue;
    }
    groups.set(id, {
      id,
      label: image.chapterLabel?.trim() || 'Images',
      images: [image],
    });
  }

  return [...groups.values()];
};

export const partitionChaptersByGlossary = (
  chapterGroups: readonly AioChapterGroup[],
  allImages: LoadedImage[],
  baseLlmSettings: LlmRequestSettings | null | undefined,
  resolveForChapter: (
    chapterKey: string,
    base: LlmRequestSettings | null | undefined,
  ) => LlmRequestSettings | null | undefined,
): AioGlossaryRunGroup[] => {
  const resolved = chapterGroups.map((chapter) => ({
    images: chapter.images,
    llmSettings: resolveForChapter(
      chapter.id === DIRECT_IMAGES_CHAPTER_ID ? DIRECT_IMAGES_CHAPTER_ID : chapter.label,
      baseLlmSettings,
    ),
  }));
  const distinct = new Set(
    resolved.map((entry) => JSON.stringify(entry.llmSettings?.glossary ?? [])),
  );
  if (distinct.size <= 1) {
    return [{ images: allImages, llmSettings: resolved[0]?.llmSettings ?? baseLlmSettings }];
  }
  return resolved;
};
