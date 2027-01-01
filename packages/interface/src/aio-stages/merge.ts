/** Stage response → Region merge policy. */
import { HIBI_GLOBAL_OCR_MODEL_KEY } from '../models/aioStageCatalog.data';
import type {
  AioTextRegion,
  OcrApiResponse,
  SegmentApiResponse,
  TranslationApiResponse,
} from '../types/dashboard.types';
import {
  normalizeDetectedGradient,
  normalizeTranslationNotes,
} from '../utils/dashboard.utils';
import {
  regionsFromDetectPayload,
  type ImageSize,
} from '../utils/detectTextRegions';
import { isRegionFieldLocked } from '../utils/region-lock';

const normalizedRenderText = (value: string | undefined): string | undefined =>
  typeof value === 'string' && value.trim().length === 0 ? undefined : value;

/**
 * Structural payloads shared by the single-image stage responses and the
 * batch report. The batch report may omit `regions` on a stage that ran but
 * produced nothing, so the merge helpers treat a missing list as empty.
 */
export interface OcrRegionsMergePayload {
  image_width?: number;
  image_height?: number;
  model_used?: string;
  regions?: ReadonlyArray<OcrApiResponse['regions'][number]>;
}

export interface MergeOcrIntoRegionsOptions {
  /**
   * When true and `regions` is empty, convert valid discovered OCR regions
   * into editable regions at `targetSize`. Never appends unknown boxes when
   * `regions` is non-empty.
   */
  readonly allowDiscovery?: boolean;
  /** Disable legacy positional fallback when no id matches. */
  readonly strictIdMatch?: boolean;
  readonly targetSize?: ImageSize | null;
  readonly minRegionSize?: number;
}

export interface TranslationRegionsMergePayload {
  regions?: ReadonlyArray<TranslationApiResponse['regions'][number]>;
}

export type SegmentRegionMergePayload = Omit<
  SegmentApiResponse['regions'][number],
  'mask_base64'
> & {
  mask_base64?: string | null;
};

export interface SegmentRegionsMergePayload {
  regions?: ReadonlyArray<SegmentRegionMergePayload>;
}

type OcrPayloadRegion = OcrApiResponse['regions'][number];

const hasValidOcrBbox = (bbox: unknown): bbox is [number, number, number, number] =>
  Array.isArray(bbox)
  && bbox.length >= 4
  && bbox.slice(0, 4).every((value) => typeof value === 'number' && Number.isFinite(value))
  && Math.abs(bbox[2] - bbox[0]) > 0
  && Math.abs(bbox[3] - bbox[1]) > 0;

function applyOcrMatchToRegion(
  region: AioTextRegion,
  match: OcrPayloadRegion,
): AioTextRegion {
  if (isRegionFieldLocked(region, 'text')) {
    return {
      ...region,
      renderText: normalizedRenderText(region.renderText),
    };
  }
  return {
    ...region,
    renderText: normalizedRenderText(region.renderText),
    recognizedText: match.text,
    ocrScore: match.score,
    ocrModelKey: match.ocr_model_key,
    detectedGradient: normalizeDetectedGradient(match.foreground_gradient),
  };
}

function discoverRegionsFromOcrPayload(
  payload: OcrRegionsMergePayload,
  options: MergeOcrIntoRegionsOptions,
): AioTextRegion[] {
  const payloadRegions = payload.regions ?? [];
  if (payloadRegions.length === 0) {
    return [];
  }

  const targetWidth =
    options.targetSize && options.targetSize.width > 0
      ? options.targetSize.width
      : (payload.image_width ?? 0);
  const targetHeight =
    options.targetSize && options.targetSize.height > 0
      ? options.targetSize.height
      : (payload.image_height ?? 0);
  if (targetWidth <= 0 || targetHeight <= 0) {
    return [];
  }

  const seenIds = new Set<string>();
  const validRegions: OcrPayloadRegion[] = [];
  for (const entry of payloadRegions) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : String(entry.id ?? '').trim();
    if (!id || seenIds.has(id) || !hasValidOcrBbox(entry.bbox)) {
      continue;
    }
    seenIds.add(id);
    validRegions.push({ ...entry, id });
  }
  if (validRegions.length === 0) {
    return [];
  }

  const target: ImageSize = { width: targetWidth, height: targetHeight };
  const sourceWidth =
    payload.image_width !== undefined && payload.image_width > 0
      ? payload.image_width
      : target.width;
  const sourceHeight =
    payload.image_height !== undefined && payload.image_height > 0
      ? payload.image_height
      : target.height;

  const converted = regionsFromDetectPayload(
    {
      image_width: sourceWidth,
      image_height: sourceHeight,
      detections: validRegions.map((entry) => ({
        id: entry.id,
        bbox: entry.bbox,
        score: Number.isFinite(entry.score) ? entry.score : 0,
        source: entry.source === 'manual' ? 'manual' : 'model',
        model_key:
          entry.detector_model_key ||
          entry.ocr_model_key ||
          payload.model_used ||
          HIBI_GLOBAL_OCR_MODEL_KEY,
      })),
    },
    target,
    { minRegionSize: options.minRegionSize ?? 4 },
  );

  const byId = new Map(validRegions.map((entry) => [entry.id, entry]));
  return converted.map((region) => {
    const match = byId.get(region.id);
    return match ? applyOcrMatchToRegion(region, match) : region;
  });
}

export function mergeOcrIntoRegions(
  regions: readonly AioTextRegion[],
  payload: OcrRegionsMergePayload,
  options?: MergeOcrIntoRegionsOptions,
): AioTextRegion[] {
  if (regions.length === 0) {
    return options?.allowDiscovery
      ? discoverRegionsFromOcrPayload(payload, options)
      : [];
  }

  const payloadRegions = payload.regions ?? [];
  const byId = new Map<string, OcrPayloadRegion>();
  for (const entry of payloadRegions) {
    const key = String(entry.id);
    if (key.length > 0 && !byId.has(key)) {
      byId.set(key, entry);
    }
  }
  const existingIds = new Set(regions.map((region) => String(region.id)));
  const anyIdMatched = regions.some((region) => byId.has(String(region.id)));
  const allowIndexFallback =
    !options?.strictIdMatch
    && !anyIdMatched
    && payloadRegions.length === regions.length;

  return regions.map((region, index) => {
    const idMatch = byId.get(String(region.id)) ?? null;
    const candidateByIndex = allowIndexFallback ? (payloadRegions[index] ?? null) : null;
    const match =
      idMatch
      ?? (candidateByIndex && !existingIds.has(String(candidateByIndex.id))
        ? candidateByIndex
        : null);
    if (!match) return { ...region };
    return applyOcrMatchToRegion(region, match);
  });
}

export function mergeTranslationIntoRegions(
  regions: readonly AioTextRegion[],
  payload: TranslationRegionsMergePayload,
): AioTextRegion[] {
  const byId = new Map((payload.regions ?? []).map((region) => [region.id, region]));
  return regions.map((region) => {
    const match = byId.get(region.id);
    if (!match) return { ...region };
    if (isRegionFieldLocked(region, 'text')) {
      return {
        ...region,
        renderText: normalizedRenderText(region.renderText),
      };
    }
    return {
      ...region,
      renderText: region.renderText === (region.translatedText ?? region.recognizedText)
        ? undefined : normalizedRenderText(region.renderText),
      translatedText: match.translated_text,
      translationNotes: normalizeTranslationNotes(match.translation_notes),
      translationNoteOverlay: undefined,
      translatorModelKey: match.translator_model_key,
      translationSource: match.translation_source ?? null,
    };
  });
}

export function mergeSegmentIntoRegions(
  regions: readonly AioTextRegion[],
  payload: SegmentRegionsMergePayload,
): AioTextRegion[] {
  const byId = new Map((payload.regions ?? []).map((region) => [region.id, region]));
  return regions.map((region) => {
    const match = byId.get(region.id);
    if (!match) return { ...region };
    return {
      ...region,
      segmentBoxes: match.segment_boxes,
      mergedSegmentBoxes: match.merged_boxes,
      segmentModelKey: match.segment_model_key,
      maskBase64: match.mask_base64 ?? undefined,
    };
  });
}
