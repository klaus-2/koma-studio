/**
 * Local (non-cloud) AIO batch transport: one `POST /pipeline/batch` request per
 * chunk of up to 20 images, a capacity preflight and 500 ms progress polling.
 * The response shapes are validated in `batch-wire.ts`; the report becomes
 * per-image results through `batch-mapping.ts`.
 *
 * Every request carries a client-generated `batch_id` (shared with the poller,
 * so progress is observable while the request is still in flight) and the
 * server echoes it as `X-Koma-Batch-Id`.
 */
import {
  mapBatchReportToAioResults,
  type BatchMappingAioSteps,
  type BatchMappingImage,
} from '@/pages/dashboard/lib/batch-mapping';
import {
  LocalAioBatchError,
  parseBatchCapacity,
  parseBatchProgress,
  parsePipelineBatchReport,
  type BatchCapacity,
  type BatchProgress,
} from '@/pages/dashboard/lib/batch-wire';
import { createAioAbortError } from '@/pages/dashboard/lib/run-aio-batch';
import { QWEN_CLEAN_TIMEOUT_MS, QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';
import type {
  AioBatchImageResult,
  AioPipelineSnapshotKey,
  AioTextRegion,
  PipelineBatchItemResult,
  PipelineBatchReport,
} from '@/types/dashboard.types';
import type {
  CustomLlmRequestProfile,
  LlmRequestSettings,
} from '@/utils/customLlm';
import { toCustomLlmRequestPayload } from '@/utils/customLlm';
import { parseResponseErrorMessage } from '@/utils/dashboard.utils';
import { fetchWithTimeoutAndRetry } from '@/utils/http';
import { releasePage } from '@/utils/page-source';
import type { RenderTextStyle } from '@/utils/renderText';
import type { TypographyPresetStateV1 } from '@/typography/types';
import { useAioStageTimingStore } from '@/pages/dashboard/stores/aio-stage-timing-store';
import {
  startBatchProgressStream,
  type BatchStageStreamEvent,
} from './local-aio-batch-stream';

export const BATCH_REPORT_FILENAME = 'batch_report.json';

/**
 * The backend accepts up to 64 images; the client sends at most 20 per chunk.
 *
 * An archive-backed page is not resident: its bytes are materialized for the
 * request and released right after. A chunk that holds one therefore holds
 * exactly one page — 20 materialized pages would defeat the lazy-page
 * contract (see `planBatchChunks`).
 */
export const LOCAL_AIO_BATCH_CHUNK_SIZE = 20;
export const BATCH_PROGRESS_POLL_INTERVAL_MS = 500;

/**
 * Consecutive non-404 poll failures tolerated before the progress ticker stops
 * and surfaces its typed, recoverable error state (the batch keeps running).
 */
export const MAX_CONSECUTIVE_POLL_FAILURES = 5;

export const FALLBACK_BATCH_MAX_IMAGES = 64;
export const FALLBACK_BATCH_MAX_IMAGE_BYTES = 50 * 1024 * 1024;
export const FALLBACK_BATCH_EFFECTIVE_CONCURRENCY = 4;
export const FALLBACK_BATCH_PER_IMAGE_BUDGET_SECONDS = 1_200;

const CAPACITY_TIMEOUT_MS = 10_000;
const PROGRESS_TIMEOUT_MS = 10_000;
const REQUEST_SLACK_MS = 120_000;

export interface FetchBatchCapacityInput {
  localApiUrl: string;
  concurrency: number;
  signal?: AbortSignal;
}

export interface LocalAioBatchGpuStages {
  detectText: boolean;
  recognizeText: boolean;
  getTranslations?: boolean;
  segmentText: boolean;
  cleanImage: boolean;
}

export interface LocalAioBatchOptions {
  sourceLanguage: string;
  targetLanguage: string;
  detectModelKey: string;
  ocrModelKey: string;
  translationModelKey: string;
  segmentModelKey: string;
  cleanModelKey: string;
  aioSteps: BatchMappingAioSteps;
  llmSettings: LlmRequestSettings;
  maskDilation: number;
  hdStrategy: string;
  bypassCacheStages?: readonly string[];
  hdResizeLimit: number;
  hdCropMargin: number;
  hdCropTriggerSize: number;
  gpuStages?: LocalAioBatchGpuStages;
  /** Request-scoped Custom AI profile; empty api_base/model is a backend error. */
  translationCustomProfile?: CustomLlmRequestProfile | null;
  renderDefaultStyle: RenderTextStyle;
  typographyPresetState: TypographyPresetStateV1;
  applyDetectedGradientToStyle: (
    region: AioTextRegion,
    style: RenderTextStyle,
  ) => RenderTextStyle;
  minRegionSize: number;
  maxAreaRatio?: number;
  priorityIndex?: number;
  cleanFileName?: (image: BatchMappingImage, index: number) => string;
  parseApiError: (response: Response) => Promise<string>;
}

export interface RunLocalAioBatchInput {
  localApiUrl: string;
  images: ReadonlyArray<BatchMappingImage>;
  options: LocalAioBatchOptions;
  capacity: BatchCapacity;
  signal?: AbortSignal;
  /**
   * Caller-owned id, so a progress poller can follow the run before the POST
   * resolves. Generated locally when omitted.
   */
  batchId?: string;
  /** Fired synchronously with the resolved id, before the request is sent. */
  onBatchId?: (batchId: string) => void;
  /** Fired once the mapped results are ready (no polling in this helper). */
  onProgress?: (completed: number, total: number) => void;
}

/**
 * Stage names the batch route reports, mapped onto the AIO stage keys the UI
 * draws. Kept here because this module owns the wire contract.
 */
const BATCH_STAGE_TO_AIO_KEY: Record<string, AioPipelineSnapshotKey> = {
  detect: 'detectText',
  ocr: 'recognizeText',
  translation: 'getTranslations',
  segment: 'segmentText',
  clean: 'cleanImage',
};

export const aioStageKeyForBatchStage = (
  stage: string | null,
): AioPipelineSnapshotKey | null =>
  stage === null ? null : (BATCH_STAGE_TO_AIO_KEY[stage] ?? null);

/**
 * Progress units the sidecar will report per image: detect always runs, the
 * rest follow the requested steps — the same rule that decides the `run_*`
 * fields this module puts on the form.
 */
export const countBatchStageUnits = (aioSteps: BatchMappingAioSteps): number =>
  1 +
  [
    aioSteps.recognizeText,
    aioSteps.getTranslations,
    aioSteps.segmentText,
    aioSteps.cleanImage,
  ].filter(Boolean).length;

/** What the AIO shell needs to draw one polled moment of a chunk. */
export interface BatchChunkState {
  chunkNumber: number;
  chunkCount: number;
  /** Run-wide index of the image the sidecar reported. */
  imageIndex: number;
  /** In-flight backend stage, or null until the first stage event. */
  stage: string | null;
  name: string;
}

/**
 * Poll-failure member of the chunk state: the progress poll gave up after
 * `MAX_CONSECUTIVE_POLL_FAILURES` consecutive transport failures. Recoverable —
 * the chunk request keeps running and still resolves the batch; only the live
 * progress display stops updating until the next chunk state arrives.
 */
export interface BatchChunkPollFailedState extends BatchChunkState {
  /** Always null: no in-flight stage is known once the poll stopped. */
  stage: null;
  /** The typed error that ended the poll. */
  pollError: LocalAioBatchError;
}

export interface FetchBatchProgressInput {
  localApiUrl: string;
  batchId: string;
  signal?: AbortSignal;
}

export interface StartBatchProgressPollingInput {
  localApiUrl: string;
  batchId: string;
  signal: AbortSignal;
  onUpdate: (progress: BatchProgress) => void;
  /**
   * Fired once when `MAX_CONSECUTIVE_POLL_FAILURES` consecutive polls fail.
   * Recoverable: the batch itself keeps running; only the live progress
   * display stops updating.
   */
  onError?: (error: LocalAioBatchError) => void;
  intervalMs?: number;
}

export interface ResolveBatchCapacityInput {
  localApiUrl: string;
  concurrency: number;
  signal?: AbortSignal;
}

export interface ResolvedBatchCapacity {
  capacity: BatchCapacity;
  /** True when the preflight failed and the conservative defaults were used. */
  fallback: boolean;
}

export interface BatchChunkStageEvent {
  chunkNumber: number;
  chunkCount: number;
  /** Run-wide index of the image whose stage just completed. */
  imageIndex: number;
  /** Backend stage that just finished ('detect' | 'ocr' | 'translation' | 'segment' | 'clean'). */
  stage: string;
  item: PipelineBatchItemResult;
  hasCleaned: boolean;
  cleanedUrl: string | null;
  cleanedAbsoluteUrl: string | null;
}

export interface RunLocalAioBatchChunksInput {
  localApiUrl: string;
  images: ReadonlyArray<BatchMappingImage>;
  options: LocalAioBatchOptions;
  capacity: BatchCapacity;
  signal: AbortSignal;
  /** Run-wide completed/total, offset by the finished chunks. */
  onProgress?: (completed: number, total: number) => void;
  /**
   * Current chunk (`1..chunkCount`) plus the image the backend is working on.
   * Also fires once with the poll-failed state when the chunk's progress poll
   * gives up (recoverable — the chunk keeps running).
   */
  onChunkState?: (state: BatchChunkState | BatchChunkPollFailedState) => void;
  onStageResult?: (event: BatchChunkStageEvent) => void;
  onWireProgress?: (progress: BatchProgress) => void;
  beforeChunk?: () => Promise<void>;
  onChunkSettled?: (results: readonly AioBatchImageResult[]) => void;
}

export interface LocalAioBatchChunksResult {
  batchIds: string[];
  results: AioBatchImageResult[];
}

export interface LocalAioBatchRunResult {
  batchId: string;
  report: PipelineBatchReport;
  results: AioBatchImageResult[];
  zipEntries: Readonly<Record<string, Uint8Array>> | null;
}


const joinUrl = (base: string, path: string): string =>
  `${base.replace(/\/+$/, '')}${path}`;

const readJsonBody = async (
  response: Response,
  invalidMessage: string,
): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    throw new LocalAioBatchError(invalidMessage, response.status);
  }
};

/**
 * `GET /pipeline/batch/capacity` preflight. No session header: the desktop
 * origin is admitted before the session check on the local backend.
 */
export async function fetchBatchCapacity({
  localApiUrl,
  concurrency,
  signal,
}: FetchBatchCapacityInput): Promise<BatchCapacity> {
  const response = await fetchWithTimeoutAndRetry(
    `${joinUrl(localApiUrl, '/pipeline/batch/capacity')}?concurrency=${encodeURIComponent(String(concurrency))}`,
    { method: 'GET' },
    { timeoutMs: CAPACITY_TIMEOUT_MS, retryCount: 0, signal },
  );

  if (!response.ok) {
    throw new LocalAioBatchError(
      await parseResponseErrorMessage(response),
      response.status,
    );
  }

  return parseBatchCapacity(
    await readJsonBody(
      response,
      'The batch capacity response is not valid JSON.',
    ),
    response.status,
  );
}

/**
 * Conservative preflight fallback when the capacity probe is unreachable: 64
 * images of 50 MiB, a 1200 s per-image budget and at most 4 effective threads —
 * never more than the caller requested.
 */
export function buildFallbackBatchCapacity(
  requestedConcurrency: number,
): BatchCapacity {
  return {
    maxImages: FALLBACK_BATCH_MAX_IMAGES,
    maxImageBytes: FALLBACK_BATCH_MAX_IMAGE_BYTES,
    requestedConcurrency,
    effectiveConcurrency: Math.max(
      1,
      Math.min(FALLBACK_BATCH_EFFECTIVE_CONCURRENCY, requestedConcurrency),
    ),
    perImageBudgetSeconds: FALLBACK_BATCH_PER_IMAGE_BUDGET_SECONDS,
  };
}

/**
 * One preflight per run. A failure is not fatal: the documented conservative
 * capacity is returned with `fallback: true` so the run still starts.
 */
export async function resolveBatchCapacity({
  localApiUrl,
  concurrency,
  signal,
}: ResolveBatchCapacityInput): Promise<ResolvedBatchCapacity> {
  try {
    const capacity = await fetchBatchCapacity({ localApiUrl, concurrency, signal });
    return { capacity, fallback: false };
  } catch {
    return {
      capacity: buildFallbackBatchCapacity(concurrency),
      fallback: true,
    };
  }
}


/**
 * `GET /pipeline/batch/progress`. Returns `null` for 404 — the backend reports
 * an unknown, expired (or not yet registered) batch that way.
 */
export async function fetchBatchProgress({
  localApiUrl,
  batchId,
  signal,
}: FetchBatchProgressInput): Promise<BatchProgress | null> {
  const response = await fetchWithTimeoutAndRetry(
    `${joinUrl(localApiUrl, '/pipeline/batch/progress')}?batch_id=${encodeURIComponent(batchId)}`,
    { method: 'GET' },
    { timeoutMs: PROGRESS_TIMEOUT_MS, retryCount: 0, signal },
  );

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new LocalAioBatchError(
      await parseResponseErrorMessage(response),
      response.status,
    );
  }

  const payload = await readJsonBody(
    response,
    'The batch progress response is not valid JSON.',
  );
  return parseBatchProgress(payload, response.status);
}

/**
 * Poll progress every 500 ms until the run finishes/is cancelled, the signal
 * aborts or the caller stops it. A 404 means the backend has not registered the
 * batch yet (uploads are spooled before registration) or the entry already
 * expired, so it must NOT stop the ticker: the chunk request's completion (or
 * its abort) stops it through the caller's `finally`. Any other poll failure is
 * tolerated while it stays transient; once `MAX_CONSECUTIVE_POLL_FAILURES`
 * polls fail in a row the ticker stops, `onError` fires once with the typed
 * error and the batch keeps running (only the live progress display stops
 * updating). The returned stop function is idempotent and always clears the
 * timer.
 */
export function startBatchProgressPolling({
  localApiUrl,
  batchId,
  signal,
  onUpdate,
  onError,
  intervalMs = BATCH_PROGRESS_POLL_INTERVAL_MS,
}: StartBatchProgressPollingInput): () => void {
  let stopped = false;
  let inFlight = false;
  let consecutiveFailures = 0;

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) {
      return;
    }
    if (signal.aborted) {
      stop();
      return;
    }

    inFlight = true;
    try {
      const progress = await fetchBatchProgress({
        localApiUrl,
        batchId,
        signal,
      });
      if (progress === null) {
        // Not registered yet (upload still spooling) or expired: keep ticking.
        return;
      }
      consecutiveFailures = 0;
      if (stopped || signal.aborted) {
        return;
      }
      onUpdate(progress);
      if (progress.finished || progress.cancelled) {
        stop();
      }
    } catch {
      if (stopped || signal.aborted) {
        return;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures < MAX_CONSECUTIVE_POLL_FAILURES) {
        return;
      }
      stop();
      onError?.(
        new LocalAioBatchError(
          `The batch progress poll stopped after ${MAX_CONSECUTIVE_POLL_FAILURES} consecutive failures.`,
        ),
      );
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  if (signal.aborted) {
    stop();
  } else {
    signal.addEventListener('abort', stop, { once: true });
  }

  return stop;
}

export const createBatchId = (): string => crypto.randomUUID();

const appendBoolean = (
  form: FormData,
  key: string,
  value: boolean,
): void => {
  form.append(key, value ? 'true' : 'false');
};

/**
 * Build the multipart body for one chunk.
 *
 * Each page's bytes are materialized here, with the file name spelled out:
 * the backend echoes `upload.filename` and `batch-mapping.ts` matches the
 * report results by that name.
 */
const buildBatchForm = async (
  images: ReadonlyArray<BatchMappingImage>,
  options: LocalAioBatchOptions,
  capacity: BatchCapacity,
  batchId: string,
): Promise<FormData> => {
  const form = new FormData();
  for (const image of images) {
    form.append('files', await image.file.toBlob(), image.file.name);
  }

  form.append('source_language', options.sourceLanguage);
  form.append('target_language', options.targetLanguage);
  form.append('detect_model_key', options.detectModelKey);
  form.append('ocr_model_key', options.ocrModelKey);
  form.append('translation_model_key', options.translationModelKey);
  form.append('segment_model_key', options.segmentModelKey);
  form.append('clean_model_key', options.cleanModelKey);
  form.append('run_detect', 'true');
  appendBoolean(form, 'run_ocr', options.aioSteps.recognizeText);
  appendBoolean(form, 'run_translation', options.aioSteps.getTranslations);
  appendBoolean(form, 'run_segment', options.aioSteps.segmentText);
  appendBoolean(form, 'run_clean', options.aioSteps.cleanImage);
  form.append('concurrency', String(capacity.effectiveConcurrency));
  form.append('batch_id', batchId);
  form.append('mask_dilation', String(options.maskDilation));
  form.append('hd_strategy', options.hdStrategy);
  form.append('hd_strategy_resize_limit', String(options.hdResizeLimit));
  form.append('hd_strategy_crop_margin', String(options.hdCropMargin));
  form.append('hd_strategy_crop_trigger_size', String(options.hdCropTriggerSize));
  form.append('llm_settings', JSON.stringify(options.llmSettings));

  const translationCustomPayload = toCustomLlmRequestPayload(
    options.translationCustomProfile,
  );
  if (translationCustomPayload) {
    form.append('translation_custom_llm', JSON.stringify(translationCustomPayload));
  }

  if (options.gpuStages) {
    appendBoolean(form, 'use_gpu_detect', options.gpuStages.detectText);
    appendBoolean(form, 'use_gpu_ocr', options.gpuStages.recognizeText);
    if (options.gpuStages.getTranslations !== undefined) {
      appendBoolean(form, 'use_gpu_translation', options.gpuStages.getTranslations);
    }
    appendBoolean(form, 'use_gpu_segment', options.gpuStages.segmentText);
    appendBoolean(form, 'use_gpu_clean', options.gpuStages.cleanImage);
  }
  if (
    options.priorityIndex !== undefined &&
    Number.isSafeInteger(options.priorityIndex) &&
    options.priorityIndex >= 0
  ) {
    form.append('priority_index', String(options.priorityIndex));
  }
  if (options.bypassCacheStages && options.bypassCacheStages.length > 0) {
    form.append('bypass_cache_stages', JSON.stringify(options.bypassCacheStages));
  }

  return form;
};

const resolveTimeoutMs = (
  imageCount: number,
  capacity: BatchCapacity,
): number => {
  if (
    !Number.isSafeInteger(capacity.effectiveConcurrency) ||
    capacity.effectiveConcurrency < 1
  ) {
    throw new LocalAioBatchError(
      'The batch capacity response has an invalid effective concurrency.',
    );
  }
  if (
    !Number.isFinite(capacity.perImageBudgetSeconds) ||
    capacity.perImageBudgetSeconds <= 0
  ) {
    throw new LocalAioBatchError(
      'The batch capacity response has an invalid per-image budget.',
    );
  }
  const waves = Math.max(
    1,
    Math.ceil(imageCount / capacity.effectiveConcurrency),
  );
  return (
    capacity.perImageBudgetSeconds * 1000 * waves + REQUEST_SLACK_MS
  );
};

const readZipReport = (
  entries: Record<string, Uint8Array>,
  status: number,
  decode: (bytes: Uint8Array) => string,
): PipelineBatchReport => {
  const reportBytes = entries[BATCH_REPORT_FILENAME];
  if (!reportBytes) {
    throw new LocalAioBatchError(
      `The batch archive does not contain ${BATCH_REPORT_FILENAME}.`,
      status,
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(decode(reportBytes));
  } catch {
    throw new LocalAioBatchError(
      `${BATCH_REPORT_FILENAME} is not valid JSON.`,
      status,
    );
  }
  return parsePipelineBatchReport(payload);
};

/**
 * Execute every image through one `/pipeline/batch` request and map the
 * response back to `AioBatchImageResult[]`.
 */
export async function runLocalAioBatch({
  localApiUrl,
  images,
  options,
  capacity,
  signal,
  batchId: requestedBatchId,
  onBatchId,
  onProgress,
}: RunLocalAioBatchInput): Promise<LocalAioBatchRunResult> {
  if (images.length === 0) {
    throw new LocalAioBatchError('The batch has no images.');
  }
  if (images.length > capacity.maxImages) {
    throw new LocalAioBatchError(
      `The batch has ${images.length} images but the local backend accepts at most ${capacity.maxImages} per request.`,
    );
  }

  const cleanCapacity = options.aioSteps.cleanImage && options.cleanModelKey === QWEN_TURBO_ID
    ? { ...capacity, effectiveConcurrency: 1, perImageBudgetSeconds: QWEN_CLEAN_TIMEOUT_MS / 1000 }
    : capacity;
  const timeoutMs = resolveTimeoutMs(images.length, cleanCapacity);
  const batchId = requestedBatchId?.trim() || createBatchId();
  onBatchId?.(batchId);
  try {
    const form = await buildBatchForm(images, options, cleanCapacity, batchId);

    // The request owns the materialized bytes from here on; the pages' own
    // caches are released as soon as the request settles.
    const response = await fetchWithTimeoutAndRetry(
      joinUrl(localApiUrl, '/pipeline/batch'),
      { method: 'POST', body: form },
      { timeoutMs, retryCount: 0, signal },
    );

    if (!response.ok) {
      const message = await options.parseApiError(response);
      throw new LocalAioBatchError(message, response.status);
    }

    const headerBatchId = response.headers.get('X-Koma-Batch-Id')?.trim() || null;
    let report: PipelineBatchReport;
    let zipEntries: Readonly<Record<string, Uint8Array>> | null = null;

    if (options.aioSteps.cleanImage) {
      // Archive extraction is only needed for clean batches; keep the
      // inflater out of the dashboard boot graph.
      const { strFromU8, unzipSync } = await import('fflate');
      let entries: Record<string, Uint8Array>;
      try {
        entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
      } catch {
        throw new LocalAioBatchError(
          'The batch archive could not be read.',
          response.status,
        );
      }
      report = readZipReport(entries, response.status, strFromU8);
      zipEntries = entries;
    } else {
      const payload = await readJsonBody(
        response,
        'The batch response is not valid JSON.',
      );
      report = parsePipelineBatchReport(payload);
    }

    const resolvedBatchId = headerBatchId ?? (report.batch_id?.trim() || batchId);
    useAioStageTimingStore
      .getState()
      .ingestReportItems(resolvedBatchId, report.results);

    const results = mapBatchReportToAioResults({
      report,
      images,
      zipEntries,
      aioSteps: options.aioSteps,
      ocrModelKey: options.ocrModelKey,
      targetLanguage: options.targetLanguage,
      renderDefaultStyle: options.renderDefaultStyle,
      typographyPresetState: options.typographyPresetState,
      applyDetectedGradientToStyle: options.applyDetectedGradientToStyle,
      minRegionSize: options.minRegionSize,
      maxAreaRatio: options.maxAreaRatio,
      cleanFileName: options.cleanFileName,
    });

    const total = Math.max(report.total_images, report.results.length);
    onProgress?.(results.length, total);

    return {
      batchId: resolvedBatchId,
      report,
      results,
      zipEntries,
    };
  } finally {
    // The request is over: the pages' materialized bytes are not needed
    // anymore. A direct upload owns its bytes and ignores this.
    for (const image of images) {
      releasePage(image);
    }
  }
}

/**
 * Split the images into sequential chunks.
 *
 * A chunk holds up to `LOCAL_AIO_BATCH_CHUNK_SIZE` images, but an
 * archive-backed page must be alone: its bytes are materialized for the
 * request and released right after, so a chunk that mixed it with 19 others
 * would hold a whole chapter's worth of pages at once. Direct uploads are
 * already resident, so they keep the full chunk size.
 */
export const planBatchChunks = (
  images: ReadonlyArray<BatchMappingImage>,
): BatchMappingImage[][] => {
  const chunks: BatchMappingImage[][] = [];
  let current: BatchMappingImage[] = [];

  for (const image of images) {
    if (image.file.kind === 'archive') {
      // Archive-backed page: its own chunk.
      if (current.length > 0) {
        chunks.push(current);
        current = [];
      }
      chunks.push([image]);
      continue;
    }
    if (current.length >= LOCAL_AIO_BATCH_CHUNK_SIZE) {
      chunks.push(current);
      current = [];
    }
    current.push(image);
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
};

/**
 * Run every image through `/pipeline/batch`, one sequential chunk of at most
 * `LOCAL_AIO_BATCH_CHUNK_SIZE` images at a time. Chunk N+1 never starts before
 * chunk N resolves; each chunk's poller starts before its request and is
 * stopped in `finally`, so no timer survives a chunk (or an abort/unmount).
 */
export async function runLocalAioBatchChunks({
  localApiUrl,
  images,
  options,
  capacity,
  signal,
  onProgress,
  onChunkState,
  onStageResult,
  onWireProgress,
  beforeChunk,
  onChunkSettled,
}: RunLocalAioBatchChunksInput): Promise<LocalAioBatchChunksResult> {
  const total = images.length;
  const results: AioBatchImageResult[] = [];
  const batchIds: string[] = [];

  if (total === 0) {
    return { batchIds, results };
  }

  const chunks = planBatchChunks(images);
  const chunkCount = chunks.length;
  const stageUnitsPerImage = countBatchStageUnits(options.aioSteps);
  const totalUnits = total * stageUnitsPerImage;
  let offset = 0;

  for (let chunkNumber = 1; chunkNumber <= chunkCount; chunkNumber += 1) {
    if (signal.aborted) {
      throw createAioAbortError();
    }

    if (beforeChunk !== undefined) {
      await beforeChunk();
      if (signal.aborted) {
        throw createAioAbortError();
      }
    }

    const chunk = chunks[chunkNumber - 1] ?? [];
    const batchId = createBatchId();
    batchIds.push(batchId);
    onChunkState?.({
      chunkNumber,
      chunkCount,
      imageIndex: offset,
      stage: null,
      name: chunk[0]?.file.name ?? '',
    });

    let lastPolledIndex = offset;
    let lastPolledName = chunk[0]?.file.name ?? '';

    const handleProgressUpdate = (progress: BatchProgress): void => {
      onWireProgress?.(progress);
      // Units, not finished images: a 20-page run with one slow translation
      // would otherwise sit at 0% until the first page fully completes.
      // Hold started stages 0.5 units short of completion while finished is
      // false so entering the final stage does not jump straight to 99%.
      const totalChunkUnits = chunk.length * stageUnitsPerImage;
      const completedChunkUnits = progress.completed * stageUnitsPerImage;
      const chunkUnits = progress.finished
        ? totalChunkUnits
        : progress.stageUnitsStarted !== null
          ? Math.min(
              Math.max(
                completedChunkUnits,
                Math.max(0, progress.stageUnitsStarted - 0.5),
              ),
              Math.max(0, totalChunkUnits - 0.5),
            )
          : Math.min(completedChunkUnits, Math.max(0, totalChunkUnits - 0.5));
      onProgress?.(offset * stageUnitsPerImage + chunkUnits, totalUnits);
      if (progress.currentName.length > 0) {
        lastPolledIndex = offset + progress.currentIndex;
        lastPolledName = progress.currentName;
        onChunkState?.({
          chunkNumber,
          chunkCount,
          imageIndex: offset + progress.currentIndex,
          stage: progress.currentStage,
          name: progress.currentName,
        });
      }
    };
    const handleProgressError = (pollError: LocalAioBatchError): void => {
      onChunkState?.({
        chunkNumber,
        chunkCount,
        imageIndex: lastPolledIndex,
        stage: null,
        name: lastPolledName,
        pollError,
      });
    };

    const stopPolling =
      onStageResult !== undefined
        ? startBatchProgressStream({
            localApiUrl,
            batchId,
            signal,
            retryNotFoundAttempts: 20,
            retryNotFoundDelayMs: 150,
            onUpdate: handleProgressUpdate,
            onStageResult: (stageEvent: BatchStageStreamEvent) => {
              onStageResult({
                chunkNumber,
                chunkCount,
                imageIndex: offset + stageEvent.item.index,
                stage: stageEvent.stage,
                item: stageEvent.item,
                hasCleaned: stageEvent.hasCleaned,
                cleanedUrl: stageEvent.cleanedUrl,
                cleanedAbsoluteUrl:
                  stageEvent.hasCleaned && stageEvent.cleanedUrl !== null
                    ? joinUrl(localApiUrl, stageEvent.cleanedUrl)
                    : null,
              });
            },
            onError: handleProgressError,
          })
        : startBatchProgressPolling({
            localApiUrl,
            batchId,
            signal,
            onUpdate: handleProgressUpdate,
            onError: handleProgressError,
          });

    try {
      const chunkResult = await runLocalAioBatch({
        localApiUrl,
        images: chunk,
        options,
        capacity,
        signal,
        batchId,
      });
      results.push(...chunkResult.results);
      onChunkSettled?.(chunkResult.results);
      onProgress?.((offset + chunk.length) * stageUnitsPerImage, totalUnits);
    } finally {
      stopPolling();
      offset += chunk.length;
    }
  }

  return { batchIds, results };
}

export {
  parseBatchPageStreamEvent,
  parseBatchStageStreamEvent,
  startBatchProgressStream,
  type BatchPageStreamEvent,
  type BatchStageStreamEvent,
  type StartBatchProgressStreamInput,
} from './local-aio-batch-stream';
