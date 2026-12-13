import { test } from "vitest";
import assert from "node:assert/strict";

import {
  buildRuntimeBannerToast,
  getRuntimeEngineUpdateDismissKey,
  isConfirmedWindowsPlatform,
  resolveRuntimeEngineUpdate,
} from "./runtime-banner-state.ts";
import type { DesktopMiniBackendRuntimeState } from "../../types";

const createRuntimeState = (
  patch: Partial<DesktopMiniBackendRuntimeState>,
): DesktopMiniBackendRuntimeState => ({
  status: "idle",
  statusMessage: null,
  downloadCacheDir: null,
  requestedProfile: "cpu",
  activeProfile: "cpu",
  source: "bundled-core",
  runtimeArtifactsUrl: null,
  runtimeManifestUrl: null,
  runtimeArchiveUrl: null,
  installDir: null,
  version: null,
  lastError: null,
  attempt: 0,
  maxAttempts: 0,
  exitCode: null,
  lastStderr: null,
  crashLogPath: null,
  progress: null,
  updatedAt: Date.now(),
  gpuName: null,
  vramGb: null,
  ...patch,
});

test("buildRuntimeBannerToast suppresses fallback banners", () => {
  const toast = buildRuntimeBannerToast(
    createRuntimeState({
      status: "fallback",
      requestedProfile: "nvidia-cuda-legacy",
      activeProfile: "cpu",
      lastError: "onnx_cuda_legacy_provider_unavailable",
    }),
    false,
  );

  assert.equal(toast, null);
});

test("buildRuntimeBannerToast surfaces severe GPU fallbacks", () => {
  const cases = [
    ["gpu_native_crash_to_cpu", "runtime.fallback.nativeCrash"],
    ["cuda_arch_unsupported_to_cpu", "runtime.fallback.archUnsupported"],
    ["gpu_runtime_probe_failed_to_cpu", "runtime.fallback.probeFailed"],
  ] as const;

  for (const [reason, key] of cases) {
    const toast = buildRuntimeBannerToast(
      createRuntimeState({
        status: "fallback",
        requestedProfile: "nvidia-cuda",
        activeProfile: "cpu",
        lastError: reason,
        statusMessage: `${reason} message`,
        crashLogPath: "C:/Users/koma/crash.log",
      }),
      false,
    );

    assert.equal(toast?.title, "Switched to CPU mode");
    assert.equal(toast?.titleKey, "runtime.fallback.title");
    assert.equal(toast?.descriptionKey, key);
    assert.match(toast?.description ?? "", /Post-mortem: C:\/Users\/koma\/crash\.log/);

    const localized = buildRuntimeBannerToast(
      createRuntimeState({
        status: "fallback",
        requestedProfile: "nvidia-cuda",
        activeProfile: "cpu",
        lastError: reason,
        crashLogPath: "C:/Users/koma/crash.log",
      }),
      false,
      (translationKey) => `[${translationKey}]`,
    );

    assert.equal(localized?.title, "[runtime.fallback.title]");
    assert.equal(localized?.description, `[${key}] Post-mortem: C:/Users/koma/crash.log`);
  }
});

test("buildRuntimeBannerToast offers engine update or DirectML recovery", () => {
  const engineUpdate = {
    profile: "nvidia-cuda",
    installedEngineAbi: "v1",
    installedEngineVersion: "1.0.0",
    availableEngineAbi: "v1",
    availableEngineVersion: "1.1.0",
    downloadSizeBytes: 1_500_000_000,
    abiBreaking: false,
  };
  const fallback = {
    status: "fallback" as const,
    requestedProfile: "nvidia-cuda",
    activeProfile: "cpu",
    lastError: "nvidia_driver_too_old_to_cpu",
  };

  const withUpdate = buildRuntimeBannerToast(
    createRuntimeState({ ...fallback, engineUpdate }),
    false,
    undefined,
    "Win32",
    { directmlAvailable: true, installEnabled: true },
  );
  assert.deepEqual(withUpdate?.action, {
    kind: "update-engine",
    profile: "nvidia-cuda",
    labelKey: "runtime.engineUpdate.updateNow",
  });
  assert.equal(withUpdate?.descriptionKey, "runtime.fallback.driverTooOld");

  const withoutUpdate = buildRuntimeBannerToast(
    createRuntimeState(fallback),
    false,
    undefined,
    "Win32",
    { directmlAvailable: true, installEnabled: true },
  );
  assert.deepEqual(withoutUpdate?.action, {
    kind: "switch-directml",
    profile: "windows-directml",
    labelKey: "runtime.fallback.switchDirectml",
  });

  // DirectML missing or install disabled -> no impossible action even on Windows
  assert.equal(
    buildRuntimeBannerToast(createRuntimeState(fallback), false, undefined, "Win32", {
      directmlAvailable: false,
      installEnabled: true,
    })?.action,
    undefined,
  );
  assert.equal(
    buildRuntimeBannerToast(createRuntimeState(fallback), false, undefined, "Win32", {
      directmlAvailable: true,
      installEnabled: false,
    })?.action,
    undefined,
  );
  assert.equal(
    buildRuntimeBannerToast(createRuntimeState(fallback), false, undefined, "Win32")?.action,
    undefined,
  );

  // Darwin contains substring "win" and must NEVER be treated as Windows
  assert.equal(isConfirmedWindowsPlatform("Win32"), true);
  assert.equal(isConfirmedWindowsPlatform("Windows"), true);
  assert.equal(isConfirmedWindowsPlatform("Darwin"), false);
  assert.equal(isConfirmedWindowsPlatform("MacIntel"), false);
  assert.equal(isConfirmedWindowsPlatform("Linux"), false);
  assert.equal(isConfirmedWindowsPlatform("Linux x86_64"), false);

  assert.equal(
    buildRuntimeBannerToast(createRuntimeState(fallback), false, undefined, "Darwin", {
      directmlAvailable: true,
      installEnabled: true,
    })?.action,
    undefined,
  );
  assert.equal(
    buildRuntimeBannerToast(createRuntimeState(fallback), false, undefined, "Linux", {
      directmlAvailable: true,
      installEnabled: true,
    })?.action,
    undefined,
  );
});

test("buildRuntimeBannerToast keeps hard runtime errors visible", () => {
  const toast = buildRuntimeBannerToast(
    createRuntimeState({
      status: "error",
      lastError: "spawn failed",
    }),
    false,
  );

  assert.deepEqual(toast, {
    title: "Runtime startup failed",
    description: "spawn failed",
  });
});

const ALL_RUNTIME_STATUSES: DesktopMiniBackendRuntimeState["status"][] = [
  "idle",
  "resolving",
  "checking",
  "downloading",
  "verifying",
  "extracting",
  "ready",
  "fallback",
  "starting",
  "error",
  "crashed",
  "stopped",
];

test("only a settled runtime may announce that it is ready", () => {
  const notices = ALL_RUNTIME_STATUSES.map((status) =>
    buildRuntimeBannerToast(
      createRuntimeState({ status, source: "downloaded-runtime" }),
      true,
    )?.title,
  );

  assert.deepEqual(
    ALL_RUNTIME_STATUSES.filter((_, index) => notices[index] === "Runtime ready"),
    ["ready"],
  );
});

test("a deliberate stop raises no banner", () => {
  const toast = buildRuntimeBannerToast(
    createRuntimeState({
      status: "stopped",
      statusMessage: "Local backend stopped.",
      attempt: 0,
      maxAttempts: 5,
    }),
    false,
  );

  assert.equal(toast, null);
});

test("buildRuntimeBannerToast reports a crash with its attempt and post-mortem", () => {
  const toast = buildRuntimeBannerToast(
    createRuntimeState({
      status: "crashed",
      statusMessage: null,
      attempt: 2,
      maxAttempts: 5,
      crashLogPath: "C:/Users/koma/Logs/mini-backend-crash.log",
    }),
    false,
  );

  assert.deepEqual(toast, {
    title: "Local backend stopped",
    description:
      "The local AI backend stopped unexpectedly (attempt 2 of 5). " +
      "Post-mortem: C:/Users/koma/Logs/mini-backend-crash.log",
  });
});

test("buildRuntimeBannerToast prefers the shell crash message when present", () => {
  const toast = buildRuntimeBannerToast(
    createRuntimeState({
      status: "crashed",
      statusMessage: "Local backend exited unexpectedly (code -1); automatic recovery stopped.",
      attempt: 3,
      maxAttempts: 5,
    }),
    false,
  );

  assert.equal(toast?.description, "Local backend exited unexpectedly (code -1); automatic recovery stopped.");
});

test("buildRuntimeBannerToast stays silent while a restart is in flight", () => {
  assert.equal(
    buildRuntimeBannerToast(createRuntimeState({ status: "starting", source: "downloaded-runtime" }), true),
    null,
  );
});

test("resolveRuntimeEngineUpdate returns info on ready/idle/fallback and suppresses during install/error/crashed", () => {
  const engineUpdate = {
    profile: "nvidia-cuda",
    installedEngineAbi: "v1",
    installedEngineVersion: "1.0.0",
    availableEngineAbi: "v1",
    availableEngineVersion: "1.1.0",
    downloadSizeBytes: 1_500_000_000,
    abiBreaking: false,
  };

  assert.equal(resolveRuntimeEngineUpdate(null), null);
  assert.equal(resolveRuntimeEngineUpdate(createRuntimeState({ status: "ready", engineUpdate: null })), null);

  for (const status of ["ready", "idle", "fallback", "starting", "stopped"] as const) {
    assert.deepEqual(
      resolveRuntimeEngineUpdate(createRuntimeState({ status, engineUpdate })),
      engineUpdate,
    );
  }

  for (const status of [
    "resolving",
    "checking",
    "downloading",
    "verifying",
    "extracting",
    "error",
    "crashed",
  ] as const) {
    assert.equal(
      resolveRuntimeEngineUpdate(createRuntimeState({ status, engineUpdate })),
      null,
    );
  }

  assert.equal(
    getRuntimeEngineUpdateDismissKey(engineUpdate),
    "engine-update::nvidia-cuda::v1-1.1.0",
  );
});
