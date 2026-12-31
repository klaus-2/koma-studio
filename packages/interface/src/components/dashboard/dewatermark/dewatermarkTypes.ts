import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import type { DewatermarkBoxesState } from './useDewatermarkBoxes';

export interface DewatermarkRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DewatermarkAlignment = 'fixed' | 'nearby' | 'vertical' | 'anywhere' | 'manual';

export const DEWATERMARK_ALIGNMENTS: readonly DewatermarkAlignment[] = [
  'fixed',
  'nearby',
  'vertical',
  'anywhere',
  'manual',
];

export type DewatermarkPageStatus = 'cleaned' | 'no_match' | 'skipped';

export const DEFAULT_MIN_MATCH_SCORE = 0.18;

export type DewatermarkCompareMode = 'split' | 'preview' | 'original';

export type DewatermarkStripSelection = 'samples' | 'batch';
export type RepairModel = 'cleaner' | 'qwen';

export interface DewatermarkSampleBox extends DewatermarkRoi {
  pageIndex: number;
}

export interface DewatermarkEstimateOptions {
  boxes: DewatermarkSampleBox[];
  alignment: DewatermarkAlignment | 'auto';
  searchRadius: number;
  minMatchScore: number;
  maxAlpha: number;
  neutralColor: boolean;
}

export interface DewatermarkOffset {
  pageIndex: number;
  dx: number;
  dy: number;
  score: number;
}

export interface DewatermarkEstimateResult {
  templateId: string;
  bbox: DewatermarkRoi;
  sampleCount: number;
  referenceWidth: number;
  referenceHeight: number;
  coverageRatio: number;
  meanAlpha: number;
  maxAlpha: number;
  confidence: number;
  alphaPreviewDataUrl: string;
  colorPreviewDataUrl: string;
  offsets: DewatermarkOffset[];
  skippedPages: number[];
  warnings: string[];
}

export interface DewatermarkRestoreSettings {
  strength: number;
  alphaThreshold: number;
  dehalo: number;
  fillOpaque: boolean;
  offsetX: number;
  offsetY: number;
}

export interface DewatermarkApplySettings extends DewatermarkRestoreSettings {
  alignment: DewatermarkAlignment;
  searchRadius: number;
  minMatchScore: number;
  anchors: DewatermarkRoi[];
}

export interface DewatermarkApplyResponse {
  blob: Blob;
  status: DewatermarkPageStatus;
  matches: number;
  offsetX: number;
  offsetY: number;
  matchScore: number;
}

export interface DewatermarkPageEdit {
  blob: Blob;
  repairSource?: 'cleaner' | 'qwen' | 'import';
  repairedBoxes?: readonly DewatermarkRoi[];
  protectedBoxes?: readonly DewatermarkRoi[];
  savedBase?: Blob;
}

export interface DewatermarkResultEntry extends DewatermarkPageEdit {
  sourceImageId: string;
  previousResult?: boolean;
  undo?: DewatermarkPageEdit;
  name: string;
  previewUrl: string;
  status: DewatermarkPageStatus;
  matches: number;
  offsetX: number;
  offsetY: number;
  matchScore: number | null;
}

export interface DewatermarkWorkspaceProps {
  initialAlignment?: DewatermarkAlignment;
  toolboxHostId?: string;
  onSentToWorkspace?: (count: number) => void;
  images: WatermarkLoadedImage[];
  outputType: string;
  outputQuality: number;
  processing: boolean;
  progress: number;
  setProcessing: (value: boolean) => void;
  setProgress: (value: number) => void;
  setStatusMessage: (message: string) => void;
  ensureVerifiedEmailOrNotify: () => boolean;
  registerDownloads: (
    entries: Array<{ sourceImageId: string; fileName: string; blob: Blob }>,
    scope: 'watermark',
    replace: 'scope',
  ) => void;
  recordProcessedPages: (count: number) => void;
  triggerBlobDownload: (blob: Blob, filename: string) => void;
}

export interface DewatermarkController {
  activeImage: WatermarkLoadedImage | null;
  activeImageId: string | null;
  activeImageUrl: string | null;
  setActiveImageId: (imageId: string) => void;
  goToAdjacentPage: (delta: 1 | -1) => void;

  selectedSampleIds: string[];
  selectedSampleIdSet: ReadonlySet<string>;
  toggleSampleId: (imageId: string) => void;
  selectSampleRange: (fromId: string, toId: string, included: boolean) => void;
  selectAllSamples: () => void;
  clearSamples: () => void;
  batchIncludedIds: string[];
  batchIncludedIdSet: ReadonlySet<string>;
  toggleBatchIncluded: (imageId: string) => void;
  selectBatchRange: (fromId: string, toId: string, included: boolean) => void;
  allBoxed: boolean;
  largeCleanerBatch: boolean;
  toggleAllBoxedPages: () => void;
  clearBatchIncluded: () => void;
  batchSuggestedPages: number;
  stripSelection: DewatermarkStripSelection;
  setStripSelection: (selection: DewatermarkStripSelection) => void;

  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>;
  protection: DewatermarkBoxesState;
  protecting: boolean;
  toggleProtection: () => void;
  totalBoxCount: number;
  boxedPageCount: number;
  addBox: (imageId: string, box: DewatermarkRoi) => void;
  removeBox: (imageId: string, index: number) => void;
  undoLastBox: (imageId: string) => void;
  clearPageBoxes: (imageId: string) => void;
  clearAllBoxes: () => void;

  alignment: DewatermarkAlignment;
  setAlignment: (alignment: DewatermarkAlignment) => void;
  searchRadius: number;
  setSearchRadius: (radius: number) => void;
  minMatchScore: number;
  setMinMatchScore: (score: number) => void;
  maxAlpha: number;
  setMaxAlpha: (value: number) => void;
  neutralColor: boolean;
  setNeutralColor: (value: boolean) => void;
  restoreSettings: DewatermarkRestoreSettings;
  setRestoreSettings: (update: (prev: DewatermarkRestoreSettings) => DewatermarkRestoreSettings) => void;

  estimate: DewatermarkEstimateResult | null;
  estimating: boolean;
  estimateSampleIds: readonly string[];
  skippedSampleIds: readonly string[];
  detectedBoxesByImage: Readonly<Record<string, DewatermarkRoi>>;

  previewBusy: boolean;
  previewUrl: string | null;
  previewImageId: string | null;
  previewStatus: DewatermarkPageStatus | null;
  compareMode: DewatermarkCompareMode;
  setCompareMode: (mode: DewatermarkCompareMode) => void;
  compareSplit: number;
  setCompareSplit: (value: number) => void;

  results: DewatermarkResultEntry[];
  statusByImageId: Readonly<Record<string, DewatermarkPageStatus>>;
  needsReviewCount: number;
  cleanedCount: number;
  errorMessage: string | null;

  handleEstimate: () => Promise<void>;
  handleRepairPage: (edit: File | RepairModel, batch?: boolean) => Promise<void>;
  handleLocateAreas: () => Promise<void>;
  pendingByModel: Record<RepairModel, number>;
  handleSaveResult: () => void;
  handleUndoRepair: () => void;
  handleDiscardRepair: () => void;
  reviewPending: boolean;
  resolvePrevious: (imageId: string, keep: boolean) => void;
  handleApplyBatch: () => Promise<void>;
  handleCancel: () => void;
  handleResetTemplate: () => void;
  handleDownloadZip: () => Promise<void>;
  handleSendToWorkspace: () => void;
}
