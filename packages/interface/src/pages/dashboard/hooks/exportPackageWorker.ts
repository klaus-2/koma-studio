/// <reference lib="webworker" />

import { strToU8, zipSync } from 'fflate';
import type { Zippable } from 'fflate';

export interface WorkerZipEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface WorkerPdfPage {
  readonly sourceImageId: string;
  readonly bytes: Uint8Array;
  readonly isJpeg: boolean;
}

export interface ExportPackageRequest {
  readonly kind: 'package';
  readonly jobId: number;
  readonly bundleFormat: 'zip' | 'cbz' | 'cb7' | 'pdf';
  readonly scope: string;
  readonly outFormat: string;
  readonly zipEntries: readonly WorkerZipEntry[];
  readonly pdfPages?: readonly WorkerPdfPage[];
  readonly createdAt: string;
  readonly flags: {
    readonly includeRawText: boolean;
    readonly includeTranslatedText: boolean;
    readonly includeInpaintedImage: boolean;
    readonly includesTypographerSession: boolean;
  };
}

export interface ExportPackageSuccess {
  readonly kind: 'package-success';
  readonly jobId: number;
  readonly blobBytes: ArrayBuffer;
  readonly mimeType: string;
}

export interface ExportPackageFailure {
  readonly kind: 'package-failure';
  readonly jobId: number;
  readonly message: string;
}

export type ExportWorkerRequest = ExportPackageRequest;
export type ExportWorkerResponse = ExportPackageSuccess | ExportPackageFailure;

interface BuiltPackageBytes {
  readonly blobBytes: ArrayBuffer;
  readonly mimeType: string;
}

const STORED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'avif',
  'gif',
  'jxl',
  'heic',
  'heif',
]);

const entryExtension = (path: string): string => {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return '';
  }
  return base.slice(dot + 1).toLowerCase();
};

const zipLevelForPath = (path: string): 0 | 6 => (
  STORED_IMAGE_EXTENSIONS.has(entryExtension(path)) ? 0 : 6
);

const toStandaloneArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const { buffer, byteOffset, byteLength } = bytes;
  if (
    byteOffset === 0
    && byteLength === buffer.byteLength
    && buffer instanceof ArrayBuffer
  ) {
    return buffer;
  }
  const copy = new ArrayBuffer(byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
};

const buildZipBytes = (request: ExportPackageRequest): BuiltPackageBytes => {
  const zipFiles: Zippable = {};
  for (const entry of request.zipEntries) {
    zipFiles[entry.path] = [entry.bytes, { level: zipLevelForPath(entry.path) }];
  }
  const manifest = strToU8(JSON.stringify({
    scope: request.scope,
    bundleFormat: request.bundleFormat,
    imageFormat: request.outFormat,
    createdAt: request.createdAt,
    includeRawText: request.flags.includeRawText,
    includeTranslatedText: request.flags.includeTranslatedText,
    includeInpaintedImage: request.flags.includeInpaintedImage,
    includesTypographerSession: request.flags.includesTypographerSession,
    files: Object.keys(zipFiles).sort(),
  }, null, 2));
  zipFiles['manifest.json'] = [manifest, { level: 6 }];

  return {
    blobBytes: toStandaloneArrayBuffer(zipSync(zipFiles)),
    mimeType: 'application/zip',
  };
};

const buildPdfBytes = async (request: ExportPackageRequest): Promise<BuiltPackageBytes> => {
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  for (const page of request.pdfPages ?? []) {
    const embedded = page.isJpeg
      ? await pdf.embedJpg(page.bytes)
      : await pdf.embedPng(page.bytes);
    const pdfPage = pdf.addPage([embedded.width, embedded.height]);
    pdfPage.drawImage(embedded, {
      x: 0,
      y: 0,
      width: embedded.width,
      height: embedded.height,
    });
  }
  const pdfBytes = await pdf.save();
  return {
    blobBytes: toStandaloneArrayBuffer(pdfBytes),
    mimeType: 'application/pdf',
  };
};

/**
 * Narrow message scope so the DOM `self` type does not pull in
 * `window.postMessage`. Same pattern as workspaceSerializerWorker.ts.
 */
interface ExportWorkerMessageScope {
  postMessage(response: ExportWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ExportWorkerRequest>) => void) | null;
}

declare const self: ExportWorkerMessageScope;

let messageTarget: ExportWorkerMessageScope = self;

export const attachWorkerScopeForTest = (scope: ExportWorkerMessageScope | null): void => {
  messageTarget = scope ?? self;
  messageTarget.onmessage = handleWorkerMessage;
};

function handleWorkerMessage(event: MessageEvent<ExportWorkerRequest>): void {
  const request = event.data;
  if (request.kind !== 'package') return;
  void (async () => {
    try {
      const result = request.bundleFormat === 'pdf'
        ? await buildPdfBytes(request)
        : buildZipBytes(request);
      const response: ExportPackageSuccess = {
        kind: 'package-success',
        jobId: request.jobId,
        blobBytes: result.blobBytes,
        mimeType: result.mimeType,
      };
      messageTarget.postMessage(response, [result.blobBytes]);
    } catch (error) {
      const response: ExportPackageFailure = {
        kind: 'package-failure',
        jobId: request.jobId,
        message: error instanceof Error ? error.message : String(error),
      };
      messageTarget.postMessage(response, []);
    }
  })();
}

messageTarget.onmessage = handleWorkerMessage;
