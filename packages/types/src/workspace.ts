export const WORKSPACE_DOCUMENT_VERSION = 1;
export const WORKSPACE_FILE_EXTENSION = "koma";
export const WORKSPACE_AUTOSAVE_FILE_BASENAME = "autosave";

export type WorkspaceAutosaveScope = "guest" | "user";

export interface WorkspaceBinaryAssetPayload {
  id: string;
  path: string;
  fileName: string;
  mimeType: string;
  buffer: ArrayBuffer;
}

export interface WorkspaceAssetManifestEntry {
  id: string;
  path: string;
  fileName: string;
  mimeType: string;
  byteLength: number;
  sha256?: string;
}

export interface WorkspaceAssetRef {
  assetId: string;
}

export interface WorkspaceImageFiltersDocument {
  brightness: number;
  contrast: number;
  saturation: number;
  sharpen: number;
  levels: { black: number; white: number; gamma: number };
  grayscale: boolean;
  inverted: boolean;
}

export interface WorkspacePageSource {
  id: string;
  fileName: string;
  mimeType: string;
  width: number;
  height: number;
  rotation: number;
  filters: WorkspaceImageFiltersDocument;
  source: WorkspaceAssetRef;
}

export interface WorkspaceLoadedImageDocument extends WorkspacePageSource {
  linkedPages?: WorkspacePageSource[];
  chapterId?: string;
  chapterLabel?: string;
}

export interface WorkspaceDownloadItemDocument {
  name: string;
  scope: string;
  sourceImageId: string;
  blob: WorkspaceAssetRef;
}

export interface WorkspaceAioDownloadEntryDocument {
  fileName: string;
  sourceImageId: string;
  blob: WorkspaceAssetRef;
}

export interface WorkspaceManualImageEditDocument {
  paintLayer?: WorkspaceAssetRef | null;
  baseImage?: WorkspaceAssetRef | null;
  wandMask?: WorkspaceAssetRef | null;
  segmentBrush?: WorkspaceAssetRef | null;
}

export interface WorkspaceStitchStateDocument {
  stitchLayoutMode: string;
  stitchBatchStrategy: string;
  stitchBatchSize: number;
  stitchTargetPrimaryAxis: number;
  stitchGap: number;
  stitchAlignMode: string;
  stitchBackground: string;
  stitchSingleExportFormat: string;
  stitchFileBaseName: string;
  stitchSelectedBatchIndex: number;
  stitchBatchIndexes: number[][];
}

export interface WorkspaceSplitterStateDocument {
  recipe: unknown;
  imageStates: Record<string, unknown>;
  activeImageId: string | null;
}

export interface WorkspaceWatermarkResultDocument {
  sourceImageId: string;
  name: string;
  resolvedAnchor: string;
  blob: WorkspaceAssetRef;
}

export interface WorkspaceWatermarkStateDocument {
  draft: unknown;
  activeImageId: string | null;
  compareMode: "split" | "preview";
  compareValue: number;
  selectedPresetId: string;
  autoSuggestion: string;
  userPresets: unknown[];
  watermarkImage?: WorkspaceAssetRef | null;
  results: WorkspaceWatermarkResultDocument[];
  textZoneCache?: Record<string, Array<{ id: string; bbox: [number, number, number, number]; score: number; label: string }>>;
}

export interface WorkspaceOptimizerResultDocument {
  sourceImageId: string;
  fileName: string;
  originalBytes: number;
  optimizedBytes: number;
  width: number;
  height: number;
  blob: WorkspaceAssetRef;
}

export interface WorkspaceOptimizerStateDocument {
  recipe: unknown;
  selectedPreset: string;
  activeImageId: string | null;
  results: WorkspaceOptimizerResultDocument[];
}

export interface WorkspaceFooterStateDocument {
  lastActionScope: string | null;
  statusMessage: string;
}

export interface WorkspaceUtilityStateDocument {
  stitch: WorkspaceStitchStateDocument;
  splitter: WorkspaceSplitterStateDocument;
  watermark: WorkspaceWatermarkStateDocument;
  optimizer: WorkspaceOptimizerStateDocument;
}

export interface WorkspaceViewStateDocument {
  mode: string;
  subMode: string;
  activeImageId: string | null;
  viewMode: string;
  zoom?: number;
  translatorWorkspaceMode: string;
  translatorVisualProcessingMode?: string;
}

export interface WorkspaceEnhanceStateDocument {
  scale: number;
  profile: string;
  modelId: string;
  outputFormat: string;
}

export interface WorkspaceTranslatorStateDocument {
  srcLang: string;
  tgtLang: string;
  aioSrcLang: string;
  aioTgtLang: string;
  translatorDraftText: string;
  translatorTranslatedText: string;
  translatorLastTextModelUsed: string | null;
  translatorTextDirty: boolean;
  translatorDetectionsByImage: Record<string, unknown[]>;
  translatorSelectedRegionByImage: Record<string, string | null>;
  translatorRunMetaByImage: Record<string, unknown>;
  translatorProcessedBaseAssetByImage?: Record<string, WorkspaceAssetRef>;
  translatorProcessedBaseByImage?: Record<string, string>;
}

export interface WorkspaceCleanerStateDocument {
  detectionsByImage: Record<string, unknown[]>;
  selectedRegionByImage: Record<string, string | null>;
  processedBaseAssetByImage: Record<string, WorkspaceAssetRef>;
  runMetaByImage: Record<string, unknown>;
  manualImageEditsByImage: Record<string, WorkspaceManualImageEditDocument>;
}

export interface WorkspaceAioPipelineSnapshotDocument {
  key: string;
  label: string;
  detectionsByImage: Record<string, unknown[]>;
  selectedRegionByImage: Record<string, string | null>;
  aioDownloads: WorkspaceAioDownloadEntryDocument[];
}

export interface WorkspaceAioStateDocument {
  steps: Record<string, boolean>;
  stageSelection: Record<string, string>;
  presetState: unknown;
  maskDilation: number;
  hdStrategy: string;
  hdResizeLimit: number;
  hdCropMargin: number;
  hdCropTriggerSize: number;
  detectionsByImage: Record<string, unknown[]>;
  selectedRegionByImage: Record<string, string | null>;
  pipelineSnapshots: WorkspaceAioPipelineSnapshotDocument[];
  pipelineSnapshotIndex: number;
  imageSnapshotIndexById: Record<string, number>;
  autoHistoryAvailable: boolean;
  autoProcessedImageById: Record<string, boolean>;
  manualQuotaChargedByImage: Record<string, boolean>;
  manualProgressByImage: Record<string, unknown>;
  manualImageEditsByImage: Record<string, WorkspaceManualImageEditDocument>;
}

export interface WorkspaceTypesetterStateDocument {
  selectionTool: string;
  queueSelectedId: string | null;
  snapshotName: string;
  selectedSnapshotId: string | null;
  sessionsByImage: Record<string, unknown>;
}

export interface WorkspaceLlmStateDocument {
  llmSettings: unknown;
  customLlmProfiles: unknown[];
  customLlmProfilesMode: string;
  pendingCustomSelections: Record<string, string | null>;
  customLlmDrafts: Record<string, unknown>;
  freeProviderDrafts: Record<string, unknown>;
}

export interface WorkspaceDocumentV1 {
  version: 1;
  savedAt: string;
  autosaveScope: WorkspaceAutosaveScope;
  autosaveUserId: string | null;
  view: WorkspaceViewStateDocument;
  footer: WorkspaceFooterStateDocument;
  images: WorkspaceLoadedImageDocument[];
  downloadItems: WorkspaceDownloadItemDocument[];
  batchThreadsEnabled: boolean;
  batchThreads: number;
  aio: WorkspaceAioStateDocument;
  cleaner: WorkspaceCleanerStateDocument;
  translator: WorkspaceTranslatorStateDocument;
  typesetter: WorkspaceTypesetterStateDocument;
  enhance: WorkspaceEnhanceStateDocument;
  utility: WorkspaceUtilityStateDocument;
  llm: WorkspaceLlmStateDocument;
}

export interface WorkspacePackageManifestV1 {
  packageVersion: 1;
  exportedAt: string;
  app: "koma-studio";
  documentVersion: 1;
  document: WorkspaceDocumentV1;
  assets: WorkspaceAssetManifestEntry[];
}

export interface WorkspacePackagePayload {
  manifest: WorkspacePackageManifestV1;
  assets: WorkspaceBinaryAssetPayload[];
}

export interface WorkspaceAutosaveLoadResult {
  found: boolean;
  path?: string | null;
  payload?: WorkspacePackagePayload | null;
}

export interface WorkspaceAutosaveSavePayload {
  userId?: string | null;
  payload: WorkspacePackagePayload;
}

export interface WorkspaceAutosaveSaveResult {
  saved: boolean;
  path: string;
}

export interface WorkspaceAutosaveClearPayload {
  userId?: string | null;
}

export interface WorkspaceAutosaveClearResult {
  cleared: boolean;
}

export interface WorkspaceExportPayload {
  defaultFileName: string;
  payload: WorkspacePackagePayload;
}

export interface WorkspaceExportResult {
  cancelled: boolean;
  filePath?: string | null;
}

export interface WorkspaceImportResult {
  cancelled: boolean;
  filePath?: string | null;
  payload?: WorkspacePackagePayload | null;
}

export class WorkspaceDocumentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceDocumentValidationError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireRecordField = (
  parent: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> => {
  const field = parent[key];
  if (!isRecord(field)) {
    throw new WorkspaceDocumentValidationError(
      `Invalid workspace document: expected "${path}.${key}" to be an object.`,
    );
  }
  return field;
};

const requireArrayField = (
  parent: Record<string, unknown>,
  key: string,
  path: string,
): unknown[] => {
  const field = parent[key];
  if (!Array.isArray(field)) {
    throw new WorkspaceDocumentValidationError(
      `Invalid workspace document: expected "${path}.${key}" to be an array.`,
    );
  }
  return field;
};

const MAX_LINKED_AXIS = 16_384;
const MAX_LINKED_PIXELS = 32_000_000;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isValidImageFilters = (value: unknown): boolean => {
  if (!isRecord(value) || !isRecord(value.levels)) return false;
  return (
    isFiniteNumber(value.brightness) &&
    isFiniteNumber(value.contrast) &&
    isFiniteNumber(value.saturation) &&
    isFiniteNumber(value.sharpen) &&
    typeof value.grayscale === "boolean" &&
    typeof value.inverted === "boolean" &&
    isFiniteNumber(value.levels.black) &&
    isFiniteNumber(value.levels.white) &&
    isFiniteNumber(value.levels.gamma) &&
    value.levels.gamma > 0
  );
};

function validatePageLinks(images: unknown[]): void {
  const ids = new Set(images.flatMap((item) => isRecord(item) && typeof item.id === 'string' ? [item.id] : []));
  for (const image of images) {
    if (!isRecord(image) || image.linkedPages === undefined) continue;
    const pages = requireArrayField(image, "linkedPages", "document.images[]");
    let width = 0;
    let height = 0;
    for (const page of pages) {
      if (!isRecord(page) || typeof page.id !== "string" || !page.id || ids.has(page.id) ||
          typeof page.fileName !== "string" || !page.fileName || typeof page.mimeType !== "string" ||
          typeof page.width !== "number" || !Number.isSafeInteger(page.width) || page.width <= 0 || page.width > MAX_LINKED_AXIS ||
          typeof page.height !== "number" || !Number.isSafeInteger(page.height) || page.height <= 0 || page.height > MAX_LINKED_AXIS ||
          typeof page.rotation !== "number" || ![0, 90, 180, 270].includes(page.rotation) ||
          !isRecord(page.source) || typeof page.source.assetId !== "string" || !page.source.assetId ||
          !isValidImageFilters(page.filters)) {
        throw new WorkspaceDocumentValidationError("Invalid linked page source.");
      }
      ids.add(page.id);
      const sideways = page.rotation % 180 !== 0;
      width = Math.max(width, sideways ? page.height : page.width);
      height += sideways ? page.width : page.height;
    }
    if (pages.length < 2 || image.width !== width || image.height !== height ||
        image.rotation !== 0 || width > MAX_LINKED_AXIS || height > MAX_LINKED_AXIS ||
        width * height > MAX_LINKED_PIXELS) {
      throw new WorkspaceDocumentValidationError("Invalid linked page dimensions.");
    }
  }
}

const isWorkspaceDocumentV1Shape = (value: unknown): value is WorkspaceDocumentV1 =>
  isRecord(value) && value.version === WORKSPACE_DOCUMENT_VERSION && typeof value.savedAt === "string";

export const parseWorkspaceDocument = (value: unknown): WorkspaceDocumentV1 => {
  if (!isRecord(value)) {
    throw new WorkspaceDocumentValidationError(
      "Invalid workspace document: expected a JSON object.",
    );
  }
  if (value.version !== WORKSPACE_DOCUMENT_VERSION) {
    throw new WorkspaceDocumentValidationError(
      `Invalid workspace document: expected "version" to be ${WORKSPACE_DOCUMENT_VERSION}.`,
    );
  }
  requireRecordField(value, "view", "document");
  requireRecordField(value, "footer", "document");
  validatePageLinks(requireArrayField(value, "images", "document"));
  requireArrayField(value, "downloadItems", "document");

  const aio = requireRecordField(value, "aio", "document");
  requireArrayField(aio, "pipelineSnapshots", "document.aio");
  requireRecordField(aio, "manualImageEditsByImage", "document.aio");

  const cleaner = requireRecordField(value, "cleaner", "document");
  requireRecordField(cleaner, "processedBaseAssetByImage", "document.cleaner");
  requireRecordField(cleaner, "manualImageEditsByImage", "document.cleaner");

  requireRecordField(value, "translator", "document");

  const typesetter = requireRecordField(value, "typesetter", "document");
  requireRecordField(typesetter, "sessionsByImage", "document.typesetter");

  requireRecordField(value, "enhance", "document");
  requireRecordField(value, "utility", "document");
  requireRecordField(value, "llm", "document");

  if (!isWorkspaceDocumentV1Shape(value)) {
    throw new WorkspaceDocumentValidationError("Invalid workspace document shape.");
  }
  return value;
};
