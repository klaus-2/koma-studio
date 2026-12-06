import { create } from 'zustand';
import { devtools } from 'zustand/middleware';

import type { LoadedImage } from '../../../types/dashboard.types';

interface ImageCollectionStore {
  /* ── Loaded pages ── */
  images: LoadedImage[];

  /* ── Active image ── */
  activeId: string | null;

  /* ── Upload spinner ── */
  isExtractingUploads: boolean;

  setImages: (images: LoadedImage[]) => void;
  setActiveId: (activeId: string | null) => void;
  setIsExtractingUploads: (isExtractingUploads: boolean) => void;
  addImages: (newImages: LoadedImage[]) => void;
  removeImageById: (id: string) => void;
  assignChapterToImages: (
    imageIds: readonly string[],
    chapter: { id: string; label: string } | null,
  ) => void;
  renameChapter: (chapterId: string, label: string) => void;
  clearChapter: (chapterId: string) => void;
  moveImage: (index: number, direction: 'up' | 'down') => void;
  /**
   * Moves the pages at `fromIndices` (deduped, order preserved) to the
   * insertion point `toIndex` of the ORIGINAL ordering. One store mutation =
   * one undo snapshot; a no-op keeps the same state (no snapshot).
   */
  moveImagesTo: (fromIndices: readonly number[], toIndex: number) => void;
  rotateImage: (id: string) => void;
  updateImageDimensions: (
    imageId: string,
    dimensions: { width: number; height: number },
  ) => void;
  updateImageUrl: (imageId: string, url: string) => void;
  updateImageUrls: (updates: ReadonlyMap<string, string>) => void;
  updateImageThumbnails: (updates: ReadonlyMap<string, string>) => void;
  evictPageUrl: (imageId: string) => void;
  evictPageUrls: (imageIds: readonly string[]) => void;
}

const withoutChapter = (image: LoadedImage): LoadedImage => {
  const next = { ...image };
  delete next.chapterId;
  delete next.chapterLabel;
  return next;
};

export const useImageCollectionStore = create<ImageCollectionStore>()(
  devtools(
    (set) => ({
      images: [],
      activeId: null,
      isExtractingUploads: false,

      setImages: (images) => set({ images }),
      setActiveId: (activeId) =>
        set((state) => (state.activeId === activeId ? state : { activeId })),
      setIsExtractingUploads: (isExtractingUploads) =>
        set({ isExtractingUploads }),
      addImages: (newImages) =>
        set((state) => ({ images: [...state.images, ...newImages] })),
      removeImageById: (id) =>
        set((state) => ({
          images: state.images.filter((img) => img.id !== id),
        })),
      assignChapterToImages: (imageIds, chapter) =>
        set((state) => {
          const selected = new Set(imageIds);
          let changed = false;
          const images = state.images.map((img) => {
            if (!selected.has(img.id)) return img;
            const next = chapter
              ? { ...img, chapterId: chapter.id, chapterLabel: chapter.label }
              : withoutChapter(img);
            if (
              next.chapterId === img.chapterId &&
              next.chapterLabel === img.chapterLabel
            ) {
              return img;
            }
            changed = true;
            return next;
          });

          return changed ? { images } : state;
        }),
      renameChapter: (chapterId, label) =>
        set((state) => {
          const nextLabel = label.trim();

          if (!nextLabel) {
            return state;
          }

          let changed = false;
          const images = state.images.map((img) => {
            if (img.chapterId !== chapterId || img.chapterLabel === nextLabel) {
              return img;
            }
            changed = true;
            return { ...img, chapterLabel: nextLabel };
          });

          return changed ? { images } : state;
        }),
      clearChapter: (chapterId) =>
        set((state) => {
          let changed = false;
          const images = state.images.map((img) => {
            if (img.chapterId !== chapterId) {
              return img;
            }
            changed = true;
            return withoutChapter(img);
          });

          return changed ? { images } : state;
        }),
      // Same guards as the original hook callback: returns the state untouched
      // (no new array, no notification) when the swap is out of bounds.
      moveImage: (index, direction) =>
        set((state) => {
          if (direction === 'up' && index === 0) {
            return state;
          }
          if (direction === 'down' && index === state.images.length - 1) {
            return state;
          }
          const next = [...state.images];
          const targetIndex = direction === 'up' ? index - 1 : index + 1;
          const current = next[index];
          const target = next[targetIndex];
          if (!current || !target) {
            return state;
          }
          [next[index], next[targetIndex]] = [target, current];
          return { images: next };
        }),
      moveImagesTo: (fromIndices, toIndex) =>
        set((state) => {
          const total = state.images.length;
          const group = [...new Set(fromIndices)]
            .filter((index) => Number.isInteger(index) && index >= 0 && index < total)
            .sort((a, b) => a - b);
          const target = Number.isInteger(toIndex) ? Math.min(total, Math.max(0, toIndex)) : null;
          if (group.length === 0 || target === null) return state;
          const movedIds = new Set(group);
          const rest = state.images.filter((_, index) => !movedIds.has(index));
          // Insertion point in the ORIGINAL ordering, over the pages that stay.
          let insertAt = 0;
          for (let index = 0; index < target; index += 1) {
            if (!movedIds.has(index)) insertAt += 1;
          }
          const moved: LoadedImage[] = [];
          for (const index of group) {
            const image = state.images[index];
            if (image !== undefined) moved.push(image);
          }
          const next = [...rest.slice(0, insertAt), ...moved, ...rest.slice(insertAt)];
          // Same sequence (self-drop / whole list) → no-op keeps the state
          // identity, so history takes no snapshot.
          for (let index = 0; index < next.length; index += 1) {
            if (next[index] !== state.images[index]) return { images: next };
          }
          return state;
        }),
      rotateImage: (id) =>
        set((state) => ({
          images: state.images.map((img) =>
            img.id === id
              ? { ...img, rotation: (img.rotation + 90) % 360 }
              : img,
          ),
        })),
      updateImageDimensions: (imageId, dimensions) =>
        set((state) => {
          if (dimensions.width <= 0 || dimensions.height <= 0) {
            return state;
          }
          const target = state.images.find((img) => img.id === imageId);
          if (!target) {
            return state;
          }
          if (
            target.width === dimensions.width &&
            target.height === dimensions.height
          ) {
            return state;
          }
          return {
            images: state.images.map((img) =>
              img.id === imageId
                ? {
                    ...img,
                    width: dimensions.width,
                    height: dimensions.height,
                  }
                : img,
            ),
          };
        }),
      updateImageUrl: (imageId, url) =>
        set((state) => {
          const target = state.images.find((img) => img.id === imageId);
          if (!target || target.url === url) {
            return state;
          }
          return {
            images: state.images.map((img) =>
              img.id === imageId ? { ...img, url } : img,
            ),
          };
        }),
      updateImageUrls: (updates) =>
        set((state) => {
          if (updates.size === 0) return state;
          let changed = false;
          const images = state.images.map((img) => {
            const nextUrl = updates.get(img.id);
            if (nextUrl === undefined || img.url === nextUrl) {
              return img;
            }
            changed = true;
            return { ...img, url: nextUrl };
          });
          return changed ? { images } : state;
        }),
      updateImageThumbnails: (updates) =>
        set((state) => {
          if (updates.size === 0) return state;
          let changed = false;
          const images = state.images.map((img) => {
            const nextThumb = updates.get(img.id);
            if (
              nextThumb === undefined ||
              nextThumb === img.url ||
              img.thumbnailUrl === nextThumb
            ) {
              return img;
            }
            changed = true;
            return { ...img, thumbnailUrl: nextThumb };
          });
          return changed ? { images } : state;
        }),
      // Eviction must drop a thumbnail that aliases the revoked URL in the
      // same pass: leaving it pointing at a dead blob breaks every preview
      // that prefers thumbnailUrl.
      evictPageUrl: (imageId) =>
        set((state) => {
          const target = state.images.find((img) => img.id === imageId);
          if (!target || target.url === '') {
            return state;
          }
          return {
            images: state.images.map((img) => {
              if (img.id !== imageId) return img;
              const next: LoadedImage = { ...img, url: '' };
              if (img.thumbnailUrl === img.url) delete next.thumbnailUrl;
              return next;
            }),
          };
        }),
      evictPageUrls: (imageIds) =>
        set((state) => {
          if (imageIds.length === 0) return state;
          const idSet = new Set(imageIds);
          let changed = false;
          const images = state.images.map((img) => {
            if (!idSet.has(img.id) || img.url === '') return img;
            changed = true;
            const next: LoadedImage = { ...img, url: '' };
            if (img.thumbnailUrl === img.url) delete next.thumbnailUrl;
            return next;
          });
          return changed ? { images } : state;
        }),
    }),
    { name: 'image-collection-store', enabled: import.meta.env.DEV },
  ),
);
