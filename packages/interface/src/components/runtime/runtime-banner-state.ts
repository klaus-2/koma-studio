import type { TranslateFn } from "../../i18n";
import type { TranslationKey } from "../../i18n/messages";
import type {
  DesktopMiniBackendEngineUpdateInfo,
  DesktopMiniBackendRuntimeState,
} from "../../types";

export const IN_PROGRESS_RUNTIME_STATUSES = new Set<DesktopMiniBackendRuntimeState["status"]>([
  "resolving",
  "checking",
  "downloading",
  "verifying",
  "extracting",
]);

export interface RuntimeBannerAction {
  kind: "update-engine" | "switch-directml";
  profile: string;
  labelKey: TranslationKey;
}

export interface RuntimeBannerToast {
  title: string;
  description: string;
  titleKey?: TranslationKey;
  descriptionKey?: TranslationKey;
  crashLogPath?: string | null;
  action?: RuntimeBannerAction;
}

const VISIBLE_FALLBACK_REASONS = new Set<string>([
  "gpu_native_crash_to_cpu",
  "cuda_arch_unsupported_to_cpu",
  "gpu_runtime_probe_failed_to_cpu",
  "nvidia_driver_too_old_to_cpu",
]);

const FALLBACK_DESCRIPTION_KEYS: Record<string, TranslationKey> = {
  gpu_native_crash_to_cpu: "runtime.fallback.nativeCrash",
  cuda_arch_unsupported_to_cpu: "runtime.fallback.archUnsupported",
  gpu_runtime_probe_failed_to_cpu: "runtime.fallback.probeFailed",
  nvidia_driver_too_old_to_cpu: "runtime.fallback.driverTooOld",
};

export const localizeRuntimeBannerToast = (
  banner: RuntimeBannerToast,
  t: TranslateFn,
): RuntimeBannerToast => {
  if (!banner.titleKey && !banner.descriptionKey) {
    return banner;
  }
  const localizedDescription = banner.descriptionKey ? t(banner.descriptionKey) : banner.description;
  return {
    ...banner,
    title: banner.titleKey ? t(banner.titleKey) : banner.title,
    description: banner.crashLogPath
      ? `${localizedDescription} Post-mortem: ${banner.crashLogPath}`
      : localizedDescription,
  };
};

export const resolveRuntimeEngineUpdate = (
  runtimeState: DesktopMiniBackendRuntimeState | null,
): DesktopMiniBackendEngineUpdateInfo | null => {
  if (!runtimeState?.engineUpdate) {
    return null;
  }
  if (
    IN_PROGRESS_RUNTIME_STATUSES.has(runtimeState.status) ||
    runtimeState.status === "error" ||
    runtimeState.status === "crashed"
  ) {
    return null;
  }
  return runtimeState.engineUpdate;
};

export const getRuntimeEngineUpdateDismissKey = (
  update: DesktopMiniBackendEngineUpdateInfo,
): string =>
  `engine-update::${update.profile}::${update.availableEngineAbi}-${update.availableEngineVersion}`;

export interface RuntimeBannerRecoveryOptions {
  directmlAvailable?: boolean;
  installEnabled?: boolean;
}

const CONFIRMED_WINDOWS_PLATFORMS = new Set<string>(["win32", "win64", "windows"]);

export const isConfirmedWindowsPlatform = (platform: string | null | undefined): boolean => {
  if (typeof platform !== "string") {
    return false;
  }
  return CONFIRMED_WINDOWS_PLATFORMS.has(platform.trim().toLowerCase());
};

export const buildRuntimeBannerToast = (
  runtimeState: DesktopMiniBackendRuntimeState | null,
  showReadyNotice: boolean,
  t?: TranslateFn,
  platform: string = "",
  recoveryOptions: RuntimeBannerRecoveryOptions = {},
): RuntimeBannerToast | null => {
  if (!runtimeState) {
    return null;
  }

  if (runtimeState.status === "fallback") {
    const reason = runtimeState.lastError;
    if (reason && VISIBLE_FALLBACK_REASONS.has(reason)) {
      const descriptionKey = FALLBACK_DESCRIPTION_KEYS[reason];
      const summary = runtimeState.statusMessage?.trim()
        ? runtimeState.statusMessage.trim()
        : "KŌMA switched automatically to CPU mode.";
      const withLog = runtimeState.crashLogPath
        ? `${summary} Post-mortem: ${runtimeState.crashLogPath}`
        : summary;
      const engineUpdate = resolveRuntimeEngineUpdate(runtimeState);
      let action: RuntimeBannerAction | undefined;
      if (engineUpdate) {
        action = {
          kind: "update-engine",
          profile: engineUpdate.profile,
          labelKey: "runtime.engineUpdate.updateNow",
        };
      } else if (
        isConfirmedWindowsPlatform(platform)
        && recoveryOptions.directmlAvailable === true
        && recoveryOptions.installEnabled === true
        && runtimeState.requestedProfile.startsWith("nvidia-")
      ) {
        action = {
          kind: "switch-directml",
          profile: "windows-directml",
          labelKey: "runtime.fallback.switchDirectml",
        };
      }
      const banner: RuntimeBannerToast = {
        title: "Switched to CPU mode",
        description: withLog,
        titleKey: "runtime.fallback.title",
        descriptionKey,
        crashLogPath: runtimeState.crashLogPath,
        action,
      };
      return t ? localizeRuntimeBannerToast(banner, t) : banner;
    }
    return null;
  }

  if (runtimeState.status === "crashed") {
    const summary =
      runtimeState.statusMessage ??
      (runtimeState.maxAttempts > 0
        ? `The local AI backend stopped unexpectedly (attempt ${runtimeState.attempt} of ${runtimeState.maxAttempts}).`
        : "The local AI backend stopped unexpectedly.");
    return {
      title: "Local backend stopped",
      description: runtimeState.crashLogPath
        ? `${summary} Post-mortem: ${runtimeState.crashLogPath}`
        : summary,
    };
  }

  if (runtimeState.status === "error") {
    return {
      title: "Runtime startup failed",
      description: runtimeState.statusMessage ?? runtimeState.lastError ?? "Mini backend startup failed.",
    };
  }

  if (
    showReadyNotice &&
    runtimeState.status === "ready" &&
    runtimeState.source === "downloaded-runtime"
  ) {
    return {
      title: "Runtime ready",
      description: `${runtimeState.activeProfile} runtime installed and ready to use.`,
    };
  }

  return null;
};
