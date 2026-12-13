import { useEffect, useMemo, useRef, useState } from "react";

import { desktopBridge } from "@/lib/desktop-bridge";
import type { TranslateFn } from "../../i18n";
import type { DesktopMiniBackendRuntimeState } from "../../types";
import {
  IN_PROGRESS_RUNTIME_STATUSES,
  buildRuntimeBannerToast,
  getRuntimeEngineUpdateDismissKey,
  isConfirmedWindowsPlatform,
  resolveRuntimeEngineUpdate,
} from "./runtime-banner-state";
import { formatRuntimeProfileCompactLabel } from "./runtime-profile-selection";

const RUNTIME_TOAST_DISMISS_STORAGE_KEY = "koma-runtime-toast-dismiss-v1";
const ENGINE_UPDATE_DISMISS_STORAGE_KEY = "koma-runtime-engine-update-dismiss-v1";

export const formatRuntimeArtifactBytes = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }

  return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
};

export const formatRuntimeSpeed = (value: number): string =>
  `${formatRuntimeArtifactBytes(Math.max(0, value))}/s`;

const buildProgressTitle = (state: DesktopMiniBackendRuntimeState): string => {
  switch (state.status) {
    case "resolving":
      return "Preparing local runtime";
    case "checking":
      return "Checking runtime package";
    case "downloading":
      return `Downloading ${formatRuntimeProfileCompactLabel(state.requestedProfile)} runtime`;
    case "verifying":
      return "Verifying runtime package";
    case "extracting":
      return `Installing ${formatRuntimeProfileCompactLabel(state.requestedProfile)} runtime`;
    default:
      return "Preparing local runtime";
  }
};

export const useRuntimeStartupToast = (t: TranslateFn) => {
  const [runtimeState, setRuntimeState] = useState<DesktopMiniBackendRuntimeState | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState<string | null>(null);
  const [dismissedEngineUpdateKey, setDismissedEngineUpdateKey] = useState<string | null>(null);
  const [engineUpdateStarting, setEngineUpdateStarting] = useState(false);
  const [showReadyNotice, setShowReadyNotice] = useState(false);
  const [directmlAvailable, setDirectmlAvailable] = useState(false);
  const previousStateRef = useRef<DesktopMiniBackendRuntimeState | null>(null);

  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  const runtimeConfig = desktopBridge.desktop?.getRuntimeConfig?.() ?? null;
  const installEnabled = Boolean(
    runtimeConfig?.appPackaged &&
      runtimeConfig.runtimeArtifactsUrl &&
      desktopBridge.desktop?.installMiniBackendRuntimeProfile,
  );

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    try {
      const storedValue = window.localStorage.getItem(RUNTIME_TOAST_DISMISS_STORAGE_KEY);
      if (storedValue) {
        setDismissedNoticeKey(storedValue);
      }
      const storedEngineDismiss = window.localStorage.getItem(ENGINE_UPDATE_DISMISS_STORAGE_KEY);
      if (storedEngineDismiss) {
        setDismissedEngineUpdateKey(storedEngineDismiss);
      }
    } catch {
      return;
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const listener = (nextState: DesktopMiniBackendRuntimeState) => {
      if (!disposed) {
        setRuntimeState(nextState);
      }
    };

    void desktopBridge.desktop?.getMiniBackendRuntimeState?.().then((state) => {
      if (!disposed) {
        setRuntimeState(state ?? null);
      }
    }).catch(() => {
      if (!disposed) {
        setRuntimeState(null);
      }
    });

    desktopBridge.desktop?.onMiniBackendRuntimeState?.(listener);
    return () => {
      disposed = true;
      desktopBridge.desktop?.offMiniBackendRuntimeState?.(listener);
    };
  }, []);

  useEffect(() => {
    const previousState = previousStateRef.current;
    if (
      previousState &&
      IN_PROGRESS_RUNTIME_STATUSES.has(previousState.status) &&
      runtimeState?.status === "ready" &&
      runtimeState.source === "downloaded-runtime"
    ) {
      setShowReadyNotice(true);
    }

    if (runtimeState?.status !== "ready") {
      setShowReadyNotice(false);
    }

    if (
      (runtimeState && IN_PROGRESS_RUNTIME_STATUSES.has(runtimeState.status)) ||
      !runtimeState?.engineUpdate
    ) {
      setEngineUpdateStarting(false);
    }

    previousStateRef.current = runtimeState;
  }, [runtimeState]);

  useEffect(() => {
    if (!showReadyNotice) {
      return;
    }

    const timer = window.setTimeout(() => {
      setShowReadyNotice(false);
    }, 5000);

    return () => {
      window.clearTimeout(timer);
    };
  }, [showReadyNotice]);

  useEffect(() => {
    if (
      runtimeState?.status !== "fallback" ||
      !installEnabled ||
      !isConfirmedWindowsPlatform(platform) ||
      !desktopBridge.desktop?.listMiniBackendRuntimeArtifacts
    ) {
      setDirectmlAvailable(false);
      return;
    }

    let cancelled = false;
    void desktopBridge.desktop
      .listMiniBackendRuntimeArtifacts()
      .then((options) => {
        if (!cancelled) {
          setDirectmlAvailable(options.some((entry) => entry.profile === "windows-directml"));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDirectmlAvailable(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [installEnabled, platform, runtimeState?.status]);

  const runtimeUpdatedAt = runtimeState?.updatedAt ?? null;
  const shouldHideForDismiss =
    dismissedAt !== null && runtimeUpdatedAt !== null && dismissedAt >= runtimeUpdatedAt;

  const progressToast = useMemo(() => {
    if (!runtimeState || !IN_PROGRESS_RUNTIME_STATUSES.has(runtimeState.status)) {
      return null;
    }

    const transferred = runtimeState.progress?.transferredBytes ?? 0;
    const total = runtimeState.progress?.totalBytes ?? transferred;
    const percent = total > 0
      ? Math.max(0, Math.min(100, (transferred / total) * 100))
      : Math.max(0, Math.min(100, runtimeState.progress?.percent ?? 0));
    const indeterminate =
      (runtimeState.status === "resolving" || runtimeState.status === "checking") &&
      total === 0;
    const description = indeterminate && !runtimeState.statusMessage
      ? "Starting local runtime — the first start may take a few minutes."
      : runtimeState.statusMessage ?? "Preparing local runtime.";

    return {
      title: buildProgressTitle(runtimeState),
      description,
      indeterminate,
      percent,
      transferred,
      total,
      speed: runtimeState.progress?.speedBytesPerSecond ?? 0,
      attempt: runtimeState.attempt,
      maxAttempts: runtimeState.maxAttempts,
    };
  }, [runtimeState]);

  const bannerToast = useMemo(() => {
    const banner = buildRuntimeBannerToast(runtimeState, showReadyNotice, t, platform, {
      directmlAvailable,
      installEnabled,
    });
    if (!banner) {
      return null;
    }

    if (banner.title === "Runtime ready" && runtimeState) {
      return {
        ...banner,
        description: `${formatRuntimeProfileCompactLabel(runtimeState.activeProfile)} runtime installed and ready to use.`,
      };
    }

    return banner;
  }, [directmlAvailable, installEnabled, platform, runtimeState, showReadyNotice, t]);

  const persistentDismissKey = useMemo(() => {
    if (!runtimeState) {
      return null;
    }

    if (runtimeState.status !== "error" && runtimeState.status !== "fallback") {
      return null;
    }

    return [
      runtimeState.status,
      runtimeState.requestedProfile,
      runtimeState.activeProfile,
      runtimeState.statusMessage ?? "",
      runtimeState.lastError ?? "",
    ].join("::");
  }, [runtimeState]);

  const engineUpdate = useMemo(() => resolveRuntimeEngineUpdate(runtimeState), [runtimeState]);
  const engineUpdateDismissKey = useMemo(
    () => (engineUpdate ? getRuntimeEngineUpdateDismissKey(engineUpdate) : null),
    [engineUpdate],
  );
  const showEngineUpdateBanner =
    engineUpdate !== null &&
    engineUpdateDismissKey !== null &&
    dismissedEngineUpdateKey !== engineUpdateDismissKey;
  const showBannerToast =
    bannerToast !== null &&
    !shouldHideForDismiss &&
    !(persistentDismissKey && dismissedNoticeKey === persistentDismissKey);

  const engineUpdateDescription = engineUpdate
    ? t(
        engineUpdate.abiBreaking
          ? "runtime.engineUpdate.abiBreakingDescription"
          : "runtime.engineUpdate.description",
        {
          profile: formatRuntimeProfileCompactLabel(engineUpdate.profile),
          available: `${engineUpdate.availableEngineAbi}-${engineUpdate.availableEngineVersion}`,
          current: `${engineUpdate.installedEngineAbi}-${engineUpdate.installedEngineVersion}`,
          size: formatRuntimeArtifactBytes(engineUpdate.downloadSizeBytes),
        },
      )
    : "";

  const dismissEngineUpdate = (): void => {
    if (!engineUpdateDismissKey) {
      return;
    }
    setDismissedEngineUpdateKey(engineUpdateDismissKey);
    try {
      window.localStorage.setItem(ENGINE_UPDATE_DISMISS_STORAGE_KEY, engineUpdateDismissKey);
    } catch {
      return;
    }
  };

  const startEngineUpdate = (): void => {
    if (!engineUpdate || engineUpdateStarting) {
      return;
    }
    setEngineUpdateStarting(true);
    void desktopBridge.desktop
      ?.installMiniBackendRuntimeProfile?.(engineUpdate.profile)
      .catch(() => {
        setEngineUpdateStarting(false);
      });
  };

  const dismissBannerToast = (): void => {
    if (persistentDismissKey) {
      setDismissedNoticeKey(persistentDismissKey);
      try {
        window.localStorage.setItem(RUNTIME_TOAST_DISMISS_STORAGE_KEY, persistentDismissKey);
      } catch {
        return;
      }
      return;
    }
    setDismissedAt(Date.now());
  };

  const triggerBannerAction = (): void => {
    const action = bannerToast?.action;
    if (!action || engineUpdateStarting) {
      return;
    }
    setEngineUpdateStarting(true);
    void desktopBridge.desktop
      ?.installMiniBackendRuntimeProfile?.(action.profile)
      .catch(() => {
        setEngineUpdateStarting(false);
      });
  };

  return {
    hasDesktop: Boolean(desktopBridge.desktop),
    runtimeState,
    progressToast,
    bannerToast,
    showBannerToast,
    engineUpdate,
    showEngineUpdateBanner,
    engineUpdateDescription,
    engineUpdateStarting,
    dismissEngineUpdate,
    startEngineUpdate,
    dismissBannerToast,
    triggerBannerAction,
  };
};
