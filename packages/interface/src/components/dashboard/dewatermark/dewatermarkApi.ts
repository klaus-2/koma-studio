import { QWEN_CLEAN_TIMEOUT_MS, QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';
import { getApiConfig } from '../../../config/api';
import { fetchAndReadWithTimeoutAndRetry } from '../../../utils/http';
import type {
  DewatermarkApplyResponse,
  DewatermarkApplySettings,
  DewatermarkEstimateOptions,
  DewatermarkEstimateResult,
  DewatermarkOffset,
  DewatermarkPageStatus,
  DewatermarkRoi,
} from './dewatermarkTypes';

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

const PAGE_STATUSES: readonly DewatermarkPageStatus[] = ['cleaned', 'no_match', 'skipped'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isRoi = (value: unknown): value is DewatermarkRoi =>
  isRecord(value) &&
  typeof value.x === 'number' &&
  typeof value.y === 'number' &&
  typeof value.width === 'number' &&
  typeof value.height === 'number';

const isOffset = (value: unknown): value is DewatermarkOffset =>
  isRecord(value) &&
  typeof value.pageIndex === 'number' &&
  typeof value.dx === 'number' &&
  typeof value.dy === 'number' &&
  typeof value.score === 'number';

const isPageIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isPageStatus = (value: string): value is DewatermarkPageStatus =>
  PAGE_STATUSES.some((status) => status === value);

const isEstimateResult = (value: unknown): value is DewatermarkEstimateResult =>
  isRecord(value) &&
  typeof value.templateId === 'string' &&
  isRoi(value.bbox) &&
  typeof value.sampleCount === 'number' &&
  typeof value.referenceWidth === 'number' &&
  typeof value.referenceHeight === 'number' &&
  typeof value.coverageRatio === 'number' &&
  typeof value.meanAlpha === 'number' &&
  typeof value.maxAlpha === 'number' &&
  typeof value.confidence === 'number' &&
  typeof value.alphaPreviewDataUrl === 'string' &&
  value.alphaPreviewDataUrl.startsWith(PNG_DATA_URL_PREFIX) &&
  typeof value.colorPreviewDataUrl === 'string' &&
  value.colorPreviewDataUrl.startsWith(PNG_DATA_URL_PREFIX) &&
  Array.isArray(value.offsets) &&
  value.offsets.every(isOffset) &&
  Array.isArray(value.skippedPages) &&
  value.skippedPages.every(isPageIndex) &&
  Array.isArray(value.warnings) &&
  value.warnings.every((entry): entry is string => typeof entry === 'string');

const extractErrorMessage = async (response: Response, fallback: string): Promise<string> => {
  try {
    const parsed: unknown = await response.json();
    if (isRecord(parsed)) {
      if (typeof parsed.detail === 'string' && parsed.detail.trim().length > 0) {
        return parsed.detail;
      }
      if (isRecord(parsed.detail) && typeof parsed.detail.error === 'string' && parsed.detail.error.trim().length > 0) {
        return parsed.detail.error;
      }
      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
        return parsed.error;
      }
    }
  } catch {
    return `${fallback} (${response.status})`;
  }
  return `${fallback} (${response.status})`;
};

const parseHeaderInt = (value: string | null, fallback: number): number => {
  if (value === null) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const parseHeaderFloat = (value: string | null, fallback: number): number => {
  if (value === null) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const parsePageStatus = (value: string | null): DewatermarkPageStatus => {
  if (value === null) return 'cleaned';
  if (isPageStatus(value)) return value;
  throw new Error('Unexpected dewatermark page status.');
};

export const normalizeOutputFormat = (outputType: string): 'png' | 'jpeg' | 'webp' => {
  if (outputType === 'image/jpeg' || outputType === 'jpeg') return 'jpeg';
  if (outputType === 'image/webp' || outputType === 'webp') return 'webp';
  return 'png';
};

export const toBackendOutputQuality = (outputQuality: number): number => {
  const scaled = outputQuality <= 1 ? outputQuality * 100 : outputQuality;
  return Math.max(1, Math.min(100, Math.round(scaled)));
};

export const buildDewatermarkOutputName = (originalName: string, outputType: string): string => {
  const stem =
    originalName
      .replace(/\.[^.]+$/u, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'page';
  const format = normalizeOutputFormat(outputType);
  const ext = format === 'jpeg' ? 'jpg' : format;
  return `${stem}-clean.${ext}`;
};

export const deduplicateOutputName = (candidate: string, usedNames: Set<string>): string => {
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }
  const dotIdx = candidate.lastIndexOf('.');
  const stem = dotIdx > 0 ? candidate.slice(0, dotIdx) : candidate;
  const ext = dotIdx > 0 ? candidate.slice(dotIdx) : '';
  let suffix = 2;
  while (usedNames.has(`${stem}-${suffix}${ext}`)) {
    suffix += 1;
  }
  const unique = `${stem}-${suffix}${ext}`;
  usedNames.add(unique);
  return unique;
};

export class NoRepeatingWatermarkError extends Error {}

export const estimateDewatermark = async (
  samples: ReadonlyArray<{ blob: Blob; name: string; pixels?: number }>,
  options: DewatermarkEstimateOptions,
  signal?: AbortSignal,
): Promise<DewatermarkEstimateResult> => {
  const apiConfig = getApiConfig();
  const formData = new FormData();
  const chapter = samples.length > 32 || samples.reduce((sum, sample) => sum + (sample.pixels ?? 0), 0) > 64_000_000;
  if (chapter) formData.append('chapter', 'true');
  for (const sample of samples) {
    formData.append('files', sample.blob, sample.name);
  }
  formData.append(
    'options',
    JSON.stringify({
      boxes: options.boxes,
      alignment: options.alignment,
      searchRadius: options.searchRadius,
      minMatchScore: options.minMatchScore,
      maxAlpha: options.maxAlpha,
      neutralColor: options.neutralColor,
    }),
  );

  return fetchAndReadWithTimeoutAndRetry(
    `${apiConfig.localUrl}/dewatermark/estimate`,
    async (response) => {
      if (!response.ok) {
        const message = await extractErrorMessage(response, 'Watermark estimation failed');
        if (response.status === 422) throw new NoRepeatingWatermarkError(message);
        throw new Error(message);
      }
      const payload: unknown = await response.json();
      if (!isEstimateResult(payload)) {
        throw new Error('Unexpected response format from dewatermark estimation.');
      }
      return payload;
    },
    { method: 'POST', body: formData, signal },
    { timeoutMs: chapter ? Math.max(120_000, samples.length * 10_000) : 120_000, retryCount: 0 },
  );
};

export const checkQwenAvailability = (modelId: string, signal: AbortSignal): Promise<boolean> =>
  fetchAndReadWithTimeoutAndRetry(
    `${getApiConfig().localUrl}/pipeline/options`,
    async (response) => {
      if (!response.ok) throw new Error(await extractErrorMessage(response, 'Could not check Qwen-Image'));
      const data: unknown = await response.json();
      if (isRecord(data) && isRecord(data.stages) && Array.isArray(data.stages.imageEdit)) {
        const entry: unknown = data.stages.imageEdit.find((item: unknown) => isRecord(item) && item.key === modelId);
        if (isRecord(entry) && typeof entry.available === 'boolean') return entry.available;
      }
      throw new Error('Unexpected Qwen-Image availability response.');
    },
    { signal },
    { timeoutMs: 15_000, retryCount: 0 },
  );

export async function locateDewatermarkAreas(
  page: { blob: Blob; name: string },
  templateId: string,
  settings: DewatermarkApplySettings,
  signal: AbortSignal,
): Promise<DewatermarkRoi[]> {
  const form = new FormData();
  form.append('file', page.blob, page.name);
  form.append('options', JSON.stringify({ ...settings, templateId }));
  return fetchAndReadWithTimeoutAndRetry(
    getApiConfig().localUrl + '/dewatermark/locate',
    async (response) => {
      if (!response.ok) throw new Error(await extractErrorMessage(response, 'Watermark search failed'));
      const data: unknown = await response.json();
      if (!Array.isArray(data) || !data.every(isRoi) || data.some((box) =>
        !isPageIndex(box.x) || !isPageIndex(box.y) || !Number.isInteger(box.width) || !Number.isInteger(box.height) ||
        box.width < 8 || box.height < 8)) {
        throw new Error('Unexpected watermark areas.');
      }
      return data;
    },
    { method: 'POST', body: form, signal },
    { timeoutMs: 60_000, retryCount: 0 },
  );
}

export const repairDewatermarkWithQwen = async (
  page: { blob: Blob; name: string },
  boxes: readonly DewatermarkRoi[],
  signal: AbortSignal,
  seed = 42,
): Promise<Blob> => {
  const form = new FormData();
  form.append('file', page.blob, page.name);
  form.append('boxes', JSON.stringify(boxes));
  form.append('seed', String(seed));
  const executionId = `dewatermark-${crypto.randomUUID()}`;
  const { localUrl } = getApiConfig();
  try {
    return await fetchAndReadWithTimeoutAndRetry(
      `${localUrl}/dewatermark/repair`,
      async (response) => {
        if (!response.ok) throw new Error(await extractErrorMessage(response, 'Qwen-Image repair failed'));
        return response.blob();
      },
      { method: 'POST', body: form, signal, headers: { 'X-Koma-Execution-Id': executionId } },
      { timeoutMs: QWEN_CLEAN_TIMEOUT_MS, retryCount: 0 },
    );
  } catch (error) {
    if (signal.aborted || error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')) {
      try {
        await fetchAndReadWithTimeoutAndRetry(
          `${localUrl}/execution/cancel?execution_id=${encodeURIComponent(executionId)}`,
          async (response) => {
            if (!response.ok) throw new Error(await extractErrorMessage(response, 'Could not stop Qwen-Image'));
            await response.arrayBuffer();
          },
          { method: 'POST' },
          { timeoutMs: 3_000, retryCount: 0 },
        );
      } catch (cancelError) {
        console.warn('Failed to confirm Qwen-Image cancellation', cancelError);
      }
    }
    throw error;
  }
};

export const inpaintDewatermarkBoxes = async (
  page: { blob: Blob; name: string },
  boxes: readonly DewatermarkRoi[],
  modelKey: string,
  signal: AbortSignal,
): Promise<Blob> => {
  const form = new FormData();
  form.append('file', page.blob, page.name);
  form.append('model_key', modelKey);
  form.append('mask_dilation', '0');
  form.append('regions', JSON.stringify(boxes.map((box, index) => ({
    id: String(index),
    source: 'manual',
    bbox: [box.x, box.y, box.x + box.width, box.y + box.height],
  }))));
  return fetchAndReadWithTimeoutAndRetry(
    `${getApiConfig().localUrl}/inpaint`,
    async (response) => {
      if (!response.ok) throw new Error(await extractErrorMessage(response, 'Inpainting failed'));
      return response.blob();
    },
    { method: 'POST', body: form, signal },
    { timeoutMs: modelKey === QWEN_TURBO_ID ? QWEN_CLEAN_TIMEOUT_MS : 180_000, retryCount: 0 },
  );
};

export const applyDewatermark = async (
  page: { blob: Blob; name: string },
  templateId: string,
  settings: DewatermarkApplySettings,
  outputType: string,
  outputQuality: number,
  signal?: AbortSignal,
): Promise<DewatermarkApplyResponse> => {
  const apiConfig = getApiConfig();
  const formData = new FormData();
  formData.append('file', page.blob, page.name);
  formData.append(
    'options',
    JSON.stringify({
      templateId,
      strength: settings.strength,
      alphaThreshold: settings.alphaThreshold,
      dehalo: settings.dehalo,
      alignment: settings.alignment,
      searchRadius: settings.searchRadius,
      minMatchScore: settings.minMatchScore,
      anchors: settings.anchors,
      fillOpaque: settings.fillOpaque,
      offsetX: settings.offsetX,
      offsetY: settings.offsetY,
      outputFormat: normalizeOutputFormat(outputType),
      outputQuality: toBackendOutputQuality(outputQuality),
    }),
  );

  return fetchAndReadWithTimeoutAndRetry(
    `${apiConfig.localUrl}/dewatermark/apply`,
    async (response) => {
      if (!response.ok) {
        throw new Error(await extractErrorMessage(response, 'Watermark removal failed'));
      }
      const blob = await response.blob();
      return {
        blob,
        status: parsePageStatus(response.headers.get('X-Dewatermark-Status')),
        matches: parseHeaderInt(response.headers.get('X-Dewatermark-Matches'), 0),
        offsetX: parseHeaderInt(response.headers.get('X-Dewatermark-Offset-X'), 0),
        offsetY: parseHeaderInt(response.headers.get('X-Dewatermark-Offset-Y'), 0),
        matchScore: parseHeaderFloat(response.headers.get('X-Dewatermark-Match-Score'), 1),
      };
    },
    { method: 'POST', body: formData, signal },
    { timeoutMs: 60_000, retryCount: 0 },
  );
};

export const deleteDewatermarkTemplate = async (templateId: string): Promise<void> => {
  const apiConfig = getApiConfig();
  try {
    await fetchAndReadWithTimeoutAndRetry(
      `${apiConfig.localUrl}/dewatermark/templates/${encodeURIComponent(templateId)}`,
      async (response) => {
        await response.arrayBuffer();
      },
      { method: 'DELETE' },
      { timeoutMs: 10_000, retryCount: 0 },
    );
  } catch {
    return;
  }
};
