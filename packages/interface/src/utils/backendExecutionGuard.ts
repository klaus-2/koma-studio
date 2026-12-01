import { desktopBridge } from '../lib/desktop-bridge';
import { fetchWithTimeoutAndRetry } from './http';

export type BackendCleanupReason = 'completed' | 'error' | 'timeout' | 'abort';

export interface ReleaseBackendExecutionOptions {
  readonly localApiUrl: string;
  readonly reason: BackendCleanupReason;
  readonly onBackendRestarted?: () => void;
  readonly cancelPollIntervalMs?: number;
  readonly cancelGraceWindowMs?: number;
}

export interface ReleaseBackendExecutionResult {
  readonly restarted: boolean;
  readonly cleared: boolean;
}

interface ActiveExecutionResponse {
  activeCount?: unknown;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_GRACE_WINDOW_MS = 3_500;
const CANCEL_REQUEST_TIMEOUT_MS = 3_000;
const ACTIVE_CHECK_TIMEOUT_MS = 2_000;
const CLEAR_CACHES_TIMEOUT_MS = 5_000;

let inFlightBackendRestart: Promise<boolean> | null = null;

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function postBestEffort(url: string, timeoutMs: number): Promise<boolean> {
  if (typeof globalThis.fetch !== 'function') {
    return false;
  }
  try {
    const response = await fetchWithTimeoutAndRetry(
      url,
      { method: 'POST' },
      { timeoutMs, retryCount: 0 },
    );
    return response.ok;
  } catch {
    return false;
  }
}

async function readActiveExecutionCount(baseUrl: string): Promise<number | null> {
  if (typeof globalThis.fetch !== 'function') {
    return null;
  }
  try {
    const response = await fetchWithTimeoutAndRetry(
      `${baseUrl}/execution/active`,
      { method: 'GET' },
      { timeoutMs: ACTIVE_CHECK_TIMEOUT_MS, retryCount: 0 },
    );
    if (!response.ok) {
      return null;
    }
    const payload: unknown = await response.json();
    if (typeof payload !== 'object' || payload === null) {
      return null;
    }
    const count = (payload as ActiveExecutionResponse).activeCount;
    return typeof count === 'number' && Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

async function waitForBackendIdle(
  baseUrl: string,
  graceWindowMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, graceWindowMs);
  while (true) {
    const activeCount = await readActiveExecutionCount(baseUrl);
    if (activeCount === 0 || activeCount === null) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
  }
}

async function restartBackendOnce(): Promise<boolean> {
  const restart = desktopBridge.desktop?.restartLocalBackend;
  if (!restart) {
    return false;
  }
  if (!inFlightBackendRestart) {
    inFlightBackendRestart = restart()
      .then((ok) => Boolean(ok))
      .catch(() => false)
      .finally(() => {
        inFlightBackendRestart = null;
      });
  }
  return inFlightBackendRestart;
}

export async function releaseBackendExecutionResources(
  options: ReleaseBackendExecutionOptions,
): Promise<ReleaseBackendExecutionResult> {
  const baseUrl = normalizeBaseUrl(options.localApiUrl);
  if (!baseUrl) {
    return { restarted: false, cleared: false };
  }

  if (options.reason === 'timeout' || options.reason === 'abort') {
    await postBestEffort(`${baseUrl}/execution/cancel`, CANCEL_REQUEST_TIMEOUT_MS);
    const becameIdle = await waitForBackendIdle(
      baseUrl,
      options.cancelGraceWindowMs ?? DEFAULT_GRACE_WINDOW_MS,
      options.cancelPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    if (!becameIdle) {
      const restarted = await restartBackendOnce();
      if (restarted) {
        options.onBackendRestarted?.();
        return { restarted: true, cleared: true };
      }
    }
  }

  const cleared = await postBestEffort(
    `${baseUrl}/memory/clear-caches?only_if_idle=true`,
    CLEAR_CACHES_TIMEOUT_MS,
  );
  return { restarted: false, cleared };
}
