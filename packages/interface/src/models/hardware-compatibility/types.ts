import type { TranslationKey } from '@/i18n/messages';

export type HardwareSource = 'backend' | 'browser' | 'manual' | 'unknown';

export interface HardwareInfo {
  source: HardwareSource;
  gpuRenderer: string | null;
  gpuVendor: string | null;

  gpuSanitized: boolean;

  gpuEstimated: boolean;
  gpuCores: number | null;

  ramGB: number | null;
  estimatedVRAM: number | null;
  memoryBandwidth: number | null;

  systemRAM: number | null;
  deviceMemoryRaw: number | null;
  webgpu: boolean;
  webgpuDevice: string | null;
  webgpuArch: string | null;
  isAppleSilicon: boolean;
  isUnifiedMemory: boolean;
  isSbc: boolean;

  gpuCount: number;
  totalUsableRAM: number | null;
  ramBandwidthGbs?: number | null;
  platform: string | null;
  deviceName: string | null;
}

export interface HardwareOverrides {
  device?: string;
  ramGB?: number;
  systemRAM?: number;
  memoryBandwidth?: number;
  gpuCores?: number;
  isAppleSilicon?: boolean;
  isUnifiedMemory?: boolean;
  isSbc?: boolean;
  gpuCount?: number;
  estimatedVRAM?: number | null;
}

export type ModelStatus =
  | 'can-run'
  | 'tight'
  | 'can-run-slow'
  | 'cannot-run'
  | 'unknown';

export type Grade = 'S' | 'A' | 'B' | 'C' | 'D' | 'F' | '?';

export type MemoryProfile = 'autoregressive' | 'diffusion' | 'vision';

export interface GradeInfo {
  letter: Grade;
  labelKey: TranslationKey;
  color: string;
  tone: 'mint' | 'gold' | 'crimson' | 'neutral';
}

export interface ModelHardwareProfile {
  vramNeededGB: number;
  weightSizeGB: number;
  residentModelGB: number;
  ramMinGB: number;
  requiresGpu: boolean;
  paramsBillions: number;
  activeParamsBillions?: number;
  memoryProfile: MemoryProfile;
  qualityTier: number;
  quantBits?: number;
}

export interface ModelEvaluation {
  status: ModelStatus;
  toksPerSec: number | null;
  toksPerSecRange: [number, number] | null;
  memPct: number | null;
  score: number;
  grade: Grade;
  vramNeededGB: number;
  ramMinGB: number;
  ramLimited: boolean;
  aboveHardware: boolean;
  recommendedForHardware: boolean;
  rank: number;
}

export type CompatibilityFilter = 'all' | 'recommended' | 'compatible';

export type ModelSortOrder = 'recommended' | 'grade' | 'vram_asc' | 'name';
