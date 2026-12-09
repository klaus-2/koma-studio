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
import {
  captureWorkspaceDocument,
  type WorkspaceDataUrlBytes,
} from './dashboardWorkspace.serialization';
import {
  buildWorkspaceSignatures,
  type DataUrlFingerprint,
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

const wireDataUrlToAsset = (wire: WireDataUrl): WorkspaceDataUrlBytes | string | Blob => {
  if (wire.kind === 'blob') return wire.blob;
  if (wire.kind === 'bytes') {
    return { kind: 'bytes', mimeType: wire.mimeType, bytes: wire.bytes };
  }
  if (wire.kind === 'raw') return wire.value;
  throw new Error('A fingerprint-only data URL cannot be written as a workspace asset.');
};

const wireDataUrlToSignature = (wire: WireDataUrl): DataUrlFingerprint | string => {
  if (wire.kind === 'bytes' || wire.kind === 'fingerprint' || wire.kind === 'blob') return wire.fingerprint;
  return wire.value;
};

const toAssetDataUrlMap = (
  map: Record<string, WireDataUrl>,
): Record<string, WorkspaceDataUrlBytes | string | Blob> => {
  const out: Record<string, WorkspaceDataUrlBytes | string | Blob> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = wireDataUrlToAsset(value);
  }
  return out;
};

const toSignatureDataUrlMap = (
  map: Record<string, WireDataUrl>,
): Record<string, DataUrlFingerprint | string> => {
  const out: Record<string, DataUrlFingerprint | string> = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = wireDataUrlToSignature(value);
  }
  return out;
};

interface ResolvedManualImageEdit {
  readonly paintLayerDataUrl: WorkspaceDataUrlBytes | string | Blob | null;
  readonly baseImageDataUrl: WorkspaceDataUrlBytes | string | Blob | null;
  readonly wandMaskDataUrl: WorkspaceDataUrlBytes | string | Blob | null;
  readonly segmentBrushDataUrl: WorkspaceDataUrlBytes | string | Blob | null;
}

interface SignatureManualImageEdit {
  readonly paintLayerDataUrl: DataUrlFingerprint | string | null;
  readonly baseImageDataUrl: DataUrlFingerprint | string | null;
  readonly wandMaskDataUrl: DataUrlFingerprint | string | null;
  readonly segmentBrushDataUrl: DataUrlFingerprint | string | null;
}

const resolveManualEditField = <T>(
  wire: WireDataUrl | null,
  resolve: (value: WireDataUrl) => T,
): T | null => (wire === null ? null : resolve(wire));

const toAssetManualEditsMap = (
  map: Record<string, WireManualImageEditState>,
): Record<string, ResolvedManualImageEdit> => {
  const out: Record<string, ResolvedManualImageEdit> = {};
  for (const [key, edit] of Object.entries(map)) {
    out[key] = {
      paintLayerDataUrl: resolveManualEditField(edit.paintLayerDataUrl, wireDataUrlToAsset),
      baseImageDataUrl: resolveManualEditField(edit.baseImageDataUrl, wireDataUrlToAsset),
      wandMaskDataUrl: resolveManualEditField(edit.wandMaskDataUrl, wireDataUrlToAsset),
      segmentBrushDataUrl: resolveManualEditField(edit.segmentBrushDataUrl, wireDataUrlToAsset),
    };
  }
  return out;
};

const toSignatureManualEditsMap = (
  map: Record<string, WireManualImageEditState>,
): Record<string, SignatureManualImageEdit> => {
  const out: Record<string, SignatureManualImageEdit> = {};
  for (const [key, edit] of Object.entries(map)) {
    out[key] = {
      paintLayerDataUrl: resolveManualEditField(edit.paintLayerDataUrl, wireDataUrlToSignature),
      baseImageDataUrl: resolveManualEditField(edit.baseImageDataUrl, wireDataUrlToSignature),
      wandMaskDataUrl: resolveManualEditField(edit.wandMaskDataUrl, wireDataUrlToSignature),
      segmentBrushDataUrl: resolveManualEditField(edit.segmentBrushDataUrl, wireDataUrlToSignature),
    };
  }
  return out;
};

const rehydrateImages = (wire: WireCaptureState) =>
  wire.images.map((image) => ({
    ...image,
    file: rehydratePageFile(image.file),
  }));

const toAssetCaptureState = (wire: WireCaptureState) => ({
  ...wire,
  images: rehydrateImages(wire),
  aio: {
    ...wire.aio,
    manualImageEditsByImage: toAssetManualEditsMap(wire.aio.manualImageEditsByImage),
  },
  cleaner: {
    ...wire.cleaner,
    processedBaseByImage: toAssetDataUrlMap(wire.cleaner.processedBaseByImage),
    manualImageEditsByImage: toAssetManualEditsMap(wire.cleaner.manualImageEditsByImage),
  },
  translator: {
    ...wire.translator,
    translatorProcessedBaseByImage: toAssetDataUrlMap(
      wire.translator.translatorProcessedBaseByImage,
    ),
  },
});

const toSignatureCaptureState = (wire: WireCaptureState) => ({
  ...wire,
  images: rehydrateImages(wire),
  aio: {
    ...wire.aio,
    manualImageEditsByImage: toSignatureManualEditsMap(wire.aio.manualImageEditsByImage),
  },
  cleaner: {
    ...wire.cleaner,
    processedBaseByImage: toSignatureDataUrlMap(wire.cleaner.processedBaseByImage),
    manualImageEditsByImage: toSignatureManualEditsMap(
      wire.cleaner.manualImageEditsByImage,
    ),
  },
  translator: {
    ...wire.translator,
    translatorProcessedBaseByImage: toSignatureDataUrlMap(
      wire.translator.translatorProcessedBaseByImage,
    ),
  },
});

const handleSerializeRequest = async (request: WorkspaceSerializeRequest): Promise<void> => {
  try {
    const payload = await captureWorkspaceDocument(toAssetCaptureState(request.state));
    const { autosaveSignature, historySignature } =
      buildWorkspaceSignatures(toSignatureCaptureState(request.state));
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
    const { autosaveSignature, historySignature } =
      buildWorkspaceSignatures(toSignatureCaptureState(request.state));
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
