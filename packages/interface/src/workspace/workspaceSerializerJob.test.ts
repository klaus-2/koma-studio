import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zipSync } from 'fflate';
import { dataUrlToBlob } from '../utils/dashboard.utils';

import type { WorkspaceDocumentV1, WorkspacePackagePayload } from "../../../../packages/types/src/workspace";
import type { ImageFilters, LoadedImage } from '../types/dashboard.types';
import * as base64Codec from '../utils/base64';
import { createArchivePageFile, createDirectPageFile } from '../utils/page-source';
import { openArchiveChapter } from '../utils/archive-chapter-reader';
import { buildWorkspaceCaptureState } from '../pages/dashboard/hooks/workspace-persistence.registry';
import { useImageCollectionStore } from '../pages/dashboard/stores/image-collection-store';
import type { DashboardWorkspaceCaptureState } from './dashboardWorkspace';
import {
  captureWorkspaceDocument,
  restoreWorkspaceDocument,
} from './dashboardWorkspace.serialization';
import {
  buildWorkspaceAutosaveSignature,
  buildWorkspaceHistorySignature,
  fingerprintDataUrl,
} from './dashboardWorkspace.signature';
import {
  resetWorkspaceSerializerForTests,
  runWorkspaceSerialization,
  runWorkspaceSignatures,
  setWorkspaceSerializerWorkerFactory,
  toWireCaptureState,
  type WorkspaceSerializeRequest,
  type WorkspaceSerializeResponse,
  type WorkspaceWorkerRequest,
} from './workspaceSerializerJob';
import { attachWorkerScopeForTest } from './workspaceSerializerWorker';

const PNG_BYTES = [137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4];
const SMALL_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const makeLargeDataUrl = (seed: string): string => {
  const payload = seed.repeat(700);
  return `data:image/png;base64,${payload}`;
};

const makeFilters = (): ImageFilters => ({
  brightness: 0,
  contrast: 0,
  saturation: 0,
  sharpen: 0,
  levels: { black: 0, white: 255, gamma: 1 },
  grayscale: false,
  inverted: false,
});

const makeDirectImage = (id: string): LoadedImage => ({
  id,
  file: createDirectPageFile(
    new File([new Uint8Array(PNG_BYTES)], `${id}.png`, {
      type: 'image/png',
      lastModified: 1_700_000_000_000,
    }),
  ),
  url: `blob:${id}`,
  width: 8,
  height: 8,
  rotation: 0,
  filters: makeFilters(),
});

const makeArchiveImage = async (id: string): Promise<LoadedImage> => {
  const zipBytes = zipSync({ 'page-000.png': new Uint8Array(PNG_BYTES) }, { level: 0 });
  const archiveFile = new File([zipBytes], `${id}.zip`, { type: 'application/zip' });
  const { chapter } = await openArchiveChapter(archiveFile);
  const entry = chapter.entries[0];
  if (!entry) {
    throw new Error('fixture archive has no image entries');
  }
  return {
    id,
    file: createArchivePageFile(chapter, entry, 'page-000.png', 'image/png'),
    url: '',
    width: 8,
    height: 8,
    rotation: 0,
    filters: makeFilters(),
  };
};

const clearImageStore = (): void => {
  useImageCollectionStore.setState({ images: [], activeId: null });
};

const seedStateWithDirectPage = (): DashboardWorkspaceCaptureState => {
  const image = makeDirectImage('serialize-direct-1');
  useImageCollectionStore.getState().addImages([image]);
  useImageCollectionStore.getState().setActiveId(image.id);
  return buildWorkspaceCaptureState(null);
};

const seedStateWithDirectAndArchivePages = async (): Promise<DashboardWorkspaceCaptureState> => {
  const direct = makeDirectImage('serialize-direct-1');
  const archive = await makeArchiveImage('serialize-archive-1');
  useImageCollectionStore.getState().addImages([direct, archive]);
  useImageCollectionStore.getState().setActiveId(direct.id);
  return buildWorkspaceCaptureState(null);
};

class FakeSerializerWorker {
  static instances: FakeSerializerWorker[] = [];
  onmessage: ((event: MessageEvent<WorkspaceSerializeResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;
  readonly posted: WorkspaceWorkerRequest[] = [];
  readonly postedTransfers: (Transferable[] | undefined)[] = [];

  constructor() {
    FakeSerializerWorker.instances.push(this);
  }

  postMessage(message: WorkspaceWorkerRequest, transfer?: Transferable[]): void {
    this.posted.push(message);
    this.postedTransfers.push(transfer);
  }

  terminate(): void {
    this.terminated = true;
  }

  respondWith(response: WorkspaceSerializeResponse): void {
    this.onmessage?.(new MessageEvent('message', { data: response }));
  }

  crash(): void {
    this.onerror?.(new ErrorEvent('error', { message: 'poisoned' }));
  }
}

const trackFakeWorkers = (): FakeSerializerWorker[] => {
  const created: FakeSerializerWorker[] = [];
  setWorkspaceSerializerWorkerFactory(() => {
    const worker = new FakeSerializerWorker();
    created.push(worker);
    return worker;
  });
  return created;
};

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const toComparablePayload = (payload: WorkspacePackagePayload): {
  document: WorkspaceDocumentV1;
  manifestAssets: WorkspacePackagePayload['manifest']['assets'];
  assetBytes: { path: string; bytes: Uint8Array }[];
} => ({
  document: { ...payload.manifest.document, savedAt: '' },
  manifestAssets: [...payload.manifest.assets].sort((a, b) => a.path.localeCompare(b.path)),
  assetBytes: payload.assets
    .map((asset) => ({
      path: asset.path,
      bytes: new Uint8Array(asset.buffer),
    }))
    .sort((a, b) => a.path.localeCompare(b.path)),
});

interface CapturedResponse {
  readonly response: WorkspaceSerializeResponse;
  readonly transfer?: Transferable[];
}

const driveWorkerEntry = async (
  state: DashboardWorkspaceCaptureState,
): Promise<CapturedResponse[]> => {
  const captured: CapturedResponse[] = [];
  const scope = {
    onmessage: null as ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null,
    postMessage: (response: WorkspaceSerializeResponse, transfer?: Transferable[]): void => {
      captured.push({ response, transfer });
    },
  };
  attachWorkerScopeForTest(scope);
  if (!scope.onmessage) {
    throw new Error('worker did not register onmessage');
  }
  const request: WorkspaceSerializeRequest = {
    kind: 'serialize',
    id: 'entry-request-1',
    state: toWireCaptureState(state),
  };
  scope.onmessage(new MessageEvent('message', { data: request }));
  for (let waited = 0; captured.length === 0 && waited < 5000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return captured;
};


const blobBytes = (blob: Blob): Promise<number[]> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Array.from(new Uint8Array(reader.result as ArrayBuffer)));
    reader.onerror = () => reject(reader.error ?? new Error('blob read failed'));
    reader.readAsArrayBuffer(blob);
  });

const expectUrlBytes = async (url: string | null | undefined, expected: string): Promise<void> => {
  expect(url).toBeTruthy();
  expect(await blobBytes(await dataUrlToBlob(url ?? ''))).toEqual(
    await blobBytes(await dataUrlToBlob(expected)),
  );
};

describe('workspaceSerializerJob (bridge with fake worker)', () => {
  beforeEach(() => {
    FakeSerializerWorker.instances = [];
    resetWorkspaceSerializerForTests();
  });

  afterEach(() => {
    resetWorkspaceSerializerForTests();
    clearImageStore();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('posts the serialized state, resolves the payload and signatures on success', async () => {
    const state = seedStateWithDirectPage();
    const created = trackFakeWorkers();
    const reference = await captureWorkspaceDocument(state);
    const promise = runWorkspaceSerialization(state);
    await flushMicrotasks();

    expect(created).toHaveLength(1);
    const request = created[0]?.posted[0];
    expect(request?.kind).toBe('serialize');
    const wireFile = request?.state.images[0]?.file;
    expect(wireFile?.kind).toBe('direct');
    if (wireFile?.kind === 'direct') {
      expect(wireFile.resident).toBeInstanceOf(File);
    }
    if (!request) throw new Error('worker received no request');

    created[0]?.respondWith({
      kind: 'serialize-success',
      id: request.id,
      payload: reference,
      autosaveSignature: 'worker-autosave-signature',
      historySignature: 'worker-history-signature',
    });
    const result = await promise;
    expect(result.payload).toBe(reference);
    expect(result.autosaveSignature).toBe('worker-autosave-signature');
    expect(result.historySignature).toBe('worker-history-signature');
  });

  it('falls back to the main-thread sequence on timeout with identical signatures and payload', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('fixture-uuid-0000-0000-0000-000000000000');
    const state = seedStateWithDirectPage();
    const created = trackFakeWorkers();
    const reference = await captureWorkspaceDocument(state);
    const referenceAutosave = buildWorkspaceAutosaveSignature(state);
    const referenceHistory = buildWorkspaceHistorySignature(state);

    const promise = runWorkspaceSerialization(state);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await promise;

    expect(created).toHaveLength(1);
    expect(created[0]?.terminated).toBe(true);
    expect(result.autosaveSignature).toBe(referenceAutosave);
    expect(result.historySignature).toBe(referenceHistory);
    expect(toComparablePayload(result.payload)).toEqual(toComparablePayload(reference));
  });

  it('terminates on worker error, retries once on a rebuilt worker, then permanently degrades', async () => {
    const state = seedStateWithDirectPage();
    const referenceAutosave = buildWorkspaceAutosaveSignature(state);
    const referenceHistory = buildWorkspaceHistorySignature(state);
    const created = trackFakeWorkers();

    const promise = runWorkspaceSerialization(state);
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    created[0]?.crash();
    await flushMicrotasks();
    expect(created[0]?.terminated).toBe(true);
    expect(created).toHaveLength(2);
    expect(created[1]?.posted).toHaveLength(1);

    created[1]?.crash();
    const result = await promise;
    expect(result.autosaveSignature).toBe(referenceAutosave);
    expect(result.historySignature).toBe(referenceHistory);

    const degradedResult = await runWorkspaceSerialization(state);
    expect(created).toHaveLength(2);
    expect(degradedResult.autosaveSignature).toBe(referenceAutosave);
    expect(degradedResult.historySignature).toBe(referenceHistory);
  });

  it('ignores a response with a stale id and settles on the correlated response', async () => {
    const state = seedStateWithDirectPage();
    trackFakeWorkers();
    const promise = runWorkspaceSerialization(state);
    await flushMicrotasks();
    const worker = FakeSerializerWorker.instances[0];
    if (!worker) throw new Error('no fake worker was created');

    worker.respondWith({
      kind: 'serialize-error',
      id: 'workspace-serialize-999',
      message: 'stale response',
    });
    const request = worker.posted[0];
    if (!request) throw new Error('worker received no request');

    worker.respondWith({
      kind: 'serialize-success',
      id: request.id,
      payload: await captureWorkspaceDocument(state),
      autosaveSignature: 'correlated-autosave-signature',
      historySignature: 'correlated-history-signature',
    });
    const result = await promise;
    expect(result.autosaveSignature).toBe('correlated-autosave-signature');
    expect(result.historySignature).toBe('correlated-history-signature');
  });

  it('warns with the job id and falls back when the worker reports a serialization error', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const state = seedStateWithDirectPage();
    trackFakeWorkers();
    const promise = runWorkspaceSerialization(state);
    await flushMicrotasks();
    const worker = FakeSerializerWorker.instances[0];
    if (!worker) throw new Error('no fake worker was created');
    const request = worker.posted[0];
    if (!request) throw new Error('worker received no request');

    worker.respondWith({
      kind: 'serialize-error',
      id: request.id,
      message: 'worker serialization failed',
    });
    const result = await promise;

    expect(result.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
    expect(result.historySignature).toBe(buildWorkspaceHistorySignature(state));
    expect(warnSpy).toHaveBeenCalledWith(
      '[workspace-serializer] worker serialization failed; falling back.',
      { jobId: request.id, message: 'worker serialization failed' },
    );
  });

  it('resets the failure count after a successful round-trip, so spaced failures do not degrade', async () => {
    const state = seedStateWithDirectPage();
    const created = trackFakeWorkers();

    const first = runWorkspaceSerialization(state);
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    created[0]?.crash();
    await flushMicrotasks();
    expect(created).toHaveLength(2);
    const retryRequest = created[1]?.posted[0];
    if (!retryRequest) throw new Error('rebuilt worker received no request');
    created[1]?.respondWith({
      kind: 'serialize-success',
      id: retryRequest.id,
      payload: await captureWorkspaceDocument(state),
      autosaveSignature: 'post-crash-autosave-signature',
      historySignature: 'post-crash-history-signature',
    });
    const firstResult = await first;
    expect(firstResult.autosaveSignature).toBe('post-crash-autosave-signature');

    const second = runWorkspaceSerialization(state);
    await flushMicrotasks();
    expect(created[1]?.posted).toHaveLength(2);
    created[1]?.crash();
    await flushMicrotasks();
    expect(created).toHaveLength(3);
    const rebuiltRequest = created[2]?.posted[0];
    if (!rebuiltRequest) throw new Error('rebuilt worker received no request');
    created[2]?.respondWith({
      kind: 'serialize-success',
      id: rebuiltRequest.id,
      payload: await captureWorkspaceDocument(state),
      autosaveSignature: 'after-reset-autosave-signature',
      historySignature: 'after-reset-history-signature',
    });
    const secondResult = await second;
    expect(secondResult.autosaveSignature).toBe('after-reset-autosave-signature');
  });

  it('settles sibling jobs immediately when one job times out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const state = seedStateWithDirectPage();
    const created = trackFakeWorkers();

    const first = runWorkspaceSerialization(state);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(15_000);
    const second = runWorkspaceSerialization(state);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();

    const firstResult = await first;
    const secondResult = await second;
    expect(created).toHaveLength(1);
    expect(created[0]?.terminated).toBe(true);
    expect(firstResult.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
    expect(secondResult.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));

    const third = runWorkspaceSerialization(state);
    await flushMicrotasks();
    expect(created).toHaveLength(2);
    const nextRequest = created[1]?.posted[0];
    if (!nextRequest) throw new Error('rebuilt worker received no request');
    created[1]?.respondWith({
      kind: 'serialize-success',
      id: nextRequest.id,
      payload: await captureWorkspaceDocument(state),
      autosaveSignature: 'post-timeout-autosave-signature',
      historySignature: 'post-timeout-history-signature',
    });
    const thirdResult = await third;
    expect(thirdResult.autosaveSignature).toBe('post-timeout-autosave-signature');
  });

  it('runs in fallback mode when no Worker exists (jsdom) without warning spam', async () => {
    const warnSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');
    const state = seedStateWithDirectPage();

    const result = await runWorkspaceSerialization(state);

    expect(FakeSerializerWorker.instances).toHaveLength(0);
    expect(result.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
    expect(result.historySignature).toBe(buildWorkspaceHistorySignature(state));
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('transfers decoded data URL buffers to the worker for processedBaseByImage', async () => {
    const baseState = seedStateWithDirectPage();
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const state: DashboardWorkspaceCaptureState = {
      ...baseState,
      cleaner: {
        ...baseState.cleaner,
        processedBaseByImage: { 'serialize-direct-1': dataUrl },
      },
    };
    const created = trackFakeWorkers();
    const promise = runWorkspaceSerialization(state);
    await flushMicrotasks();

    const worker = created[0];
    if (!worker) throw new Error('no fake worker was created');
    const request = worker.posted[0];
    const transfers = worker.postedTransfers[0];
    expect(request?.kind).toBe('serialize');
    const wireEntry = request?.state.cleaner.processedBaseByImage['serialize-direct-1'];
    expect(wireEntry?.kind).toBe('bytes');
    expect(transfers).toBeDefined();
    expect(transfers?.length).toBeGreaterThanOrEqual(1);
    if (wireEntry?.kind === 'bytes') {
      expect(transfers).toContain(wireEntry.bytes.buffer);
    }

    worker.respondWith({
      kind: 'serialize-success',
      id: request?.id ?? '',
      payload: await captureWorkspaceDocument(state),
      autosaveSignature: 'sig-a',
      historySignature: 'sig-h',
    });
    const result = await promise;
    expect(result.autosaveSignature).toBe('sig-a');
  });

  it('computes signatures off-thread via runWorkspaceSignatures without payload', async () => {
    const state = seedStateWithDirectPage();
    const created = trackFakeWorkers();
    const promise = runWorkspaceSignatures(state);
    await flushMicrotasks();

    const worker = created[0];
    if (!worker) throw new Error('no fake worker was created');
    const request = worker.posted[0];
    expect(request?.kind).toBe('signature');
    if (!request) throw new Error('worker received no request');

    worker.respondWith({
      kind: 'signature-success',
      id: request.id,
      autosaveSignature: 'worker-sig-auto',
      historySignature: 'worker-sig-hist',
    });
    const result = await promise;
    expect(result.autosaveSignature).toBe('worker-sig-auto');
    expect(result.historySignature).toBe('worker-sig-hist');
  });
});

describe('workspaceSerializerWorker (real module, same-thread driver)', () => {
  beforeEach(() => {
    resetWorkspaceSerializerForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearImageStore();
  });

  it('computes capture plus both signatures and transfers exactly the asset buffers', async () => {
    const state = await seedStateWithDirectAndArchivePages();
    const captured = await driveWorkerEntry(state);

    expect(captured).toHaveLength(1);
    const first = captured[0];
    if (!first) throw new Error('worker produced no response');
    expect(first.response.kind).toBe('serialize-success');
    if (first.response.kind !== 'serialize-success') return;

    expect(first.response.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
    expect(first.response.historySignature).toBe(buildWorkspaceHistorySignature(state));
    expect(first.response.payload.assets).toHaveLength(state.images.length);
    for (const asset of first.response.payload.assets) {
      expect(asset.buffer.byteLength).toBeGreaterThan(0);
    }
    const responseBuffers = first.response.payload.assets.map((asset) => asset.buffer);
    expect(first.transfer).toHaveLength(responseBuffers.length);
    responseBuffers.forEach((buffer, index) => {
      expect(first.transfer?.[index]).toBe(buffer);
    });
  });

  it('reports through console.error instead of rejecting when the error response cannot be posted', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const state = seedStateWithDirectPage();
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null,
      postMessage: (): void => {
        throw new Error('postMessage bridge is closed');
      },
    };
    attachWorkerScopeForTest(scope);
    if (!scope.onmessage) {
      throw new Error('worker did not register onmessage');
    }
    scope.onmessage(
      new MessageEvent('message', {
        data: {
          kind: 'serialize',
          id: 'entry-request-unreportable',
          state: toWireCaptureState(state),
        } satisfies WorkspaceSerializeRequest,
      }),
    );

    for (let waited = 0; errorSpy.mock.calls.length === 0 && waited < 5000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe(
      '[workspace-serializer] failed to report the serialization error',
    );
    errorSpy.mockRestore();
  });

  const seedImageDataUrls = (
    state: DashboardWorkspaceCaptureState,
  ): DashboardWorkspaceCaptureState => {
    const edit = {
      paintLayerDataUrl: makeLargeDataUrl('A'),
      baseImageDataUrl: makeLargeDataUrl('B'),
      wandMaskDataUrl: SMALL_DATA_URL,
      segmentBrushDataUrl: makeLargeDataUrl('F'),
    };
    return {
      ...state,
      aio: {
        ...state.aio,
        manualImageEditsByImage: { 'serialize-direct-1': edit },
      },
      cleaner: {
        ...state.cleaner,
        processedBaseByImage: { 'serialize-direct-1': makeLargeDataUrl('C') },
        manualImageEditsByImage: {
          'serialize-direct-1': {
            ...edit,
            paintLayerDataUrl: makeLargeDataUrl('D'),
            segmentBrushDataUrl: makeLargeDataUrl('G'),
          },
        },
      },
      translator: {
        ...state.translator,
        translatorProcessedBaseByImage: {
          'serialize-direct-1': makeLargeDataUrl('E'),
        },
      },
    };
  };

  it('fingerprints every image map for signatures without decoding or transferring bytes', async () => {
    const state = seedImageDataUrls(seedStateWithDirectPage());
    const decodeSpy = vi.spyOn(base64Codec, 'decodeBase64ToBytes');
    const encodeSpy = vi.spyOn(base64Codec, 'encodeBytesToBase64');
    const created = trackFakeWorkers();

    const promise = runWorkspaceSignatures(state);
    await flushMicrotasks();

    const worker = created[0];
    if (!worker) throw new Error('no fake worker was created');
    const request = worker.posted[0];
    if (request?.kind !== 'signature') throw new Error('worker received no signature request');
    expect(worker.postedTransfers[0]).toEqual([]);
    expect(request.state.cleaner.processedBaseByImage['serialize-direct-1']?.kind).toBe('fingerprint');
    expect(request.state.cleaner.manualImageEditsByImage['serialize-direct-1']?.paintLayerDataUrl?.kind).toBe('fingerprint');
    expect(request.state.cleaner.manualImageEditsByImage['serialize-direct-1']?.segmentBrushDataUrl?.kind).toBe('fingerprint');
    expect(request.state.translator.translatorProcessedBaseByImage['serialize-direct-1']?.kind).toBe('fingerprint');
    expect(request.state.aio.manualImageEditsByImage['serialize-direct-1']?.paintLayerDataUrl?.kind).toBe('fingerprint');
    expect(request.state.aio.manualImageEditsByImage['serialize-direct-1']?.segmentBrushDataUrl?.kind).toBe('fingerprint');
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(encodeSpy).not.toHaveBeenCalled();

    const captured: CapturedResponse[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null,
      postMessage: (response: WorkspaceSerializeResponse, transfer?: Transferable[]): void => {
        captured.push({ response, transfer });
      },
    };
    attachWorkerScopeForTest(scope);
    scope.onmessage?.(new MessageEvent('message', { data: request }));

    expect(captured).toHaveLength(1);
    const response = captured[0]?.response;
    if (response?.kind !== 'signature-success') {
      throw new Error('worker did not return a signature');
    }
    expect(response.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
    expect(response.historySignature).toBe(buildWorkspaceHistorySignature(state));
    expect(encodeSpy).not.toHaveBeenCalled();

    worker.respondWith(response);
    await expect(promise).resolves.toEqual({
      autosaveSignature: response.autosaveSignature,
      historySignature: response.historySignature,
    });
  });

  it('writes transferred image bytes without re-encoding them and keeps identical signatures', async () => {
    const state = seedImageDataUrls(seedStateWithDirectPage());
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('fixture-uuid-0000-0000-0000-000000000000');
    const encodeSpy = vi.spyOn(base64Codec, 'encodeBytesToBase64');
    const reference = await captureWorkspaceDocument(state);
    encodeSpy.mockClear();

    const captured = await driveWorkerEntry(state);
    const first = captured[0];
    if (first?.response.kind !== 'serialize-success') {
      throw new Error('worker did not serialize');
    }
    expect(encodeSpy).not.toHaveBeenCalled();
    expect(first.response.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
    expect(first.response.historySignature).toBe(buildWorkspaceHistorySignature(state));
    expect(toComparablePayload(first.response.payload)).toEqual(toComparablePayload(reference));
    expect(
      first.response.payload.manifest.document.aio.manualImageEditsByImage['serialize-direct-1']?.segmentBrush?.assetId,
    ).toEqual(expect.any(String));
    expect(
      first.response.payload.manifest.document.cleaner.manualImageEditsByImage['serialize-direct-1']?.segmentBrush?.assetId,
    ).toEqual(expect.any(String));
  });

  it('round-trips non-null aio and cleaner segmentBrushDataUrl through the worker binary path', async () => {
    const state = seedImageDataUrls(seedStateWithDirectPage());
    const captured = await driveWorkerEntry(state);
    const first = captured[0];
    if (first?.response.kind !== 'serialize-success') {
      throw new Error('worker did not serialize');
    }
    const restored = await restoreWorkspaceDocument(first.response.payload);
    await expectUrlBytes(
      restored.aio.manualImageEditsByImage['serialize-direct-1']?.segmentBrushDataUrl,
      state.aio.manualImageEditsByImage['serialize-direct-1']?.segmentBrushDataUrl ?? '',
    );
    await expectUrlBytes(
      restored.cleaner.manualImageEditsByImage['serialize-direct-1']?.segmentBrushDataUrl,
      state.cleaner.manualImageEditsByImage['serialize-direct-1']?.segmentBrushDataUrl ?? '',
    );
  });

  it('handles signature requests in the worker and returns byte-identical signatures', async () => {
    const baseState = seedStateWithDirectPage();
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const state: DashboardWorkspaceCaptureState = {
      ...baseState,
      cleaner: {
        ...baseState.cleaner,
        processedBaseByImage: { 'serialize-direct-1': dataUrl },
      },
    };
    const captured: CapturedResponse[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null,
      postMessage: (response: WorkspaceSerializeResponse, transfer?: Transferable[]): void => {
        captured.push({ response, transfer });
      },
    };
    attachWorkerScopeForTest(scope);
    if (!scope.onmessage) throw new Error('worker did not register onmessage');

    scope.onmessage(
      new MessageEvent('message', {
        data: {
          kind: 'signature',
          id: 'sig-req-1',
          state: toWireCaptureState(state),
        },
      }),
    );

    for (let waited = 0; captured.length === 0 && waited < 5000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(captured).toHaveLength(1);
    const response = captured[0]?.response;
    if (response?.kind === 'serialize-error') {
      throw new Error(`worker returned serialize-error: ${response.message}`);
    }
    expect(response?.kind).toBe('signature-success');
    if (response?.kind === 'signature-success') {
      expect(response.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(state));
      expect(response.historySignature).toBe(buildWorkspaceHistorySignature(state));
    }
  });

  it('allocates fresh transfer buffers on crash retry and recovers via fallback with data URLs', async () => {
    const state = seedImageDataUrls(seedStateWithDirectPage());
    const referenceAutosave = buildWorkspaceAutosaveSignature(state);
    const referenceHistory = buildWorkspaceHistorySignature(state);
    const created = trackFakeWorkers();

    const promise = runWorkspaceSerialization(state);
    await flushMicrotasks();
    const firstTransfers = created[0]?.postedTransfers[0] ?? [];
    expect(firstTransfers.length).toBeGreaterThan(0);

    created[0]?.crash();
    await flushMicrotasks();
    const retryTransfers = created[1]?.postedTransfers[0] ?? [];
    expect(retryTransfers).toHaveLength(firstTransfers.length);
    for (let index = 0; index < firstTransfers.length; index += 1) {
      expect(retryTransfers[index]).not.toBe(firstTransfers[index]);
    }

    created[1]?.crash();
    const result = await promise;
    expect(result.autosaveSignature).toBe(referenceAutosave);
    expect(result.historySignature).toBe(referenceHistory);
    expect(result.payload.assets.length).toBeGreaterThan(1);
  });

  it('preserves byte-identical signatures and assets for non-data, parameterized, non-base64, and malformed data URLs', async () => {
    const baseState = seedStateWithDirectPage();
    const parameterizedBase64 =
      'data:image/png;charset=utf-8;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const nonBase64WithMarkerInPayload = 'data:text/plain,hello;base64,SGVsbG8=';
    const malformedBase64 = 'data:image/png;base64,!!!not-valid-base64!!!';

    const serializableState: DashboardWorkspaceCaptureState = {
      ...baseState,
      cleaner: {
        ...baseState.cleaner,
        processedBaseByImage: {
          'serialize-direct-1': parameterizedBase64,
          'empty-entry': '',
        },
        manualImageEditsByImage: {
          'serialize-direct-1': {
            paintLayerDataUrl: nonBase64WithMarkerInPayload,
            baseImageDataUrl: null,
            wandMaskDataUrl: null,
            segmentBrushDataUrl: null,
          },
        },
      },
      translator: {
        ...baseState.translator,
        translatorProcessedBaseByImage: {},
      },
    };

    vi.spyOn(crypto, 'randomUUID').mockReturnValue('fixture-uuid-0000-0000-0000-000000000000');
    const reference = await captureWorkspaceDocument(serializableState);
    const captured = await driveWorkerEntry(serializableState);
    const first = captured[0];
    if (first?.response.kind !== 'serialize-success') {
      throw new Error('worker did not serialize edge-case data URLs');
    }
    expect(first.response.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(serializableState));
    expect(first.response.historySignature).toBe(buildWorkspaceHistorySignature(serializableState));
    expect(toComparablePayload(first.response.payload)).toEqual(toComparablePayload(reference));

    const signatureOnlyState: DashboardWorkspaceCaptureState = {
      ...serializableState,
      translator: {
        ...serializableState.translator,
        translatorProcessedBaseByImage: {
          'blob-entry': 'blob:http://localhost/preview-1',
          'malformed-entry': malformedBase64,
        },
      },
    };
    const wireFromBytesMode = toWireCaptureState(signatureOnlyState);
    expect(wireFromBytesMode.translator.translatorProcessedBaseByImage['blob-entry']).toEqual({
      kind: 'raw',
      value: 'blob:http://localhost/preview-1',
    });
    expect(wireFromBytesMode.translator.translatorProcessedBaseByImage['malformed-entry']).toEqual({
      kind: 'raw',
      value: malformedBase64,
    });

    const created = trackFakeWorkers();
    const sigPromise = runWorkspaceSignatures(signatureOnlyState);
    await flushMicrotasks();
    const sigRequest = created[0]?.posted[0];
    if (sigRequest?.kind !== 'signature') {
      throw new Error('worker received no signature request');
    }

    const sigCaptured: CapturedResponse[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null,
      postMessage: (response: WorkspaceSerializeResponse, transfer?: Transferable[]): void => {
        sigCaptured.push({ response, transfer });
      },
    };
    attachWorkerScopeForTest(scope);
    scope.onmessage?.(new MessageEvent('message', { data: sigRequest }));
    const sigResponse = sigCaptured[0]?.response;
    if (sigResponse?.kind !== 'signature-success') {
      throw new Error('worker failed signature request for edge-case strings');
    }
    expect(sigResponse.autosaveSignature).toBe(buildWorkspaceAutosaveSignature(signatureOnlyState));
    expect(sigResponse.historySignature).toBe(buildWorkspaceHistorySignature(signatureOnlyState));
    created[0]?.respondWith(sigResponse);
    await expect(sigPromise).resolves.toEqual({
      autosaveSignature: sigResponse.autosaveSignature,
      historySignature: sigResponse.historySignature,
    });
  });

  it('keeps byte-identical signatures when the same DataUrlFingerprint reference is shared', () => {
    const baseState = seedStateWithDirectPage();
    const sharedDataUrl = makeLargeDataUrl('S');
    const sharedFingerprint = fingerprintDataUrl(sharedDataUrl);

    const stringState: DashboardWorkspaceCaptureState = {
      ...baseState,
      cleaner: {
        ...baseState.cleaner,
        processedBaseByImage: { a: sharedDataUrl, b: sharedDataUrl },
      },
    };
    const fingerprintedState = {
      ...baseState,
      cleaner: {
        ...baseState.cleaner,
        processedBaseByImage: { a: sharedFingerprint, b: sharedFingerprint },
      },
    };

    expect(buildWorkspaceAutosaveSignature(fingerprintedState)).toBe(
      buildWorkspaceAutosaveSignature(stringState),
    );
    expect(buildWorkspaceHistorySignature(fingerprintedState)).toBe(
      buildWorkspaceHistorySignature(stringState),
    );
  });

  it('produces distinct owned ArrayBuffers for partial views and shared backing buffers', async () => {
    const baseState = seedStateWithDirectPage();
    const backing = new Uint8Array([99, 1, 2, 3, 4, 88]).buffer;
    const sliceView = new Uint8Array(backing, 1, 4);
    const sharedFull = new Uint8Array([10, 20, 30, 40]);

    const payload = await captureWorkspaceDocument({
      ...baseState,
      cleaner: {
        ...baseState.cleaner,
        processedBaseByImage: {
          partial: { kind: 'bytes', mimeType: 'image/png', bytes: sliceView },
          sharedA: { kind: 'bytes', mimeType: 'image/png', bytes: sharedFull },
          sharedB: { kind: 'bytes', mimeType: 'image/png', bytes: sharedFull },
        },
      },
    });

    const uniqueBuffers = new Set(payload.assets.map((asset) => asset.buffer));
    expect(uniqueBuffers.size).toBe(payload.assets.length);
    const partialAsset = payload.assets.find((asset) => asset.fileName === 'partial-clean.png');
    expect(partialAsset).toBeDefined();
    if (partialAsset) {
      expect(Array.from(new Uint8Array(partialAsset.buffer))).toEqual([1, 2, 3, 4]);
    }
  });

  it('fails loudly with serialize-error if a serialize request contains a fingerprint-only data URL', async () => {
    const state = seedImageDataUrls(seedStateWithDirectPage());
    const created = trackFakeWorkers();
    const sigPromise = runWorkspaceSignatures(state);
    await flushMicrotasks();
    const sigRequest = created[0]?.posted[0];
    if (sigRequest?.kind !== 'signature') {
      throw new Error('worker received no signature request');
    }
    created[0]?.respondWith({
      kind: 'signature-success',
      id: sigRequest.id,
      autosaveSignature: 'a',
      historySignature: 'h',
    });
    await sigPromise;

    const captured: CapturedResponse[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null,
      postMessage: (response: WorkspaceSerializeResponse, transfer?: Transferable[]): void => {
        captured.push({ response, transfer });
      },
    };
    attachWorkerScopeForTest(scope);
    scope.onmessage?.(
      new MessageEvent('message', {
        data: {
          kind: 'serialize',
          id: 'bad-serialize-with-fingerprint',
          state: sigRequest.state,
        } satisfies WorkspaceSerializeRequest,
      }),
    );

    for (let waited = 0; captured.length === 0 && waited < 5000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(captured).toHaveLength(1);
    const response = captured[0]?.response;
    expect(response?.kind).toBe('serialize-error');
    if (response?.kind === 'serialize-error') {
      expect(response.message).toContain('fingerprint-only');
    }
  });
});
