import type { MouseEvent } from 'react';
import { AlertTriangle, Cpu, Rocket, Zap, type LucideIcon } from 'lucide-react';

import type { DesktopMiniBackendRuntimeState } from '../../types';
import { useI18n } from '../../i18n';
import type { RuntimeExecutionNotice, StatusMessageTone } from '../../types/dashboard.types';
import type { AioDeviceInfo } from '../../models/aioStageCatalog';
import { deriveAioFooterProcessingLabel } from '../../pages/dashboard/hooks/aio-snapshot-state';
import { useAioBatchPauseStore } from '../../pages/dashboard/stores/aio-batch-pause-store';
import { useAioPipelineStore } from '../../pages/dashboard/stores/aio-pipeline-store';
import { useStatusStore } from '../../pages/dashboard/stores/status-store';
import { useUiShellStore } from '../../pages/dashboard/stores/ui-shell-store';
import { useWorkspacePersistenceStore } from '../../pages/dashboard/stores/workspace-persistence-store';
import type { FooterMemoryMeterData } from './footer/FooterMemoryMeter';

export interface DashboardFooterProps {
  statusMessage?: string;
  statusMessageTone?: StatusMessageTone;
  workspaceStatus?: 'idle' | 'saving' | 'saved' | 'error';
  workspaceStatusDetail?: string;
  workspaceLastSavedAt?: number | null;
  miniBackendRuntimeState?: DesktopMiniBackendRuntimeState | null;
  aioDeviceInfo?: AioDeviceInfo | null;
  processing?: boolean;
  openBugReportModal: (event: MouseEvent<HTMLElement>) => void;
  openProjectExternalLink: (
    event: MouseEvent<HTMLElement>,
    url: string,
  ) => void | Promise<void>;
  projectDiscordUrl: string;
  projectWebsiteUrl: string;
  runtimeExecutionNotice?: RuntimeExecutionNotice | null;
  openSettingsOnRuntimeTab?: () => void;
  memoryStats?: FooterMemoryMeterData | null;
}

export type RuntimeBadgeTone =
  | 'progress'
  | 'error'
  | 'fallback'
  | 'tensorrt'
  | 'cuda'
  | 'legacy'
  | 'openvino'
  | 'cpu';

export interface RuntimeBadgeInfo {
  label: string;
  tone: RuntimeBadgeTone;
  title: string;
  detail: string;
  icon: LucideIcon;
}

export function formatRuntimeBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

export function formatProfileLabel(profile: string): string {
  switch (profile) {
    case 'nvidia-cuda':
      return 'CUDA';
    case 'nvidia-cuda-legacy':
      return 'CUDA Legacy';
    case 'nvidia-tensorrt':
      return 'TensorRT';
    case 'intel-openvino':
      return 'OpenVINO';
    case 'cpu':
    default:
      return 'CPU';
  }
}

export function useDashboardFooterData(props: DashboardFooterProps) {
  const { t, translateDynamic, localeTag } = useI18n();
  const statusMessageStore = useStatusStore((s) => s.statusMessage);
  const statusMessageToneStore = useStatusStore((s) => s.statusMessageTone);
  const setTonedStatus = useStatusStore((s) => s.setTonedStatus);
  const runtimeExecutionNoticeStore = useStatusStore((s) => s.runtimeExecutionNotice);
  const processingStore = useUiShellStore((s) => s.processing);
  const batchPauseActive = useAioBatchPauseStore((s) => s.pausePhase !== 'idle');
  const progressStore = useUiShellStore((s) => s.progress);
  const mode = useUiShellStore((s) => s.mode);
  const aioExecutionStatus = useAioPipelineStore((s) => s.aioExecutionStatus);
  const workspaceStatusStore = useWorkspacePersistenceStore((s) => s.workspaceStatus);
  const workspaceStatusDetailStore = useWorkspacePersistenceStore((s) => s.workspaceStatusDetail);
  const workspaceLastSavedAtStore = useWorkspacePersistenceStore((s) => s.workspaceLastSavedAt);

  const statusMessage = props.statusMessage ?? statusMessageStore;
  const statusMessageTone = props.statusMessageTone ?? statusMessageToneStore ?? 'info';
  const processing = props.processing ?? processingStore;
  const workspaceStatus = props.workspaceStatus ?? workspaceStatusStore;
  const workspaceStatusDetail = props.workspaceStatusDetail ?? workspaceStatusDetailStore;
  const workspaceLastSavedAt = props.workspaceLastSavedAt ?? workspaceLastSavedAtStore;
  const runtimeExecutionNotice = props.runtimeExecutionNotice ?? runtimeExecutionNoticeStore;

  const aioFooterProcessingLabel = deriveAioFooterProcessingLabel({
    mode,
    processing,
    executionStatus: aioExecutionStatus,
    manualScopeLabel: t('dashboard.status.aioScopeManual'),
    autoScopeLabel: t('dashboard.status.aioScopeAuto'),
  });

  const normalizeMessage = (message?: string | null): string => {
    if (!message) return message ?? '';
    if (message.includes('.')) {
      const translated = translateDynamic(message);
      if (translated !== message) return translated;
    }
    return message;
  };

  const footerMessage =
    processing && aioFooterProcessingLabel
      ? aioFooterProcessingLabel
      : normalizeMessage(statusMessage);

  const lastSavedLabel = workspaceLastSavedAt
    ? new Date(workspaceLastSavedAt).toLocaleTimeString(localeTag, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : t('dashboard.footer.lastSave.never');

  const runtimeSourceLabel = (source: DesktopMiniBackendRuntimeState['source']): string => {
    if (source === 'no-runtime-installed') return t('dashboard.footer.runtime.notInstalled');
    return source === 'downloaded-runtime'
      ? t('dashboard.footer.runtime.downloaded')
      : t('dashboard.footer.runtime.embedded');
  };

  const { miniBackendRuntimeState, aioDeviceInfo } = props;

  const gpuInfoLabel = ((): string | null => {
    const gpuName = miniBackendRuntimeState?.gpuName ?? aioDeviceInfo?.name;
    const vramGb = miniBackendRuntimeState?.vramGb ?? aioDeviceInfo?.vram_gb;
    const activeProfile = miniBackendRuntimeState?.activeProfile;
    if (!gpuName && !activeProfile) return null;
    if (gpuName) return vramGb ? `${gpuName} (${vramGb} GB VRAM)` : gpuName;
    if (activeProfile && activeProfile !== 'cpu') {
      const profileNames: Record<string, string> = {
        'nvidia-cuda': 'NVIDIA CUDA',
        'nvidia-cuda-legacy': 'NVIDIA CUDA Legacy',
        'nvidia-tensorrt': 'NVIDIA TensorRT',
        'amd-rocm': 'AMD ROCm',
        'intel-openvino': 'Intel OpenVINO',
        'apple-mps': 'Apple Silicon GPU',
      };
      const label = profileNames[activeProfile] ?? activeProfile;
      return miniBackendRuntimeState?.source === 'no-runtime-installed'
        ? `Recommended profile: ${label}`
        : label;
    }
    return 'CPU';
  })();

  const hasFallback =
    miniBackendRuntimeState?.status === 'fallback' ||
    miniBackendRuntimeState?.requestedProfile !== miniBackendRuntimeState?.activeProfile;
  const cpuWithGpuAvailable =
    miniBackendRuntimeState?.activeProfile === 'cpu' && aioDeviceInfo?.has_gpu === true;

  const runtimeBadge = ((): RuntimeBadgeInfo | null => {
    if (!miniBackendRuntimeState) return null;
    const s = miniBackendRuntimeState.status;
    if (['resolving', 'checking', 'downloading', 'verifying', 'extracting'].includes(s)) {
      const progressLabel =
        s === 'downloading' && miniBackendRuntimeState.progress
          ? ` ${Math.round(miniBackendRuntimeState.progress.percent)}%`
          : '';
      const warmupWithoutBytes =
        (s === 'resolving' || s === 'checking') && !miniBackendRuntimeState.progress;
      return {
        label: `Runtime${progressLabel}`,
        tone: 'progress',
        title: t('dashboard.footer.runtime.preparingTitle'),
        detail: warmupWithoutBytes
          ? t('dashboard.footer.runtime.warmupDetail')
          : normalizeMessage(miniBackendRuntimeState.statusMessage) ||
            t('dashboard.footer.runtime.preparingDetail'),
        icon: Rocket,
      };
    }
    if (s === 'error') {
      return {
        label: t('dashboard.footer.runtime.errorLabel'),
        tone: 'error',
        title: t('dashboard.footer.runtime.errorTitle'),
        detail:
          normalizeMessage(miniBackendRuntimeState.statusMessage) ||
          miniBackendRuntimeState.lastError ||
          t('dashboard.footer.runtime.errorDetail'),
        icon: AlertTriangle,
      };
    }
    if (hasFallback) {
      return {
        label: t('dashboard.footer.runtime.fallback.label'),
        tone: 'fallback',
        title: cpuWithGpuAvailable
          ? t('dashboard.footer.runtime.cpuAlert.title')
          : t('dashboard.footer.runtime.fallback.title'),
        detail: cpuWithGpuAvailable
          ? t('dashboard.footer.runtime.cpuAlert.detail')
          : t('dashboard.footer.runtime.fallback.detail', {
              requested: formatProfileLabel(miniBackendRuntimeState.requestedProfile),
              active: formatProfileLabel(miniBackendRuntimeState.activeProfile),
            }),
        icon: AlertTriangle,
      };
    }
    if (miniBackendRuntimeState.source === 'no-runtime-installed') {
      return {
        label: t('dashboard.footer.runtime.notInstalled'),
        tone: 'fallback',
        title: t('dashboard.footer.runtime.notInstalledTitle'),
        detail:
          normalizeMessage(miniBackendRuntimeState.statusMessage) ||
          t('dashboard.footer.runtime.notInstalledDetail'),
        icon: AlertTriangle,
      };
    }
    switch (miniBackendRuntimeState.activeProfile) {
      case 'nvidia-tensorrt':
        return {
          label: 'TensorRT',
          tone: 'tensorrt',
          title: t('dashboard.footer.runtime.tensorrt.title'),
          detail: t('dashboard.footer.runtime.tensorrt.detail'),
          icon: Rocket,
        };
      case 'nvidia-cuda':
        return {
          label: 'CUDA',
          tone: 'cuda',
          title: t('dashboard.footer.runtime.cuda.title'),
          detail: t('dashboard.footer.runtime.cuda.detail'),
          icon: Zap,
        };
      case 'nvidia-cuda-legacy':
        return {
          label: t('dashboard.footer.runtime.legacy.label'),
          tone: 'legacy',
          title: t('dashboard.footer.runtime.legacy.title'),
          detail: t('dashboard.footer.runtime.legacy.detail'),
          icon: Cpu,
        };
      case 'intel-openvino':
        return {
          label: 'OpenVINO',
          tone: 'openvino',
          title: t('dashboard.footer.runtime.openvino.title'),
          detail: t('dashboard.footer.runtime.openvino.detail'),
          icon: Cpu,
        };
      default:
        return {
          label: 'CPU',
          tone: 'cpu',
          title: cpuWithGpuAvailable
            ? t('dashboard.footer.runtime.cpuAlert.title')
            : t('dashboard.footer.runtime.cpu.title'),
          detail: cpuWithGpuAvailable
            ? t('dashboard.footer.runtime.cpuAlert.detail')
            : t('dashboard.footer.runtime.cpu.detail'),
          icon: Cpu,
        };
    }
  })();

  const showConfigCta = hasFallback && runtimeBadge?.tone === 'fallback';

  return {
    t,
    setTonedStatus,
    statusMessageTone,
    processing,
    batchPauseActive,
    progressStore,
    workspaceStatus,
    workspaceStatusDetail,
    runtimeExecutionNotice,
    aioFooterProcessingLabel,
    footerMessage,
    normalizeMessage,
    lastSavedLabel,
    runtimeSourceLabel,
    gpuInfoLabel,
    hasFallback,
    runtimeBadge,
    showConfigCta,
  };
}
