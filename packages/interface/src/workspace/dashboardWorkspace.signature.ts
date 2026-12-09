import type { DashboardWorkspaceCaptureState } from "./dashboardWorkspace.types";
import { isPageFile } from "../utils/page-source";
import { getManagedBlobFingerprint } from '../utils/managedBlobUrl';

const FNV_PRIME_32 = 0x01000193;
const FULL_HASH_THRESHOLD = 8192;
const SAMPLE_WINDOW_CHARS = 256;
const SAMPLE_WINDOW_COUNT = 32;

export interface DataUrlFingerprint {
  readonly __type: "DataUrl";
  readonly length: number;
  readonly digest: string;
}

export const fingerprintDataUrl = (value: string): DataUrlFingerprint => {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feedSlice = (start: number, end: number): void => {
    for (let i = start; i < end; i += 1) {
      const code = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, FNV_PRIME_32);
      h2 = Math.imul(h2 ^ ((code << 7) | (code >>> 1)) ^ i, FNV_PRIME_32);
    }
  };

  if (value.length <= FULL_HASH_THRESHOLD) {
    feedSlice(0, value.length);
  } else {
    feedSlice(0, SAMPLE_WINDOW_CHARS);
    const interiorStart = SAMPLE_WINDOW_CHARS;
    const interiorEnd = value.length - SAMPLE_WINDOW_CHARS;
    const stride = Math.max(
      1,
      Math.floor((interiorEnd - interiorStart) / SAMPLE_WINDOW_COUNT),
    );
    for (let w = 0; w < SAMPLE_WINDOW_COUNT; w += 1) {
      const start = interiorStart + w * stride;
      const end = Math.min(interiorEnd, start + SAMPLE_WINDOW_CHARS);
      feedSlice(start, end);
    }
    feedSlice(interiorEnd, value.length);
  }

  const digest = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return {
    __type: "DataUrl",
    length: value.length,
    digest,
  };
};

const readField = (value: object, key: string): unknown =>
  Object.getOwnPropertyDescriptor(value, key)?.value;

const isDataUrlFingerprint = (value: object): value is DataUrlFingerprint =>
  Object.keys(value).length === 3
  && readField(value, "__type") === "DataUrl"
  && typeof readField(value, "length") === "number"
  && typeof readField(value, "digest") === "string";

const signatureReplacer = (_key: string, value: unknown): unknown => {
  if (typeof value === "object" && value !== null && isDataUrlFingerprint(value)) {
    return {
      __type: "DataUrl",
      length: value.length,
      digest: value.digest,
    };
  }
  if (typeof value === "string") {
    const managedFingerprint = getManagedBlobFingerprint(value);
    if (managedFingerprint) return fingerprintDataUrl(managedFingerprint);
    if (value.startsWith("data:")) return fingerprintDataUrl(value);
  }
  if (typeof value === "function") {
    return undefined;
  }
  if (typeof window !== "undefined" && value === window) {
    return undefined;
  }
  if (value instanceof File) {
    return {
      __type: "File",
      name: value.name,
      size: value.size,
      type: value.type,
      lastModified: value.lastModified,
    };
  }
  if (isPageFile(value)) {
    // A lazy page must be summarized, not walked: a plain recursion would
    // serialize the chapter object graph (archive, entries, caches) and make
    // the signature O(pages × bytes). The metadata tuple is what makes the
    // signature change when the page changes.
    return {
      __type: "PageFile",
      name: value.name,
      size: value.size,
      type: value.type,
      lastModified: value.lastModified,
    };
  }
  if (value instanceof Blob) {
    return {
      __type: "Blob",
      size: value.size,
      type: value.type,
    };
  }
  return value;
};

const normalizeSignatureValue = (
  value: unknown,
  seen: WeakSet<object>,
  depth = 0,
): unknown => {
  const replaced = signatureReplacer("", value);
  if (
    replaced == null ||
    typeof replaced === "string" ||
    typeof replaced === "number" ||
    typeof replaced === "boolean"
  ) {
    return replaced;
  }
  if (typeof replaced === "bigint") {
    return replaced.toString();
  }
  if (depth >= 12) {
    return { __type: "MaxDepth" };
  }
  if (replaced instanceof Date) {
    return {
      __type: "Date",
      value: replaced.toISOString(),
    };
  }
  if (replaced instanceof Map) {
    return {
      __type: "Map",
      entries: Array.from(replaced.entries()).map(([key, entry]) => ([
        normalizeSignatureValue(key, seen, depth + 1),
        normalizeSignatureValue(entry, seen, depth + 1),
      ])),
    };
  }
  if (replaced instanceof Set) {
    return {
      __type: "Set",
      values: Array.from(replaced.values()).map((entry) =>
        normalizeSignatureValue(entry, seen, depth + 1),
      ),
    };
  }
  if (typeof replaced !== "object") {
    return replaced;
  }
  if (seen.has(replaced)) {
    return { __type: "Circular" };
  }

  seen.add(replaced);

  if (Array.isArray(replaced)) {
    return replaced.map((entry) =>
      normalizeSignatureValue(entry, seen, depth + 1),
    );
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(replaced)) {
    const entry = (replaced as Record<string, unknown>)[key];
    const normalized = normalizeSignatureValue(entry, seen, depth + 1);
    if (normalized !== undefined) {
      out[key] = normalized;
    }
  }
  return out;
};

const buildSignatureString = (value: unknown): string =>
  JSON.stringify(normalizeSignatureValue(value, new WeakSet<object>()));

type SignatureImageField = string | DataUrlFingerprint | null;

interface SignatureManualImageEdit {
  readonly paintLayerDataUrl: SignatureImageField;
  readonly baseImageDataUrl: SignatureImageField;
  readonly wandMaskDataUrl: SignatureImageField;
  readonly segmentBrushDataUrl: SignatureImageField;
}

type WorkspaceSignatureInput = Omit<
  DashboardWorkspaceCaptureState,
  "aio" | "cleaner" | "translator"
> & {
  readonly aio: Omit<DashboardWorkspaceCaptureState["aio"], "manualImageEditsByImage"> & {
    readonly manualImageEditsByImage: Record<string, SignatureManualImageEdit>;
  };
  readonly cleaner: Omit<
    DashboardWorkspaceCaptureState["cleaner"],
    "processedBaseByImage" | "manualImageEditsByImage"
  > & {
    readonly processedBaseByImage: Record<string, SignatureImageField>;
    readonly manualImageEditsByImage: Record<string, SignatureManualImageEdit>;
  };
  readonly translator: Omit<
    DashboardWorkspaceCaptureState["translator"],
    "translatorProcessedBaseByImage"
  > & {
    readonly translatorProcessedBaseByImage: Record<string, SignatureImageField>;
  };
};

const buildTypesetterSignatureSummary = (
  value: DashboardWorkspaceCaptureState["typesetter"],
) => ({
  selectionTool: value.selectionTool,
  queueSelectedId: value.queueSelectedId,
  snapshotName: value.snapshotName,
  selectedSnapshotId: value.selectedSnapshotId,
  sessionsByImage: Object.fromEntries(
    Object.entries(value.sessionsByImage).map(([imageId, session]) => [
      imageId,
      {
        imageFingerprint: session.imageFingerprint,
        sourceType: session.sourceType,
        activePresetId: session.activePresetId,
        selectedRegionId: session.selectedRegionId,
        updatedAt: session.updatedAt,
      },
    ]),
  ),
});

const buildWorkspaceSignatureBase = (state: WorkspaceSignatureInput) => ({
  images: state.images.map((item) => ({
    id: item.id,
    file: item.file,
    width: item.width,
    height: item.height,
    rotation: item.rotation,
    filters: item.filters,
  })),
  downloadItems: state.downloadItems.map((item) => ({
    name: item.name,
    blob: item.blob,
    scope: item.scope,
    sourceImageId: item.sourceImageId,
  })),
  aio: {
    ...state.aio,
    selectedRegionByImage: undefined,
    pipelineSnapshots: state.aio.pipelineSnapshots.map((snapshot) => ({
      ...snapshot,
      selectedRegionByImage: undefined,
    })),
  },
  cleaner: state.cleaner,
  translator: state.translator,
  typesetter: buildTypesetterSignatureSummary(state.typesetter),
  enhance: state.enhance,
  utility: {
    ...state.utility,
    watermark: {
      ...state.utility.watermark,
      results: state.utility.watermark.results.map((item) => ({
        sourceImageId: item.sourceImageId,
        name: item.name,
        blob: item.blob,
        resolvedAnchor: item.resolvedAnchor,
      })),
    },
  },
  llm: state.llm,
});

export const buildWorkspaceHistorySignature = (
  state: WorkspaceSignatureInput,
): string =>
  buildSignatureString(buildWorkspaceSignatureBase(state));

const buildWorkspaceAutosaveHeader = (state: WorkspaceSignatureInput) => ({
  autosaveScope: state.autosaveScope,
  autosaveUserId: state.autosaveUserId,
  mode: state.mode,
  subMode: state.subMode,
  activeImageId: state.activeImageId,
  viewMode: state.viewMode,
  zoom: state.zoom,
  translatorWorkspaceMode: state.translatorWorkspaceMode,
  translatorVisualProcessingMode: state.translatorVisualProcessingMode,
  statusMessage: state.statusMessage,
  lastActionScope: state.lastActionScope,
  batchThreadsEnabled: state.batchThreadsEnabled,
  batchThreads: state.batchThreads,
});

export const buildWorkspaceAutosaveSignature = (
  state: WorkspaceSignatureInput,
): string =>
  buildSignatureString({
    ...buildWorkspaceAutosaveHeader(state),
    ...buildWorkspaceSignatureBase(state),
  });

/**
 * Computes both signatures in a single shared base traversal, producing
 * byte-identical strings to calling `buildWorkspaceHistorySignature` and
 * `buildWorkspaceAutosaveSignature` separately.
 */
export const buildWorkspaceSignatures = (
  state: WorkspaceSignatureInput,
): { readonly historySignature: string; readonly autosaveSignature: string } => {
  const historySignature = buildSignatureString(
    buildWorkspaceSignatureBase(state),
  );
  const headerJson = buildSignatureString(buildWorkspaceAutosaveHeader(state));
  const autosaveSignature =
    headerJson.length > 2 && historySignature.length > 2
      ? `${headerJson.slice(0, -1)},${historySignature.slice(1)}`
      : buildWorkspaceAutosaveSignature(state);
  return { historySignature, autosaveSignature };
};
