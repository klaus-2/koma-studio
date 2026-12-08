import type { PipelineBatchItemResult } from '@/types/dashboard.types';
import {
  LocalAioBatchError,
  parseBatchItemResult,
  parseBatchProgress,
  type BatchProgress,
} from './batch-wire';

const DEFAULT_POLL_INTERVAL_MS = 500;
const PROGRESS_TIMEOUT_MS = 3_000;
const MAX_CONSECUTIVE_POLL_FAILURES = 5;
const DEFAULT_RETRY_NOT_FOUND_DELAY_MS = 150;

export interface BatchPageStreamEvent {
  item: PipelineBatchItemResult;
  hasCleaned: boolean;
  cleanedUrl: string | null;
}

export interface BatchStageStreamEvent {
  stage: string;
  item: PipelineBatchItemResult;
  hasCleaned: boolean;
  cleanedUrl: string | null;
}

export interface StartBatchProgressStreamInput {
  localApiUrl: string;
  batchId: string;
  signal: AbortSignal;
  onUpdate: (progress: BatchProgress) => void;
  onStageResult?: (stage: BatchStageStreamEvent) => void;
  onPageResult?: (page: BatchPageStreamEvent) => void;
  onError?: (error: LocalAioBatchError) => void;
  headers?: HeadersInit;
  pollIntervalMs?: number;
  retryNotFoundAttempts?: number;
  retryNotFoundDelayMs?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const joinUrl = (base: string, path: string): string =>
  `${base.replace(/\/+$/, '')}${path}`;

const mergeHeaders = (
  baseHeaders: Record<string, string>,
  extraHeaders?: HeadersInit,
): Headers => {
  const merged = new Headers(extraHeaders);
  for (const [key, value] of Object.entries(baseHeaders)) {
    if (!merged.has(key)) {
      merged.set(key, value);
    }
  }
  return merged;
};

export const parseBatchPageStreamEvent = (
  payload: unknown,
  position = 0,
): BatchPageStreamEvent => {
  if (!isRecord(payload)) {
    throw new LocalAioBatchError('The batch page SSE event is not an object.');
  }
  const item = parseBatchItemResult(payload, position);
  const hasCleaned =
    typeof payload.has_cleaned === 'boolean' ? payload.has_cleaned : false;
  const rawCleanedUrl = payload.cleaned_url;
  const cleanedUrl =
    typeof rawCleanedUrl === 'string' && rawCleanedUrl.length > 0
      ? rawCleanedUrl
      : null;
  return {
    item,
    hasCleaned,
    cleanedUrl,
  };
};

export const parseBatchStageStreamEvent = (
  payload: unknown,
): BatchStageStreamEvent => {
  if (!isRecord(payload)) {
    throw new LocalAioBatchError('The batch stage SSE event is not an object.');
  }
  const stage = typeof payload.stage === 'string' ? payload.stage.trim() : '';
  if (stage.length === 0) {
    throw new LocalAioBatchError('The batch stage SSE event is missing stage.');
  }
  const item = parseBatchItemResult(payload.item, 0);
  const hasCleaned =
    typeof payload.has_cleaned === 'boolean' ? payload.has_cleaned : false;
  const rawCleanedUrl = payload.cleaned_url;
  const cleanedUrl =
    typeof rawCleanedUrl === 'string' && rawCleanedUrl.length > 0
      ? rawCleanedUrl
      : null;
  return {
    stage,
    item,
    hasCleaned,
    cleanedUrl,
  };
};

const waitAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

const parseSseBlock = (
  rawBlock: string,
): { eventName: string; data: string } | null => {
  const lines = rawBlock.split('\n');
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.length === 0 || line.startsWith(':')) {
      continue;
    }
    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    const rawValue = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return {
    eventName,
    data: dataLines.join('\n'),
  };
};

const normalizeSseChunk = (
  chunk: string,
  heldCarriageReturn: boolean,
): { text: string; heldCarriageReturn: boolean } => {
  if (chunk.length === 0) {
    return { text: '', heldCarriageReturn };
  }
  let source = chunk;
  let text = '';
  if (heldCarriageReturn) {
    text = '\n';
    if (source.startsWith('\n')) source = source.slice(1);
  }
  const hold = source.endsWith('\r');
  if (hold) source = source.slice(0, -1);
  text += source.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  return { text, heldCarriageReturn: hold };
};

export function startBatchProgressStream({
  localApiUrl,
  batchId,
  signal,
  onUpdate,
  onStageResult,
  onPageResult,
  onError,
  headers,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  retryNotFoundAttempts = 0,
  retryNotFoundDelayMs = DEFAULT_RETRY_NOT_FOUND_DELAY_MS,
}: StartBatchProgressStreamInput): () => void {
  let stopped = false;
  let completedDone = false;
  let fallbackStarted = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  let consecutiveFailures = 0;
  let pageCount = 0;
  const streamController = new AbortController();

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    streamController.abort();
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    signal.removeEventListener('abort', stop);
  };

  if (signal.aborted) {
    stop();
    return stop;
  }

  signal.addEventListener('abort', stop, { once: true });

  const startFallbackPolling = (): void => {
    if (stopped || completedDone || fallbackStarted || signal.aborted) {
      return;
    }
    fallbackStarted = true;
    const progressUrl = `${joinUrl(localApiUrl, '/pipeline/batch/progress')}?batch_id=${encodeURIComponent(batchId)}`;

    const tick = async (): Promise<void> => {
      if (stopped || pollInFlight || signal.aborted) {
        return;
      }
      pollInFlight = true;
      const timeoutController = new AbortController();
      const abortPoll = (): void => {
        timeoutController.abort();
      };
      streamController.signal.addEventListener('abort', abortPoll, { once: true });
      const timeoutId = setTimeout(abortPoll, PROGRESS_TIMEOUT_MS);

      try {
        const pollHeaders = mergeHeaders({ Accept: 'application/json' }, headers);
        const response = await fetch(progressUrl, {
          method: 'GET',
          headers: pollHeaders,
          signal: timeoutController.signal,
        });
        if (response.status === 404) {
          return;
        }
        if (!response.ok) {
          throw new LocalAioBatchError(
            `HTTP ${response.status}`,
            response.status,
          );
        }
        const payload: unknown = await response.json();
        const progress = parseBatchProgress(payload, response.status);
        consecutiveFailures = 0;
        if (stopped || signal.aborted) {
          return;
        }
        onUpdate(progress);
        if (progress.finished || progress.cancelled) {
          completedDone = true;
          stop();
        }
      } catch (err: unknown) {
        if (stopped || signal.aborted) {
          return;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures < MAX_CONSECUTIVE_POLL_FAILURES) {
          return;
        }
        stop();
        onError?.(
          err instanceof LocalAioBatchError
            ? err
            : new LocalAioBatchError(
                `The batch progress poll stopped after ${MAX_CONSECUTIVE_POLL_FAILURES} consecutive failures.`,
              ),
        );
      } finally {
        clearTimeout(timeoutId);
        streamController.signal.removeEventListener('abort', abortPoll);
        pollInFlight = false;
      }
    };

    pollTimer = setInterval(() => {
      void tick();
    }, pollIntervalMs);
    void tick();
  };

  const handleParsedEvent = (
    eventName: string,
    rawData: string,
    status: number,
  ): void => {
    if (stopped || signal.aborted) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }

    if (eventName === 'stage') {
      if (onStageResult !== undefined) {
        try {
          onStageResult(parseBatchStageStreamEvent(parsed));
        } catch {
          // Ignore malformed incremental stage frames; final report is authoritative.
        }
      }
      return;
    }

    if (eventName === 'page') {
      if (onPageResult !== undefined) {
        onPageResult(parseBatchPageStreamEvent(parsed, pageCount));
      }
      pageCount += 1;
      return;
    }

    if (eventName === 'done') {
      const progress = parseBatchProgress(parsed, status);
      completedDone = true;
      onUpdate(progress);
      stop();
      return;
    }

    if (eventName === 'progress' || eventName === 'message') {
      const progress = parseBatchProgress(parsed, status);
      onUpdate(progress);
      if (progress.finished || progress.cancelled) {
        completedDone = true;
        stop();
      }
    }
  };

  const runStream = async (): Promise<void> => {
    const eventsUrl = joinUrl(
      localApiUrl,
      `/pipeline/batch/${encodeURIComponent(batchId)}/events`,
    );
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    try {
      let response: Response | null = null;
      let attemptsRemaining = Math.max(0, Math.floor(retryNotFoundAttempts));

      while (!stopped && !signal.aborted) {
        response = await fetch(eventsUrl, {
          method: 'GET',
          headers: mergeHeaders({ Accept: 'text/event-stream' }, headers),
          signal: streamController.signal,
        });
        if (response.status === 404 && attemptsRemaining > 0) {
          attemptsRemaining -= 1;
          await waitAbortable(retryNotFoundDelayMs, streamController.signal);
          continue;
        }
        break;
      }

      if (stopped || signal.aborted) {
        return;
      }

      if (response === null || !response.ok || response.body === null) {
        startFallbackPolling();
        return;
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let heldCarriageReturn = false;

      const flushCompleteBlocks = (status: number): void => {
        let boundaryIndex = buffer.indexOf('\n\n');
        while (boundaryIndex !== -1) {
          const rawBlock = buffer.slice(0, boundaryIndex);
          buffer = buffer.slice(boundaryIndex + 2);
          const event = parseSseBlock(rawBlock);
          if (event !== null) {
            handleParsedEvent(event.eventName, event.data, status);
          }
          if (stopped || completedDone) {
            return;
          }
          boundaryIndex = buffer.indexOf('\n\n');
        }
      };

      while (!signal.aborted) {
        if (stopped || completedDone) {
          break;
        }
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        const normalized = normalizeSseChunk(
          decoder.decode(chunk.value, { stream: true }),
          heldCarriageReturn,
        );
        heldCarriageReturn = normalized.heldCarriageReturn;
        buffer += normalized.text;

        flushCompleteBlocks(response.status);
        if (stopped || completedDone) {
          return;
        }
      }

      const trailing = normalizeSseChunk(decoder.decode(), heldCarriageReturn);
      heldCarriageReturn = trailing.heldCarriageReturn;
      if (trailing.text.length > 0) {
        buffer += trailing.text;
      }
      if (heldCarriageReturn) {
        buffer += '\n';
      }
      if (!stopped && !completedDone) {
        flushCompleteBlocks(response.status);
      }
      if (!stopped && !completedDone && buffer.trim().length > 0) {
        const event = parseSseBlock(buffer);
        if (event !== null) {
          handleParsedEvent(event.eventName, event.data, response.status);
        }
      }

      if (!stopped && !completedDone && !signal.aborted) {
        startFallbackPolling();
      }
    } catch {
      if (!stopped && !completedDone && !signal.aborted) {
        startFallbackPolling();
      }
    } finally {
      if (reader !== null) {
        await reader.cancel().catch(() => undefined);
      }
    }
  };

  void runStream();
  return stop;
}
