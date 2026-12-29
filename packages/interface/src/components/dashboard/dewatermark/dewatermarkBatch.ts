import { zipSync } from 'fflate';

import { runWithConcurrency } from '../../../utils/concurrency';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import { applyDewatermark, buildDewatermarkOutputName, deduplicateOutputName } from './dewatermarkApi';
import type {
  DewatermarkApplySettings,
  DewatermarkPageStatus,
  DewatermarkRestoreSettings,
  DewatermarkResultEntry,
  DewatermarkRoi,
} from './dewatermarkTypes';

export interface DewatermarkBatchOutcome {
  entries: DewatermarkResultEntry[];
  failedCount: number;
}

export const composeApplySettings = (
  restore: DewatermarkRestoreSettings,
  alignment: DewatermarkApplySettings['alignment'],
  searchRadius: number,
  minMatchScore: number,
  anchors: readonly DewatermarkRoi[],
): DewatermarkApplySettings => ({
  ...restore,
  alignment,
  searchRadius,
  minMatchScore,
  anchors: anchors.map((box) => ({ x: box.x, y: box.y, width: box.width, height: box.height })),
});

export const revokeResultUrls = (entries: readonly DewatermarkResultEntry[]): void => {
  for (const entry of entries) {
    if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
  }
};

const originalName = (page: WatermarkLoadedImage): string => {
  const filename = page.file.name.split(/[/\\]/u).pop()?.replace(/[<>:"|?*]/gu, '-') || 'page';
  return filename === '.' || filename === '..' ? 'page' : filename;
};

export const buildDewatermarkZip = async (
  pages: readonly WatermarkLoadedImage[],
  results: readonly DewatermarkResultEntry[],
): Promise<Blob> => {
  const byId = new Map(results.map((entry) => [entry.sourceImageId, entry]));
  const usedNames = new Set<string>();
  const entries = pages.map((page) => {
    const result = byId.get(page.id);
    return {
      page,
      name: deduplicateOutputName(result?.name ?? originalName(page), usedNames),
      blob: result?.blob,
    };
  });
  const files = await runWithConcurrency(entries, 2, async ({ page, name, blob }) => {
    const contents = blob ?? await page.file.toBlob();
    return [name, new Uint8Array(await contents.arrayBuffer())] as const;
  });
  const zipped = zipSync(Object.fromEntries(files), { level: 0 });
  return new Blob([new Uint8Array(zipped)], { type: 'application/zip' });
};

type BatchPage = Omit<DewatermarkResultEntry, 'previewUrl'>;

const entryFromBlob = (
  page: WatermarkLoadedImage,
  blob: Blob,
  name: string,
  status: DewatermarkPageStatus,
  matches: number,
  offsetX: number,
  offsetY: number,
  matchScore: number | null,
): BatchPage => ({
  sourceImageId: page.id,
  name,
  blob,
  status,
  matches,
  offsetX,
  offsetY,
  matchScore,
});

const applyOnePage = async (
  page: WatermarkLoadedImage,
  templateId: string,
  settings: DewatermarkApplySettings,
  outputType: string,
  outputQuality: number,
  usedNames: Set<string>,
  signal: AbortSignal,
  repair: DewatermarkResultEntry | undefined,
): Promise<{ entry: BatchPage; failed: boolean } | null> => {
  if (repair) {
    const name = deduplicateOutputName(buildDewatermarkOutputName(page.file.name, 'png'), usedNames);
    const entry = entryFromBlob(page, repair.blob, name, 'cleaned', 0, 0, 0, null);
    entry.repairSource = repair.repairSource;
    entry.repairedBoxes = repair.repairedBoxes;
    entry.protectedBoxes = repair.protectedBoxes;
    return { entry, failed: false };
  }
  let sourceBlob: Blob;
  try {
    sourceBlob = await page.file.toBlob();
  } catch {
    return null;
  }
  if (signal.aborted) return null;
  const originalEntry = (status: 'no_match' | 'skipped', score: number): BatchPage => {
    const name = deduplicateOutputName(originalName(page), usedNames);
    return entryFromBlob(page, sourceBlob, name, status, 0, 0, 0, score);
  };
  if (settings.alignment === 'manual' && settings.anchors.length === 0) {
    return { entry: originalEntry('skipped', 0), failed: false };
  }
  try {
    const applied = await applyDewatermark(
      { blob: sourceBlob, name: page.file.name },
      templateId,
      settings,
      outputType,
      outputQuality,
      signal,
    );
    if (signal.aborted) return null;
    if (applied.status !== 'cleaned') {
      return { entry: originalEntry(applied.status, applied.matchScore), failed: false };
    }
    return {
      entry: entryFromBlob(
        page,
        applied.blob,
        deduplicateOutputName(buildDewatermarkOutputName(page.file.name, outputType), usedNames),
        applied.status,
        applied.matches,
        applied.offsetX,
        applied.offsetY,
        applied.matchScore,
      ),
      failed: false,
    };
  } catch {
    if (signal.aborted) return null;
    return { entry: originalEntry('skipped', 0), failed: true };
  }
};

export const runDewatermarkBatch = async (
  pages: readonly WatermarkLoadedImage[],
  templateId: string,
  settingsForPage: (page: WatermarkLoadedImage) => DewatermarkApplySettings,
  outputType: string,
  outputQuality: number,
  signal: AbortSignal,
  onPage: (index: number, total: number) => void,
  repairs?: ReadonlyMap<string, DewatermarkResultEntry>,
): Promise<DewatermarkBatchOutcome | null> => {
  const entries: DewatermarkResultEntry[] = [];
  const usedNames = new Set<string>();
  let failedCount = 0;

  try {
    await runWithConcurrency(pages, 1, async (page, index) => {
      signal.throwIfAborted();
      onPage(index, pages.length);
      const result = await applyOnePage(
        page, templateId, settingsForPage(page), outputType, outputQuality, usedNames, signal, repairs?.get(page.id),
      );
      signal.throwIfAborted();
      if (result === null || result.failed) failedCount += 1;
      if (result) entries.push({ ...result.entry, previewUrl: URL.createObjectURL(result.entry.blob) });
    });
    signal.throwIfAborted();
    return { entries, failedCount };
  } catch (error) {
    revokeResultUrls(entries);
    if (signal.aborted) return null;
    throw error;
  }
};
