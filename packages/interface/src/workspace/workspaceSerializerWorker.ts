/// <reference lib="webworker" />

import type {
  WireCaptureState,
  WireDataUrl,
  WireManualImageEditState,
  WirePageFile,
  WorkspaceSerializeError,
  WorkspaceSerializeRequest,
  WorkspaceSerializeResponse,
  WorkspaceSerializeSuccess,
  WorkspaceSignatureRequest,
  WorkspaceSignatureSuccess,
  WorkspaceWorkerRequest,
} from './workspaceSerializerJob';
import type { AioManualImageEditState } from '../types/dashboard.types';
import { encodeBytesToBase64 } from '../utils/base64';
import type { DashboardWorkspaceCaptureState } from './dashboardWorkspace';
import { captureWorkspaceDocument } from './dashboardWorkspace.serialization';
import {
  buildWorkspaceAutosaveSignature,
  buildWorkspaceHistorySignature,
} from './dashboardWorkspace.signature';
import {
  createArchivePageFile,
  createDirectPageFile,
  type PageFile,
} from '../utils/page-source';

/**
 * Narrow message scope of the serializer worker (the async `FileSystem`-free
 * slice of DedicatedWorkerGlobalScope this entry uses). Declared module-locally
 * so the DOM-lib `self` typing does not leak `window.postMessage` into the
 * worker entry.
 */
interface WorkerMessageScope {
  postMessage(message: WorkspaceSerializeResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<WorkspaceWorkerRequest>) => void) | null;
}

declare const self: WorkerMessageScope;

let messageTarget: WorkerMessageScope = self;

export const attachWorkerScopeForTest = (scope: WorkerMessageScope | null): void => {
  messageTarget = scope ?? self;
  messageTarget.onmessage = handleWorkerMessage;
};

const rehydratePageFile = (file: WirePageFile): PageFile => {
  if (file.kind === 'direct') {
    return createDirectPageFile(file.resident);
  }
  const page = createArchivePageFile(file.chapter, file.entry, file.name, file.type);
  // The archive placeholder stamps Date.now(); lastModified is a signature
  // input, so the rehydrated page restores the original value.
  return { ...page, lastModified: file.lastModified };
};

const decodeWireDataUrl = (wire: WireDataUrl): string =>
  wire.kind === 'bytes'
    ? `data:${wire.mimeType};base64,${encodeBytesToBase64(wire.bytes)}`
    : wire.value;

const decodeWireDataUrlMap = (
  map: Record<string, WireDataUrl>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = decodeWireDataUrl(value);
  }
  return out;
};

const decodeWireManualEditsMap = (
  map: Record<string, WireManualImageEditState>,
): Record<string, AioManualImageEditState> => {
  const out: Record<string, AioManualImageEditState> = {};
  for (const [key, edit] of Object.entries(map)) {
    out[key] = {
      paintLayerDataUrl:
        edit.paintLayerDataUrl !== null
          ? decodeWireDataUrl(edit.paintLayerDataUrl)
          : null,
      baseImageDataUrl:
        edit.baseImageDataUrl !== null
          ? decodeWireDataUrl(edit.baseImageDataUrl)
          : null,
      wandMaskDataUrl:
        edit.wandMaskDataUrl !== null
          ? decodeWireDataUrl(edit.wandMaskDataUrl)
          : null,
      segmentBrushDataUrl:
        edit.segmentBrushDataUrl !== null
          ? decodeWireDataUrl(edit.segmentBrushDataUrl)
          : null,
    };
  }
  return out;
};

const rehydrateCaptureState = (wire: WireCaptureState): DashboardWorkspaceCaptureState => ({
  ...wire,
  images: wire.images.map((image) => ({
    ...image,
    file: rehydratePageFile(image.file),
  })),
  cleaner: {
    ...wire.cleaner,
    processedBaseByImage: decodeWireDataUrlMap(
      wire.cleaner.processedBaseByImage,
    ),
    manualImageEditsByImage: decodeWireManualEditsMap(
      wire.cleaner.manualImageEditsByImage,
    ),
  },
  translator: {
    ...wire.translator,
    translatorProcessedBaseByImage: decodeWireDataUrlMap(
      wire.translator.translatorProcessedBaseByImage,
    ),
  },
});

const handleSerializeRequest = async (request: WorkspaceSerializeRequest): Promise<void> => {
  try {
    const state = rehydrateCaptureState(request.state);
    const payload = await captureWorkspaceDocument(state);
    const autosaveSignature = buildWorkspaceAutosaveSignature(state);
    const historySignature = buildWorkspaceHistorySignature(state);
    const response: WorkspaceSerializeSuccess = {
      kind: 'serialize-success',
      id: request.id,
      payload,
      autosaveSignature,
      historySignature,
    };
    messageTarget.postMessage(
      response,
      payload.assets.map((asset) => asset.buffer),
    );
  } catch (error) {
    const response: WorkspaceSerializeError = {
      kind: 'serialize-error',
      id: request.id,
      message: error instanceof Error
        ? error.message
        : 'Workspace serialization failed in the worker.',
    };
    messageTarget.postMessage(response, []);
  }
};

const handleSignatureRequest = (request: WorkspaceSignatureRequest): void => {
  try {
    const state = rehydrateCaptureState(request.state);
    const autosaveSignature = buildWorkspaceAutosaveSignature(state);
    const historySignature = buildWorkspaceHistorySignature(state);
    const response: WorkspaceSignatureSuccess = {
      kind: 'signature-success',
      id: request.id,
      autosaveSignature,
      historySignature,
    };
    messageTarget.postMessage(response, []);
  } catch (error) {
    const response: WorkspaceSerializeError = {
      kind: 'serialize-error',
      id: request.id,
      message: error instanceof Error
        ? error.message
        : 'Workspace signature computation failed in the worker.',
    };
    messageTarget.postMessage(response, []);
  }
};

function handleWorkerMessage(event: MessageEvent<WorkspaceWorkerRequest>): void {
  const request = event.data;
  if (request.kind === 'signature') {
    handleSignatureRequest(request);
    return;
  }
  if (request.kind !== 'serialize') return;
  // The catch-block's error report must never reject itself: an unhandled
  // rejection here would surface as another worker failure upstream.
  handleSerializeRequest(request).catch((error: unknown) => {
    console.error(
      '[workspace-serializer] failed to report the serialization error',
      error,
    );
  });
}

messageTarget.onmessage = handleWorkerMessage;
