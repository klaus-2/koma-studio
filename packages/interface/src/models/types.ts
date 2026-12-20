export type ModelSpeedRating = "fast" | "ok" | "good" | "excellent";

export type ModelQualityRating = "excellent" | "good" | "ok" | "bad";

export type ModelBenchmarkScope =
  | "detectText"
  | "recognizeText"
  | "translation"
  | "segmentText"
  | "cleanImage";

export type ModelBenchmarkReviewStatus =
  | "verified"
  | "pending_human_review"
  | "unreviewed"
  | "not_applicable";

export type ModelQualityEvidence =
  | {
      readonly state: "measured";
      readonly stage: ModelBenchmarkScope;
      readonly rating: ModelQualityRating;
      readonly score: number;
      readonly coveredPages: number;
      readonly failedPages?: number;
      readonly coveredLanguages: readonly string[];
      readonly profile: string;
      readonly reviewStatus: ModelBenchmarkReviewStatus;
      readonly caveat?: string;
      readonly latencyMs?: number | null;
      readonly metricName?: string;
    }
  | {
      readonly state: "untested";
      readonly stage?: ModelBenchmarkScope;
      readonly reason: string;
      readonly reviewStatus?: ModelBenchmarkReviewStatus;
    };

export type AioLocalModelStage =
  | "translation"
  | "detectText"
  | "recognizeText"
  | "segmentText"
  | "cleanImage"
  | "imageEdit"
  | "enhanceImage";

export type ModelInstallStrategy = "direct_download" | "backend_managed" | "manual_import";

export type ModelRuntimeSupport = "runnable" | "download_only";

export type ModelRuntimeFamily =
  | "onnx"
  | "onnx_bundle"
  | "enhance_onnx_bundle"
  | "pytorch_checkpoint"
  | "ctranslate2"
  | "gguf"
  | "safetensors_bundle"
  | "transformers"
  | "transformers_vlm"
  | "transformers_vlm_paddleocr_manga"
  | "diffusers_image_edit"
  | "managed_runtime";

export interface ModelArtifactFile {
  path: string;
  sha256?: string;
}

export type ModelInstallLifecycleStatus =
  | "not_installed"
  | "queued"
  | "downloading"
  | "verifying"
  | "installed"
  | "update_available"
  | "failed"
  | "cancelled"
  | "incomplete";

export type InstalledManifestStatus = "installed" | "incomplete";

export interface TranslationModelRequirements {
  gpu: boolean;
  vramMin: string;
  ramMin: string;
  diskSpace: string;
}

export interface TranslationModel {
  id: string;
  name: string;
  description: string;
  version: string;
  stage: AioLocalModelStage;
  sourceLanguages: string[];
  targetLanguages: string[];
  requirements: TranslationModelRequirements;
  minVramGb?: number;
  speed: ModelSpeedRating;
  downloadUrl: string;
  checksumSHA256: string;
  fileSize: string;
  installStrategy?: ModelInstallStrategy;
  runtimeFamily?: ModelRuntimeFamily;
  runtimeSupport?: ModelRuntimeSupport;
  backendInstallEndpoint?: string;
  docsUrl?: string;
  licenseNotes?: string;
  artifactManifest?: ModelArtifactFile[];
  recommended?: boolean;
  nonCommercial?: boolean;
  modelRole?: 'primary' | 'extension';
  notes?: string;
  tooltipKey?: string;
}

export interface DiskSpaceInfo {
  freeBytes: number;
  totalBytes: number;
  path: string;
}

export interface ModelStorageConfig {
  path: string;
  defaultPath: string;
  isCustom: boolean;
}

export interface ModelStorageChangeResult {
  cancelled: boolean;
  changed: boolean;
  config: ModelStorageConfig;
  sidecarRestarted: boolean;
}

export interface InstalledModelRecord {
  modelId: string;
  version: string;
  installedAt: string;
  checksumSHA256: string;
  status: InstalledManifestStatus;
  installedLanguages?: string[];
  origin?: string | null;
  modelDir: string;
  manifestPath: string;
  sizeBytes: number;
  failureReason?: string | null;
  presentFiles?: number | null;
  expectedFiles?: number | null;
}

export interface RemoteModelUpdateCheckResult {
  modelId: string;
  installedChecksumSHA256: string | null;
  remoteChecksumSHA256: string | null;
  registryVersion: string;
  checked: boolean;
  updateAvailable: boolean;
}

export interface ModelProgress {
  modelId: string;
  bytesDownloaded: number;
  totalBytes: number | null;
  speedBytesPerSecond: number;
  percent: number | null;
  attempt: number;
  currentFile?: string | null;
  filesCompleted?: number | null;
  filesTotal?: number | null;
  etaSeconds?: number | null;
  phase?: string | null;
}

export interface ModelInstallState {
  model: TranslationModel;
  status: ModelInstallLifecycleStatus;
  installedVersion: string | null;
  availableVersion: string;
  installedAt: string | null;
  checksumSHA256: string | null;
  updateAvailable: boolean;
  error: string | null;
  errorCode: string | null;
  progress: ModelProgress | null;
  incomplete: boolean;
  failureReason?: string | null;
  presentFiles?: number | null;
  expectedFiles?: number | null;
}

export type ModelDownloadErrorCode =
  | "network"
  | "disk_full"
  | "checksum_mismatch"
  | "rate_limited"
  | "cancelled"
  | "unknown";

export type { ModelManagerEvent } from "@shared/desktop-events";

export interface DesktopDownloadModelPayload {
  id: string;
  name: string;
  version: string;
  downloadUrl: string;
  checksumSHA256: string;
  expectedDownloadBytes: number;
  requiredDiskBytes: number;
  sourceLanguage?: string;
  installStrategy?: ModelInstallStrategy;
  runtimeFamily?: ModelRuntimeFamily;
  backendInstallEndpoint?: string;
}

export interface ModelFilterState {
  source: "all" | "local" | "cloud";
  language: string;
  status: "all" | "installed" | "not_installed" | "update_available";
}

export interface InstallAllSummary {
  totalBytes: number;
  requiredBytes: number;
  eligibleModelIds: string[];
}
