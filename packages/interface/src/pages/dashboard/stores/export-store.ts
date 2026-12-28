import type { SetStateAction } from 'react';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';

import { isRecord } from '../../../utils/guards';
import type {
  AioDownloadEntry,
  DownloadBundleFormat,
  DownloadItem,
  ProcessableMode,
  PsdCompression,
} from '../../../types/dashboard.types';

const EXPORT_NAMING_STORAGE_KEY = 'koma-studio.export-naming.v1';
const MAX_RECENT_NAMING_PATTERNS = 5;

const loadPersistedNaming = (): {
  namingPattern: string;
  recentNamingPatterns: string[];
} => {
  const fallback = { namingPattern: '', recentNamingPatterns: [] };
  if (typeof window === 'undefined') return fallback;
  let value: unknown = null;
  try {
    value = JSON.parse(
      window.localStorage.getItem(EXPORT_NAMING_STORAGE_KEY) ?? 'null',
    );
  } catch (error) {
    console.warn('Failed to parse the persisted export naming.', error);
    return fallback;
  }
  if (!isRecord(value)) return fallback;
  const recents = Array.isArray(value.recentNamingPatterns)
    ? value.recentNamingPatterns
    : [];
  return {
    namingPattern:
      typeof value.namingPattern === 'string' ? value.namingPattern : '',
    recentNamingPatterns: recents
      .filter(
        (entry): entry is string =>
          typeof entry === 'string' && entry.trim().length > 0,
      )
      .slice(0, MAX_RECENT_NAMING_PATTERNS),
  };
};

interface ExportStore {
  downloadItems: DownloadItem[];
  lastActionScope: ProcessableMode | null;
  outFormat: string;
  outQuality: number;
  downloadBundleFormat: DownloadBundleFormat;
  aioExporting: boolean;
  downloadIncludeRawText: boolean;
  downloadIncludeTranslatedText: boolean;
  downloadIncludeInpaintedImage: boolean;
  downloadTextOnly: boolean;
  downloadCombineTextFiles: boolean;
  downloadPsdCompression: PsdCompression;
  downloadPsdDpi: number;
  downloadPsdIncludeOcrOverlay: boolean;
  downloadPsdIncludeIndividualCrops: boolean;
  downloadPsdIncludeRawTextLayer: boolean;
  downloadPsdIncludeTranslatedTextLayer: boolean;
  downloadPsdUsePhotoshopTextLayers: boolean;
  downloadPsdIncludeMetadataJson: boolean;
  downloadPsdLoading: boolean;
  lastExportedFilePath: string | null;

  namingPattern: string;
  recentNamingPatterns: string[];
  setDownloadItems: (value: SetStateAction<DownloadItem[]>) => void;
  setLastActionScope: (value: SetStateAction<ProcessableMode | null>) => void;
  setOutFormat: (value: string) => void;
  setOutQuality: (value: number) => void;
  setDownloadBundleFormat: (value: DownloadBundleFormat) => void;
  setDownloadIncludeRawText: (value: boolean) => void;
  setDownloadIncludeTranslatedText: (value: boolean) => void;
  setDownloadIncludeInpaintedImage: (value: boolean) => void;
  setDownloadTextOnly: (value: boolean) => void;
  setDownloadCombineTextFiles: (value: boolean) => void;
  setDownloadPsdCompression: (value: PsdCompression) => void;
  setDownloadPsdDpi: (value: number) => void;
  setDownloadPsdIncludeOcrOverlay: (value: boolean) => void;
  setDownloadPsdIncludeIndividualCrops: (value: boolean) => void;
  setDownloadPsdIncludeRawTextLayer: (value: boolean) => void;
  setDownloadPsdIncludeTranslatedTextLayer: (value: boolean) => void;
  setDownloadPsdUsePhotoshopTextLayers: (value: boolean) => void;
  setDownloadPsdIncludeMetadataJson: (value: boolean) => void;
  setDownloadPsdLoading: (value: boolean) => void;
  setLastExportedFilePath: (value: string | null) => void;
  setNamingPattern: (value: string) => void;
  addRecentNamingPattern: (pattern: string) => void;

  setAioDownloadItems: (entries: AioDownloadEntry[]) => void;
  setAioDownloadItemForImage: (imageId: string, entry: AioDownloadEntry | null) => void;
}

export const useExportStore = create<ExportStore>()(
  devtools(
    (set, get) => ({
      downloadItems: [],
      lastActionScope: null,
      outFormat: 'image/png',
      outQuality: 0.9,
      downloadBundleFormat: 'zip',
      aioExporting: false,
      downloadIncludeRawText: true,
      downloadIncludeTranslatedText: true,
      downloadIncludeInpaintedImage: true,
      downloadTextOnly: false,
      downloadCombineTextFiles: false,
      downloadPsdCompression: 'rle',
      downloadPsdDpi: 300,
      downloadPsdIncludeOcrOverlay: true,
      downloadPsdIncludeIndividualCrops: true,
      downloadPsdIncludeRawTextLayer: true,
      downloadPsdIncludeTranslatedTextLayer: true,
      downloadPsdUsePhotoshopTextLayers: false,
      downloadPsdIncludeMetadataJson: true,
      downloadPsdLoading: false,
      lastExportedFilePath: null,
      namingPattern: loadPersistedNaming().namingPattern,
      recentNamingPatterns: loadPersistedNaming().recentNamingPatterns,

      setDownloadItems: (value) =>
        set((state) => ({
          downloadItems:
            typeof value === 'function' ? value(state.downloadItems) : value,
        })),
      setLastActionScope: (value) =>
        set((state) => ({
          lastActionScope:
            typeof value === 'function' ? value(state.lastActionScope) : value,
        })),
      setOutFormat: (outFormat) => set({ outFormat }),
      setOutQuality: (outQuality) => set({ outQuality }),
      setDownloadBundleFormat: (downloadBundleFormat) =>
        set({ downloadBundleFormat }),
      setDownloadIncludeRawText: (downloadIncludeRawText) =>
        set({ downloadIncludeRawText }),
      setDownloadIncludeTranslatedText: (downloadIncludeTranslatedText) =>
        set({ downloadIncludeTranslatedText }),
      setDownloadIncludeInpaintedImage: (downloadIncludeInpaintedImage) =>
        set({ downloadIncludeInpaintedImage }),
      setDownloadTextOnly: (downloadTextOnly) => set({ downloadTextOnly }),
      setDownloadCombineTextFiles: (downloadCombineTextFiles) =>
        set({ downloadCombineTextFiles }),
      setDownloadPsdCompression: (downloadPsdCompression) =>
        set({ downloadPsdCompression }),
      setDownloadPsdDpi: (downloadPsdDpi) => set({ downloadPsdDpi }),
      setDownloadPsdIncludeOcrOverlay: (downloadPsdIncludeOcrOverlay) =>
        set({ downloadPsdIncludeOcrOverlay }),
      setDownloadPsdIncludeIndividualCrops: (downloadPsdIncludeIndividualCrops) =>
        set({ downloadPsdIncludeIndividualCrops }),
      setDownloadPsdIncludeRawTextLayer: (downloadPsdIncludeRawTextLayer) =>
        set({ downloadPsdIncludeRawTextLayer }),
      setDownloadPsdIncludeTranslatedTextLayer: (
        downloadPsdIncludeTranslatedTextLayer,
      ) => set({ downloadPsdIncludeTranslatedTextLayer }),
      setDownloadPsdUsePhotoshopTextLayers: (
        downloadPsdUsePhotoshopTextLayers,
      ) => set({ downloadPsdUsePhotoshopTextLayers }),
      setDownloadPsdIncludeMetadataJson: (downloadPsdIncludeMetadataJson) =>
        set({ downloadPsdIncludeMetadataJson }),
      setDownloadPsdLoading: (downloadPsdLoading) =>
        set({ downloadPsdLoading }),
      setLastExportedFilePath: (lastExportedFilePath) =>
        set({ lastExportedFilePath }),
      setNamingPattern: (namingPattern) => set({ namingPattern }),
      addRecentNamingPattern: (pattern) =>
        set((state) => {
          const trimmed = pattern.trim();
          if (!trimmed) {
            return state;
          }
          const next = [
            trimmed,
            ...state.recentNamingPatterns.filter((existing) => existing !== trimmed),
          ].slice(0, MAX_RECENT_NAMING_PATTERNS);
          return { recentNamingPatterns: next };
        }),

      setAioDownloadItems: (entries) => {
        get().setDownloadItems((prev) => {
          const keep: DownloadItem[] = [];
          const reusableByImageId = new Map<string, DownloadItem>();
          const staleAio: DownloadItem[] = [];
          for (const item of prev) {
            if (item.scope !== 'aio') {
              keep.push(item);
              continue;
            }
            if (
              item.sourceImageId !== undefined &&
              !reusableByImageId.has(item.sourceImageId)
            ) {
              reusableByImageId.set(item.sourceImageId, item);
            } else {
              staleAio.push(item);
            }
          }
          const dedupedEntries: AioDownloadEntry[] = [];
          const indexByImageId = new Map<string, number>();
          for (const entry of entries) {
            const existingIndex = indexByImageId.get(entry.sourceImageId);
            if (existingIndex !== undefined) {
              dedupedEntries[existingIndex] = entry;
            } else {
              indexByImageId.set(entry.sourceImageId, dedupedEntries.length);
              dedupedEntries.push(entry);
            }
          }
          const aioItems: DownloadItem[] = [];
          for (const entry of dedupedEntries) {
            const existing = reusableByImageId.get(entry.sourceImageId);
            if (
              existing !== undefined &&
              existing.blob === entry.blob &&
              existing.name === entry.fileName
            ) {
              reusableByImageId.delete(entry.sourceImageId);
              aioItems.push(existing);
              continue;
            }
            aioItems.push({
              name: entry.fileName,
              blob: entry.blob,
              scope: 'aio',
              sourceImageId: entry.sourceImageId,
              previewUrl: URL.createObjectURL(entry.blob),
            });
          }
          for (const unused of reusableByImageId.values()) {
            URL.revokeObjectURL(unused.previewUrl);
          }
          for (const extra of staleAio) {
            URL.revokeObjectURL(extra.previewUrl);
          }
          return [...keep, ...aioItems];
        });
        if (entries.length > 0) {
          get().setLastActionScope('aio');
        }
      },
      setAioDownloadItemForImage: (imageId, entry) => {
        const existing = get()
          .downloadItems.find(
            (item) => item.scope === 'aio' && item.sourceImageId === imageId,
          ) ?? null;
        if (
          (existing === null && entry === null) ||
          (existing !== null &&
            entry !== null &&
            existing.blob === entry.blob &&
            existing.name === entry.fileName)
        ) {
          return;
        }
        get().setDownloadItems((prev) => {
          const next: DownloadItem[] = [];
          prev.forEach((item) => {
            if (item.scope === 'aio' && item.sourceImageId === imageId) {
              URL.revokeObjectURL(item.previewUrl);
              return;
            }
            next.push(item);
          });
          if (entry) {
            next.push({
              name: entry.fileName,
              blob: entry.blob,
              scope: 'aio',
              sourceImageId: entry.sourceImageId,
              previewUrl: URL.createObjectURL(entry.blob),
            });
          }
          return next;
        });
        if (entry) {
          get().setLastActionScope('aio');
        }
      },
    }),
    { name: 'export-store', enabled: import.meta.env.DEV },
  ),
);

if (typeof window !== 'undefined') {
  let lastPersistedNaming: string | null = null;
  useExportStore.subscribe((state) => {
    const payload = JSON.stringify({
      namingPattern: state.namingPattern,
      recentNamingPatterns: state.recentNamingPatterns,
    });
    if (payload === lastPersistedNaming) return;
    lastPersistedNaming = payload;
    try {
      window.localStorage.setItem(EXPORT_NAMING_STORAGE_KEY, payload);
    } catch (error) {
      console.warn('Failed to persist the export naming.', error);
    }
  });
}
