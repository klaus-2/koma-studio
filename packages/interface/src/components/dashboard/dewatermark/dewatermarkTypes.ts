import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';

export interface DewatermarkRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DewatermarkAlignment = 'fixed' | 'auto_shift';

export type DewatermarkCompareMode = 'split' | 'preview' | 'original';

export interface DewatermarkEstimateOptions {
  roi: DewatermarkRoi | null;
  alignment: DewatermarkAlignment;
  searchRadius: number;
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
  warnings: string[];
}

export interface DewatermarkApplySettings {
  strength: number;
  alphaThreshold: number;
  dehalo: number;
  autoAlign: boolean;
  searchRadius: number;
  offsetX: number;
  offsetY: number;
}

export interface DewatermarkApplyResponse {
  blob: Blob;
  offsetX: number;
  offsetY: number;
  matchScore: number;
}

export interface DewatermarkResultEntry {
  sourceImageId: string;
  name: string;
  blob: Blob;
  previewUrl: string;
  offsetX: number;
  offsetY: number;
  matchScore: number;
}

export interface DewatermarkWorkspaceProps {
  toolboxHostId?: string;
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
  ) => void;
  recordProcessedPages: (count: number) => void;
  triggerBlobDownload: (blob: Blob, filename: string) => void;
}
