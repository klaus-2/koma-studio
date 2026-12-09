import { getManagedBlob, getManagedBlobFingerprint } from '../utils/managedBlobUrl';
import type { WorkspacePackagePayload } from "../../../../packages/types/src/workspace";
import type { AioManualImageEditState, LoadedImage } from "../types/dashboard.types";
import type { ArchiveChapter, ArchiveEntryMeta } from "../utils/archive-chapter-reader";
import { decodeBase64ToBytes } from "../utils/base64";
import type { PageFile } from "../utils/page-source";
import type { DashboardWorkspaceCaptureState } from "./dashboardWorkspace";
import { captureWorkspaceDocument } from "./dashboardWorkspace.serialization";
import {
  buildWorkspaceAutosaveSignature,
  buildWorkspaceHistorySignature,
  fingerprintDataUrl,
  type DataUrlFingerprint,
} from "./dashboardWorkspace.signature";

/**
 * Wire shape of a PageFile for the serializer worker. `PageFile` objects carry
 * function properties (`toBlob`/`dimensions`/`release`) which structured clone
 * rejects, so the page travels as a descriptor and the worker rehydrates it:
 * direct pages carry the resident `File` (cloned by reference), archive pages
 * carry the chapter graph (plain metadata + the archive `File`).
 */
export interface WireDirectPageFile {
  readonly kind: 'direct';
  readonly resident: File;
}

export interface WireArchivePageFile {
  readonly kind: 'archive';
  readonly name: string;
  readonly type: string;
  readonly lastModified: number;
  readonly chapter: ArchiveChapter;
  readonly entry: ArchiveEntryMeta;
}

export type WirePageFile = WireDirectPageFile | WireArchivePageFile;

export type WireLoadedImage = Omit<LoadedImage, 'file'> & {
  readonly file: WirePageFile;
};

export type WireDataUrl =
  | {
      readonly kind: 'blob';
      readonly blob: Blob;
      readonly fingerprint: DataUrlFingerprint;
    }
  | {
      readonly kind: 'bytes';
      readonly mimeType: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly fingerprint: DataUrlFingerprint;
    }
  | {
      readonly kind: 'fingerprint';
      readonly fingerprint: DataUrlFingerprint;
    }
  | {
      readonly kind: 'raw';
      readonly value: string;
    };

export interface WireManualImageEditState {
  readonly paintLayerDataUrl: WireDataUrl | null;
  readonly baseImageDataUrl: WireDataUrl | null;
  readonly wandMaskDataUrl: WireDataUrl | null;
  readonly segmentBrushDataUrl: WireDataUrl | null;
}

export type WireCaptureState = Omit<
  DashboardWorkspaceCaptureState,
  'images' | 'aio' | 'cleaner' | 'translator'
> & {
  readonly images: WireLoadedImage[];
  readonly aio: Omit<
    DashboardWorkspaceCaptureState['aio'],
    'manualImageEditsByImage'
  > & {
    readonly manualImageEditsByImage: Record<string, WireManualImageEditState>;
  };
  readonly cleaner: Omit<
    DashboardWorkspaceCaptureState['cleaner'],
    'processedBaseByImage' | 'manualImageEditsByImage'
  > & {
    readonly processedBaseByImage: Record<string, WireDataUrl>;
    readonly manualImageEditsByImage: Record<string, WireManualImageEditState>;
  };
  readonly translator: Omit<
    DashboardWorkspaceCaptureState['translator'],
    'translatorProcessedBaseByImage'
  > & {
    readonly translatorProcessedBaseByImage: Record<string, WireDataUrl>;
  };
};

const encodeWireDataUrl = (
  value: string,
  transfers: Transferable[],
  mode: 'bytes' | 'fingerprint',
): WireDataUrl => {
  const managedBlob = getManagedBlob(value);
  const managedFingerprint = getManagedBlobFingerprint(value);
  if (managedBlob && managedFingerprint) {
    const fingerprint = fingerprintDataUrl(managedFingerprint);
    if (mode === 'fingerprint') {
      return { kind: 'fingerprint', fingerprint };
    }
    return { kind: 'blob', blob: managedBlob, fingerprint };
  }
  if (!value.startsWith('data:')) {
    return { kind: 'raw', value };
  }
  const fingerprint = fingerprintDataUrl(value);
  if (mode === 'fingerprint') {
    return { kind: 'fingerprint', fingerprint };
  }
  const commaIndex = value.indexOf(',');
  if (commaIndex <= 4) {
    return { kind: 'raw', value };
  }
  const meta = value.slice(5, commaIndex);
  const metaParts = meta
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!metaParts.includes('base64')) {
    return { kind: 'raw', value };
  }
  const mimeType =
    metaParts.find((part) => part.includes('/')) || 'application/octet-stream';
  const payload = value.slice(commaIndex + 1);
  try {
    const bytes = decodeBase64ToBytes(payload);
    transfers.push(bytes.buffer);
    return { kind: 'bytes', mimeType, bytes, fingerprint };
  } catch {
    return { kind: 'raw', value };
  }
};

const encodeWireDataUrlMap = (
  map: Record<string, string>,
  transfers: Transferable[],
  mode: 'bytes' | 'fingerprint',
): Record<string, WireDataUrl> => {
  const out: Record<string, WireDataUrl> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = encodeWireDataUrl(value, transfers, mode);
  }
  return out;
};

const encodeWireManualEditsMap = (
  map: Record<string, AioManualImageEditState>,
  transfers: Transferable[],
  mode: 'bytes' | 'fingerprint',
): Record<string, WireManualImageEditState> => {
  const out: Record<string, WireManualImageEditState> = {};
  for (const [key, edit] of Object.entries(map)) {
    out[key] = {
      paintLayerDataUrl:
        edit.paintLayerDataUrl !== null
          ? encodeWireDataUrl(edit.paintLayerDataUrl, transfers, mode)
          : null,
      baseImageDataUrl:
        edit.baseImageDataUrl !== null
          ? encodeWireDataUrl(edit.baseImageDataUrl, transfers, mode)
          : null,
      wandMaskDataUrl:
        edit.wandMaskDataUrl !== null
          ? encodeWireDataUrl(edit.wandMaskDataUrl, transfers, mode)
          : null,
      segmentBrushDataUrl:
        edit.segmentBrushDataUrl !== null
          ? encodeWireDataUrl(edit.segmentBrushDataUrl, transfers, mode)
          : null,
    };
  }
  return out;
};

export const toWirePageFile = (file: PageFile): WirePageFile => {
  if (file.kind === 'direct') {
    return { kind: 'direct', resident: file.resident };
  }
  return {
    kind: 'archive',
    name: file.name,
    type: file.type,
    lastModified: file.lastModified,
    chapter: file.chapter,
    entry: file.entry,
  };
};

const toWireCaptureStateFor = (
  state: DashboardWorkspaceCaptureState,
  mode: 'bytes' | 'fingerprint',
): { readonly state: WireCaptureState; readonly transfers: Transferable[] } => {
  const transfers: Transferable[] = [];
  const wireState: WireCaptureState = {
    ...state,
    images: state.images.map((image) => ({
      ...image,
      file: toWirePageFile(image.file),
    })),
    aio: {
      ...state.aio,
      manualImageEditsByImage: encodeWireManualEditsMap(
        state.aio.manualImageEditsByImage,
        transfers,
        mode,
      ),
    },
    cleaner: {
      ...state.cleaner,
      processedBaseByImage: encodeWireDataUrlMap(
        state.cleaner.processedBaseByImage,
        transfers,
        mode,
      ),
      manualImageEditsByImage: encodeWireManualEditsMap(
        state.cleaner.manualImageEditsByImage,
        transfers,
        mode,
      ),
    },
    translator: {
      ...state.translator,
      translatorProcessedBaseByImage: encodeWireDataUrlMap(
        state.translator.translatorProcessedBaseByImage,
        transfers,
        mode,
      ),
    },
  };
  return { state: wireState, transfers };
};

export const toWireCaptureStateWithTransfers = (
  state: DashboardWorkspaceCaptureState,
): { readonly state: WireCaptureState; readonly transfers: Transferable[] } =>
  toWireCaptureStateFor(state, 'bytes');

export const toWireCaptureState = (
  state: DashboardWorkspaceCaptureState,
): WireCaptureState => toWireCaptureStateWithTransfers(state).state;

export interface WorkspaceSerializeRequest {
  readonly kind: 'serialize';
  readonly id: string;
  readonly state: WireCaptureState;
}

export interface WorkspaceSignatureRequest {
  readonly kind: 'signature';
  readonly id: string;
  readonly state: WireCaptureState;
}

export type WorkspaceWorkerRequest =
  | WorkspaceSerializeRequest
  | WorkspaceSignatureRequest;

export interface WorkspaceSerializeSuccess {
  readonly kind: 'serialize-success';
  readonly id: string;
  readonly payload: WorkspacePackagePayload;
  readonly autosaveSignature: string;
  readonly historySignature: string;
}

export interface WorkspaceSignatureSuccess {
  readonly kind: 'signature-success';
  readonly id: string;
  readonly autosaveSignature: string;
  readonly historySignature: string;
}

export interface WorkspaceSerializeError {
  readonly kind: 'serialize-error';
  readonly id: string;
  readonly message: string;
}

export type WorkspaceSerializeResponse =
  | WorkspaceSerializeSuccess
  | WorkspaceSignatureSuccess
  | WorkspaceSerializeError;

/**
 * Narrow transport surface used by the bridge; the real module `Worker`
 * satisfies it structurally, which keeps the injectable test factory free of
 * type assertions.
 */
export interface WorkerTransport {
  postMessage(message: WorkspaceWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<WorkspaceSerializeResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export type CreateWorkerTransport = () => WorkerTransport | null;

export interface WorkerSerializeResult {
  readonly payload: WorkspacePackagePayload;
  readonly autosaveSignature: string;
  readonly historySignature: string;
}

export interface WorkerSignatureResult {
  readonly autosaveSignature: string;
  readonly historySignature: string;
}

const SERIALIZE_TIMEOUT_MS = 30_000;
const MAX_WORKER_FAILURES = 2;

const defaultCreateWorkerTransport = (): WorkerTransport | null => {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('./workspaceSerializerWorker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
};

interface PendingSerializeJob {
  readonly kind: 'serialize';
  readonly id: string;
  readonly state: DashboardWorkspaceCaptureState;
  readonly resolve: (result: WorkerSerializeResult) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingSignatureJob {
  readonly kind: 'signature';
  readonly id: string;
  readonly state: DashboardWorkspaceCaptureState;
  readonly resolve: (result: WorkerSignatureResult) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

type PendingWorkerJob = PendingSerializeJob | PendingSignatureJob;

const pendingSerializeJobs = new Map<string, PendingWorkerJob>();
let createWorkerTransport: CreateWorkerTransport = defaultCreateWorkerTransport;
let sharedSerializerWorker: WorkerTransport | null = null;
let workerFailureCount = 0;
let workerPermanentlyDegraded = false;
let nextSerializeJobId = 1;

const clearSerializeTimer = (job: PendingWorkerJob): void => {
  if (job.timer !== null) {
    clearTimeout(job.timer);
    job.timer = null;
  }
};

const dropSharedTransport = (): void => {
  const transport = sharedSerializerWorker;
  if (!transport) return;
  sharedSerializerWorker = null;
  transport.terminate();
};

const countWorkerFailure = (): void => {
  workerFailureCount += 1;
  console.warn(
    `[workspace-serializer] worker failure ${workerFailureCount}/${MAX_WORKER_FAILURES}`,
  );
  if (workerFailureCount < MAX_WORKER_FAILURES) return;
  workerPermanentlyDegraded = true;
  dropSharedTransport();
  console.warn(
    '[workspace-serializer] worker degraded permanently; serializing on the main thread',
  );
};

/**
 * The degraded path is the exact pre-worker sequence, so fallback output is
 * byte-identical to today's main-thread autosave.
 */
const runFallbackSerialization = async (
  state: DashboardWorkspaceCaptureState,
): Promise<WorkerSerializeResult> => ({
  payload: await captureWorkspaceDocument(state),
  autosaveSignature: buildWorkspaceAutosaveSignature(state),
  historySignature: buildWorkspaceHistorySignature(state),
});

const runFallbackSignatures = (
  state: DashboardWorkspaceCaptureState,
): WorkerSignatureResult => ({
  autosaveSignature: buildWorkspaceAutosaveSignature(state),
  historySignature: buildWorkspaceHistorySignature(state),
});

const settleJobFromFallback = async (job: PendingWorkerJob): Promise<void> => {
  try {
    if (job.kind === 'signature') {
      job.resolve(runFallbackSignatures(job.state));
      return;
    }
    job.resolve(await runFallbackSerialization(job.state));
  } catch (error) {
    job.reject(error instanceof Error ? error : new Error(String(error)));
  }
};

const settleAllPendingFromFallback = (): void => {
  for (const job of pendingSerializeJobs.values()) {
    pendingSerializeJobs.delete(job.id);
    clearSerializeTimer(job);
    void settleJobFromFallback(job);
  }
};

const ensureSerializerWorker = (): WorkerTransport | null => {
  if (workerPermanentlyDegraded) return null;
  if (sharedSerializerWorker) return sharedSerializerWorker;
  const transport = createWorkerTransport();
  if (!transport) {
    workerPermanentlyDegraded = true;
    return null;
  }
  transport.onmessage = (event) => handleSerializerMessage(event.data);
  transport.onerror = () => handleSerializerWorkerError(transport);
  sharedSerializerWorker = transport;
  return transport;
};

const handleSerializerMessage = (response: WorkspaceSerializeResponse): void => {
  const job = pendingSerializeJobs.get(response.id);
  if (!job) return;
  pendingSerializeJobs.delete(job.id);
  clearSerializeTimer(job);
  if (response.kind === 'serialize-success' && job.kind === 'serialize') {
    workerFailureCount = 0;
    job.resolve({
      payload: response.payload,
      autosaveSignature: response.autosaveSignature,
      historySignature: response.historySignature,
    });
    return;
  }
  if (response.kind === 'signature-success' && job.kind === 'signature') {
    workerFailureCount = 0;
    job.resolve({
      autosaveSignature: response.autosaveSignature,
      historySignature: response.historySignature,
    });
    return;
  }
  console.warn(
    '[workspace-serializer] worker serialization failed; falling back.',
    {
      jobId: response.id,
      message: response.kind === 'serialize-error' ? response.message : 'mismatched response kind',
    },
  );
  void settleJobFromFallback(job);
};

/**
 * A timed-out transport is unusable for every job on it, so all pending jobs
 * settle from the fallback together instead of waiting out their own timers.
 */
const handleSerializerTimeout = (job: PendingWorkerJob): void => {
  job.timer = null;
  dropSharedTransport();
  countWorkerFailure();
  settleAllPendingFromFallback();
};

const handleSerializerSendFailure = (job: PendingWorkerJob): void => {
  pendingSerializeJobs.delete(job.id);
  clearSerializeTimer(job);
  countWorkerFailure();
  void settleJobFromFallback(job);
};

const handleSerializerWorkerError = (transport: WorkerTransport): void => {
  if (sharedSerializerWorker === transport) {
    sharedSerializerWorker = null;
  }
  transport.terminate();
  countWorkerFailure();
  if (workerPermanentlyDegraded) {
    settleAllPendingFromFallback();
    return;
  }
  const rebuilt = ensureSerializerWorker();
  if (!rebuilt) {
    settleAllPendingFromFallback();
    return;
  }
  for (const job of pendingSerializeJobs.values()) {
    postSerializeJob(rebuilt, job);
  }
};

const postSerializeJob = (transport: WorkerTransport, job: PendingWorkerJob): void => {
  clearSerializeTimer(job);
  job.timer = setTimeout(() => handleSerializerTimeout(job), SERIALIZE_TIMEOUT_MS);
  try {
    const { state: wireState, transfers } = toWireCaptureStateFor(
      job.state,
      job.kind === 'signature' ? 'fingerprint' : 'bytes',
    );
    transport.postMessage(
      {
        kind: job.kind,
        id: job.id,
        state: wireState,
      },
      transfers,
    );
  } catch {
    handleSerializerSendFailure(job);
  }
};

export const runWorkspaceSerialization = (
  state: DashboardWorkspaceCaptureState,
): Promise<WorkerSerializeResult> => {
  const transport = ensureSerializerWorker();
  if (!transport) {
    return runFallbackSerialization(state);
  }
  return new Promise<WorkerSerializeResult>((resolve, reject) => {
    const job: PendingSerializeJob = {
      kind: 'serialize',
      id: `workspace-serialize-${nextSerializeJobId}`,
      state,
      resolve,
      reject,
      timer: null,
    };
    nextSerializeJobId += 1;
    pendingSerializeJobs.set(job.id, job);
    postSerializeJob(transport, job);
  });
};

export const runWorkspaceSignatures = (
  state: DashboardWorkspaceCaptureState,
): Promise<WorkerSignatureResult> => {
  const transport = ensureSerializerWorker();
  if (!transport) {
    return Promise.resolve(runFallbackSignatures(state));
  }
  return new Promise<WorkerSignatureResult>((resolve, reject) => {
    const job: PendingSignatureJob = {
      kind: 'signature',
      id: `workspace-signature-${nextSerializeJobId}`,
      state,
      resolve,
      reject,
      timer: null,
    };
    nextSerializeJobId += 1;
    pendingSerializeJobs.set(job.id, job);
    postSerializeJob(transport, job);
  });
};

export const setWorkspaceSerializerWorkerFactory = (
  factory: CreateWorkerTransport | null,
): void => {
  createWorkerTransport = factory ?? defaultCreateWorkerTransport;
};

export const resetWorkspaceSerializerForTests = (): void => {
  dropSharedTransport();
  for (const job of pendingSerializeJobs.values()) {
    clearSerializeTimer(job);
    job.reject(new Error('workspace serializer was reset while the job was pending'));
  }
  pendingSerializeJobs.clear();
  workerFailureCount = 0;
  workerPermanentlyDegraded = false;
  nextSerializeJobId = 1;
  createWorkerTransport = defaultCreateWorkerTransport;
};
