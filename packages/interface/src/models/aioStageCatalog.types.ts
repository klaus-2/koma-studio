import type { commonMessages } from '@/i18n/langs/en/common';
import type { AioStageKey } from '@/types/aioModelPresets';
import type { LlmCapabilities } from '@/utils/customLlm';

export interface AioStageOption {
  key: string;
  name: string;
  device: string;
  use_case: string;
  languages?: string[];
  supportsAutoSource?: boolean;
  available: boolean;
  implemented: boolean;
  /** Declared free-VRAM floor in GB (absent = undeclared by the backend). */
  minVramGb?: number;
  provider_id?: string;
  provider_name?: string;
  provider_status?: 'integrated' | 'catalog_only';
  requires_user_api_key?: boolean;
  default_api_base?: string;
  default_model?: string;
  docs_url?: string;
  limits_summary?: string;
  rate_limit_summary?: string;
  setup_summary?: string;
  llm_capabilities?: LlmCapabilities;
}

type LanguageLabel = Extract<keyof typeof commonMessages, `aioStage.lang.${string}`>;

export type AioLanguageOption = {
  [Label in LanguageLabel]: Label extends `aioStage.lang.${infer Code}`
    ? { value: Lowercase<Code>; label: Label }
    : never;
}[LanguageLabel];

export interface AioDeviceInfo {
  name: string;
  has_gpu: boolean;
  provider: string;
  vram_gb: number | null;
  profile?: string | null;
  active_profile?: string | null;
  fallback_reason?: string | null;
  available_providers?: string[];
  nvidia_cuda_available?: boolean;
  nvidia_tensorrt_available?: boolean;
  intel_openvino_available?: boolean;
  amd_rocm_available?: boolean;
  windows_directml_available?: boolean;
  webgpu_available?: boolean;
  torch_gpu_available?: boolean;
  onnx_gpu_available?: boolean;
  /** Total system RAM reported by the backend (GB); absent on older backends. */
  system_ram_gb?: number | null;
  /** Optional measured/inferred system RAM bandwidth (GB/s); absent on older backends. */
  ram_bandwidth_gbs?: number | null;
}

export type AioStageOptionMap = Record<AioStageKey, AioStageOption[]>;

export const AIO_STAGE_KEYS: readonly AioStageKey[] = [
  'detectText',
  'recognizeText',
  'getTranslations',
  'segmentText',
  'cleanImage',
];
