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

export interface RuntimeBannerToast {
  title: string;
  description: string;
}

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

export const buildRuntimeBannerToast = (
  runtimeState: DesktopMiniBackendRuntimeState | null,
  showReadyNotice: boolean,
): RuntimeBannerToast | null => {
  if (!runtimeState) {
    return null;
  }

  if (runtimeState.status === "fallback") {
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
