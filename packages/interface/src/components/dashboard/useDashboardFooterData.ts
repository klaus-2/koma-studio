import type { MouseEvent } from 'react';
import { AlertTriangle, Cpu, Rocket, Zap, type LucideIcon } from 'lucide-react';

import type { DesktopMiniBackendRuntimeState } from '../../types';
import { useI18n } from '../../i18n';
import type { TranslationKey } from '../../i18n/messages';
import type { RuntimeExecutionNotice, StatusMessageTone } from '../../types/dashboard.types';
import type { AioDeviceInfo } from '../../models/aioStageCatalog';
import { deriveAioFooterProcessingLabel } from '../../pages/dashboard/hooks/aio-snapshot-state';
import { useAioBatchPauseStore } from '../../pages/dashboard/stores/aio-batch-pause-store';
import { useAioPipelineStore } from '../../pages/dashboard/stores/aio-pipeline-store';
import { useStatusStore } from '../../pages/dashboard/stores/status-store';
import { useUiShellStore } from '../../pages/dashboard/stores/ui-shell-store';
import { useWorkspacePersistenceStore } from '../../pages/dashboard/stores/workspace-persistence-store';
import type { FooterMemoryMeterData } from './footer/FooterMemoryMeter';
import {
  formatRuntimeProfileCompactLabel,
  formatRuntimeProfileLabel,
  isKnownRuntimeProfile,
  type KnownRuntimeProfile,
} from '../runtime/runtime-profile-selection';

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

interface ActiveProfileBadgeMeta {
  readonly tone: RuntimeBadgeTone;
  readonly titleKey: TranslationKey;
  readonly detailKey: TranslationKey;
  readonly icon: LucideIcon;
}

const ACTIVE_PROFILE_BADGE_META: Readonly<Record<KnownRuntimeProfile, ActiveProfileBadgeMeta>> = {
  'nvidia-tensorrt': {
    tone: 'tensorrt',
    titleKey: 'dashboard.footer.runtime.tensorrt.title',
    detailKey: 'dashboard.footer.runtime.tensorrt.detail',
    icon: Rocket,
  },
  'nvidia-cuda': {
    tone: 'cuda',
    titleKey: 'dashboard.footer.runtime.cuda.title',
    detailKey: 'dashboard.footer.runtime.cuda.detail',
    icon: Zap,
  },
  'nvidia-cuda-legacy': {
    tone: 'legacy',
    titleKey: 'dashboard.footer.runtime.legacy.title',
    detailKey: 'dashboard.footer.runtime.legacy.detail',
    icon: Cpu,
  },
  'intel-openvino': {
    tone: 'openvino',
    titleKey: 'dashboard.footer.runtime.openvino.title',
    detailKey: 'dashboard.footer.runtime.openvino.detail',
    icon: Cpu,
  },
  'windows-directml': {
    tone: 'openvino',
    titleKey: 'dashboard.footer.runtime.directml.title',
    detailKey: 'dashboard.footer.runtime.directml.detail',
    icon: Zap,
  },
  'apple-mps': {
    tone: 'cuda',
    titleKey: 'dashboard.footer.runtime.mps.title',
    detailKey: 'dashboard.footer.runtime.mps.detail',
    icon: Zap,
  },
  'amd-rocm': {
    tone: 'cuda',
    titleKey: 'dashboard.footer.runtime.rocm.title',
    detailKey: 'dashboard.footer.runtime.rocm.detail',
    icon: Zap,
  },
  cpu: {
    tone: 'cpu',
    titleKey: 'dashboard.footer.runtime.cpu.title',
    detailKey: 'dashboard.footer.runtime.cpu.detail',
    icon: Cpu,
  },
};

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

export { formatRuntimeProfileCompactLabel as formatProfileLabel } from '../runtime/runtime-profile-selection';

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

  const effectiveActiveProfile = ((): string | null => {
    if (aioDeviceInfo?.active_profile) {
      return aioDeviceInfo.active_profile;
    }
    if (aioDeviceInfo && aioDeviceInfo.has_gpu === false) {
      return 'cpu';
    }
    return miniBackendRuntimeState?.activeProfile ?? aioDeviceInfo?.profile ?? null;
  })();

  const effectiveFallbackReason =
    miniBackendRuntimeState?.lastError?.trim() ||
    aioDeviceInfo?.fallback_reason?.trim() ||
    null;

  const gpuInfoLabel = ((): string | null => {
    const rawGpuName = miniBackendRuntimeState?.gpuName ?? aioDeviceInfo?.name;
    const gpuName = rawGpuName?.trim() || null;
    const rawVramGb = miniBackendRuntimeState?.vramGb ?? aioDeviceInfo?.vram_gb;
    const validVramGb =
      typeof rawVramGb === 'number' && Number.isFinite(rawVramGb) && rawVramGb > 0
        ? rawVramGb
        : null;
    if (!gpuName && !effectiveActiveProfile) return null;
    if (gpuName) {
      return validVramGb !== null ? `${gpuName} (${validVramGb} GB VRAM)` : gpuName;
    }
    if (effectiveActiveProfile && effectiveActiveProfile !== 'cpu') {
      const label = formatRuntimeProfileLabel(effectiveActiveProfile);
      return miniBackendRuntimeState?.source === 'no-runtime-installed'
        ? t('dashboard.footer.runtime.recommendedProfile', { profile: label })
        : label;
    }
    return effectiveActiveProfile === 'cpu'
      ? 'CPU'
      : formatRuntimeProfileLabel(effectiveActiveProfile);
  })();

  const hasFallback =
    miniBackendRuntimeState?.status === 'fallback' ||
    (miniBackendRuntimeState !== null &&
      miniBackendRuntimeState !== undefined &&
      effectiveActiveProfile !== null &&
      miniBackendRuntimeState.requestedProfile !== effectiveActiveProfile);
  const cpuWithGpuAvailable =
    effectiveActiveProfile === 'cpu' && aioDeviceInfo?.has_gpu === true;

  const runtimeBadge = ((): RuntimeBadgeInfo | null => {
    if (!miniBackendRuntimeState) return null;
    const s = miniBackendRuntimeState.status;
    const activeProfile = effectiveActiveProfile ?? miniBackendRuntimeState.activeProfile;
    const mixedDetail =
      effectiveFallbackReason && miniBackendRuntimeState.statusMessage
        ? normalizeMessage(miniBackendRuntimeState.statusMessage)
        : '';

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
          effectiveFallbackReason ||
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
              requested: formatRuntimeProfileCompactLabel(miniBackendRuntimeState.requestedProfile),
              active: formatRuntimeProfileCompactLabel(activeProfile),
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
    const label = formatRuntimeProfileCompactLabel(activeProfile);
    if (activeProfile === 'cpu') {
      return {
        label,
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
    if (isKnownRuntimeProfile(activeProfile)) {
      const meta = ACTIVE_PROFILE_BADGE_META[activeProfile];
      return {
        label,
        tone: meta.tone,
        title: t(meta.titleKey),
        detail: mixedDetail || t(meta.detailKey),
        icon: meta.icon,
      };
    }
    return {
      label,
      tone: 'cpu',
      title: t('dashboard.footer.runtime.unknown.title', { profile: label }),
      detail: mixedDetail || t('dashboard.footer.runtime.unknown.detail', { profile: label }),
      icon: Cpu,
    };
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
    effectiveFallbackReason,
    hasFallback,
    runtimeBadge,
    showConfigCta,
  };
}
