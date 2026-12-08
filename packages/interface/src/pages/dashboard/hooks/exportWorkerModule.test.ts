import { describe, expect, it } from 'vitest';

import type {
  ExportPackageRequest,
  ExportPackageSuccess,
  ExportWorkerResponse,
} from './exportPackageWorker';

interface CapturedWorkerMessage {
  readonly response: ExportWorkerResponse;
  readonly transfer: readonly Transferable[];
}

interface CapturingWorkerScope {
  onmessage: ((event: MessageEvent<ExportPackageRequest>) => void) | null;
  postMessage: (response: ExportWorkerResponse, transfer?: Transferable[]) => void;
}

const STORED_ZIP_METHOD = 0;
const DEFLATED_ZIP_METHOD = 8;

const readU16 = (bytes: Uint8Array, offset: number): number => {
  const lo = bytes[offset];
  const hi = bytes[offset + 1];
  if (lo === undefined || hi === undefined) {
    throw new Error('zip header truncated');
  }
  return lo | (hi << 8);
};

const readU32 = (bytes: Uint8Array, offset: number): number =>
  (readU16(bytes, offset) | (readU16(bytes, offset + 2) << 16)) >>> 0;

const zipMethods = (bytes: Uint8Array): ReadonlyMap<string, number> => {
  let end = -1;
  const earliest = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= earliest; offset -= 1) {
    if (
      bytes[offset] === 0x50
      && bytes[offset + 1] === 0x4b
      && bytes[offset + 2] === 0x05
      && bytes[offset + 3] === 0x06
    ) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new Error('zip end of central directory missing');
  const count = readU16(bytes, end + 10);
  let cursor = readU32(bytes, end + 16);
  const methods = new Map<string, number>();
  const decoder = new TextDecoder();
  for (let index = 0; index < count; index += 1) {
    if (readU32(bytes, cursor) !== 0x02014b50) {
      throw new Error('zip central directory header missing');
    }
    const method = readU16(bytes, cursor + 10);
    const nameLength = readU16(bytes, cursor + 28);
    const extraLength = readU16(bytes, cursor + 30);
    const commentLength = readU16(bytes, cursor + 32);
    const nameStart = cursor + 46;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLength));
    methods.set(name, method);
    cursor = nameStart + nameLength + extraLength + commentLength;
  }
  return methods;
};

const expectPackageSuccess = (
  captured: CapturedWorkerMessage,
): ExportPackageSuccess => {
  expect(captured.response.kind).toBe('package-success');
  if (captured.response.kind !== 'package-success') {
    throw new Error('expected package success');
  }
  expect(captured.transfer).toHaveLength(1);
  expect(captured.transfer[0]).toBe(captured.response.blobBytes);
  return captured.response;
};

describe('exportPackageWorker (real module, same-thread driver)', () => {
  const runRequest = async (
    request: ExportPackageRequest,
  ): Promise<CapturedWorkerMessage> => {
    const captured: CapturedWorkerMessage[] = [];
    const scope: CapturingWorkerScope = {
      onmessage: null,
      postMessage: (response, transfer) => {
        captured.push({ response, transfer: transfer ?? [] });
      },
    };
    const workerModule = await import('./exportPackageWorker');
    workerModule.attachWorkerScopeForTest(scope);
    if (!scope.onmessage) throw new Error('worker did not register onmessage');
    scope.onmessage(new MessageEvent('message', { data: request }));
    for (let waited = 0; captured.length === 0 && waited < 5000; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const first = captured[0];
    if (!first) throw new Error('worker did not respond');
    return first;
  };

  const storedPaths = [
    'images/001-page.png',
    'images/002-page.JPG',
    'images/003-page.jpeg',
    'images/004-page.webp',
    'images/005-page.avif',
    'images/006-page.gif',
    'images/007-page.jxl',
    'images/008-page.HEIC',
    'images/009-page.heif',
  ];

  const deflatedPaths = [
    'texts/raw/001-page.txt',
    'notes/readme.xml',
    '.png',
    'README',
    'cover.bmp',
    'scan.tif',
  ];

  const zipRequest = (): ExportPackageRequest => ({
    kind: 'package',
    jobId: 1,
    bundleFormat: 'zip',
    scope: 'aio',
    outFormat: 'image/png',
    zipEntries: [
      ...storedPaths.map((path) => ({
        path,
        bytes: new Uint8Array(path.length).fill(9),
      })),
      { path: 'texts/raw/001-page.txt', bytes: new TextEncoder().encode('hello') },
      { path: 'notes/readme.xml', bytes: new TextEncoder().encode('<a/>') },
      { path: '.png', bytes: new TextEncoder().encode('dotfile') },
      { path: 'README', bytes: new TextEncoder().encode('readme') },
      { path: 'cover.bmp', bytes: new TextEncoder().encode('bmp') },
      { path: 'scan.tif', bytes: new TextEncoder().encode('tif') },
    ],
    createdAt: '2026-11-12T00:00:00.000Z',
    flags: {
      includeRawText: true,
      includeTranslatedText: false,
      includeInpaintedImage: false,
      includesTypographerSession: false,
    },
  });

  it('stores precompressed images and deflates text, transferring the buffer', async () => {
    const { unzipSync } = await import('fflate');
    const captured = await runRequest(zipRequest());
    const response = expectPackageSuccess(captured);
    expect(response.mimeType).toBe('application/zip');
    const bytes = new Uint8Array(response.blobBytes);
    const files = unzipSync(bytes);
    expect(files['images/001-page.png']).toBeDefined();
    expect(files['texts/raw/001-page.txt']).toBeDefined();
    const manifestBytes = files['manifest.json'];
    if (!manifestBytes) throw new Error('manifest missing');
    const parsed: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('manifest shape');
    }
    if (
      !('scope' in parsed)
      || !('includeRawText' in parsed)
      || !('files' in parsed)
      || typeof parsed.scope !== 'string'
      || typeof parsed.includeRawText !== 'boolean'
      || !Array.isArray(parsed.files)
    ) {
      throw new Error('manifest shape');
    }
    const manifestFiles = parsed.files.filter((file): file is string => typeof file === 'string');
    expect(manifestFiles).toHaveLength(parsed.files.length);
    expect(parsed.scope).toBe('aio');
    expect(parsed.includeRawText).toBe(true);
    expect(manifestFiles).toContain('images/001-page.png');
    expect(manifestFiles).toContain('texts/raw/001-page.txt');
    expect(files['manifest.json']).toBeDefined();

    const methods = zipMethods(bytes);
    for (const path of storedPaths) {
      expect(methods.get(path)).toBe(STORED_ZIP_METHOD);
    }
    for (const path of deflatedPaths) {
      expect(methods.get(path)).toBe(DEFLATED_ZIP_METHOD);
    }
    expect(methods.get('manifest.json')).toBe(DEFLATED_ZIP_METHOD);
  });

  it('posts package-failure with an empty transfer list when PDF embedding fails', async () => {
    const request: ExportPackageRequest = {
      kind: 'package',
      jobId: 9,
      bundleFormat: 'pdf',
      scope: 'typesetter',
      outFormat: 'image/png',
      zipEntries: [],
      pdfPages: [
        { sourceImageId: 'bad-img', bytes: new Uint8Array([1, 2, 3]), isJpeg: false },
      ],
      createdAt: '2026-11-12T00:00:00.000Z',
      flags: {
        includeRawText: false,
        includeTranslatedText: false,
        includeInpaintedImage: false,
        includesTypographerSession: false,
      },
    };
    const captured = await runRequest(request);
    expect(captured.response.kind).toBe('package-failure');
    expect(captured.transfer).toEqual([]);
  });

  it('builds a real PDF from transferred page bytes', async () => {
    const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 96, 0, 2, 0, 0, 5, 0, 1, 233, 250, 220, 216, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
    const request: ExportPackageRequest = {
      kind: 'package',
      jobId: 7,
      bundleFormat: 'pdf',
      scope: 'typesetter',
      outFormat: 'image/png',
      zipEntries: [],
      pdfPages: [
        { sourceImageId: 'img-1', bytes: PNG_BYTES, isJpeg: false },
        { sourceImageId: 'img-2', bytes: PNG_BYTES, isJpeg: false },
      ],
      createdAt: '2026-11-12T00:00:00.000Z',
      flags: {
        includeRawText: false,
        includeTranslatedText: false,
        includeInpaintedImage: false,
        includesTypographerSession: false,
      },
    };
    const captured = await runRequest(request);
    const response = expectPackageSuccess(captured);
    expect(response.mimeType).toBe('application/pdf');
    const bytes = new Uint8Array(response.blobBytes);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    const { PDFDocument } = await import('pdf-lib');
    const reloaded = await PDFDocument.load(bytes);
    expect(reloaded.getPageCount()).toBe(2);
  });
});
