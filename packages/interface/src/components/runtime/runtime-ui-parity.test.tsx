// @vitest-environment jsdom

import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopModelsApi, IDesktopBridge } from "@shared/desktop-api";

import { setDesktopBridgeProvider } from "@/lib/desktop-bridge";
import { createDesktopBridgeStub } from "@/testing/desktop-bridge-stub";
import { I18nProvider } from "@/i18n";
import type {
  DesktopMiniBackendRuntimeArtifactOption,
  DesktopMiniBackendRuntimeState,
} from "@/types";
import { formatRuntimeProfileLabel } from "./runtime-profile-selection";
import { RuntimeProfileSectionClassic } from "./RuntimeProfileSectionClassic";
import { RuntimeProfileSectionNoir } from "./noir/RuntimeProfileSectionNoir";
import { RuntimeStartupToastClassic } from "./RuntimeStartupToastClassic";
import { RuntimeStartupToastNoir } from "./noir/RuntimeStartupToastNoir";

const MODELS_STUB: DesktopModelsApi = {
  listInstalled: async () => [],
  getDiskSpace: async () => ({ freeBytes: 1024 ** 3, totalBytes: 1024 ** 3, path: "mock" }),
  checkUpdates: async () => [],
  download: async () => ({ queued: true, queueLength: 1 }),
  importOnnx: async () => {
    throw new Error("not used");
  },
  cancel: async () => undefined,
  cancelAll: async () => undefined,
  uninstall: async () => undefined,
  listActive: async () => ({ known: false }),
  on: () => Promise.resolve(true),
  off: () => undefined,
};

const FALLBACK_DRIVER_STATE: DesktopMiniBackendRuntimeState = {
  status: "fallback",
  statusMessage: "NVIDIA driver too old",
  requestedProfile: "nvidia-cuda",
  activeProfile: "cpu",
  source: "downloaded-runtime",
  runtimeArtifactsUrl: "https://releases.example.com/runtime",
  runtimeManifestUrl: null,
  runtimeArchiveUrl: null,
  installDir: null,
  downloadCacheDir: null,
  version: "engine-v1-1.1.0",
  lastError: "nvidia_driver_too_old_to_cpu",
  attempt: 1,
  maxAttempts: 1,
  exitCode: null,
  lastStderr: null,
  crashLogPath: null,
  progress: null,
  updatedAt: Date.now(),
  gpuName: null,
  vramGb: null,
};

const makeDesktopBridge = (overrides: Partial<IDesktopBridge>): IDesktopBridge => ({
  ...createDesktopBridgeStub(MODELS_STUB),
  getRuntimeConfig: () => ({
    authApiUrl: "https://auth.example",
    localApiUrl: "http://127.0.0.1:8000",
    runtimeArtifactsUrl: "https://releases.example.com/runtime",
    appPackaged: true,
  }),
  getMiniBackendRuntimeState: vi.fn().mockResolvedValue(FALLBACK_DRIVER_STATE),
  onMiniBackendRuntimeState: vi.fn(),
  offMiniBackendRuntimeState: vi.fn(),
  installMiniBackendRuntimeProfile: vi.fn().mockResolvedValue({ ok: true, profile: "windows-directml", reason: null }),
  ...overrides,
});

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "platform");

const setNavigatorPlatform = (platform: string): void => {
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
};

class StubIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin: string = "";
  readonly thresholds: ReadonlyArray<number> = [];
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

beforeEach(() => {
  window.localStorage.clear();
  setDesktopBridgeProvider({ desktop: null });
  if (typeof globalThis.IntersectionObserver === "undefined") {
    globalThis.IntersectionObserver = StubIntersectionObserver;
  }
});

afterEach(() => {
  if (originalPlatformDescriptor) {
    Object.defineProperty(window.navigator, "platform", originalPlatformDescriptor);
  }
});

describe.each([
  ["classic", RuntimeProfileSectionClassic],
  ["noir", RuntimeProfileSectionNoir],
])("RuntimeProfileSection parity (%s)", (_theme, Section) => {
  it("distinguishes recommended, installed, and active profiles and disables recommended action on empty list", () => {
    const artifacts: DesktopMiniBackendRuntimeArtifactOption[] = [
      { profile: "windows-directml", version: "1.1.0", size: 500_000_000, installed: false, recommended: true },
      { profile: "nvidia-cuda", version: "1.1.0", size: 1_500_000_000, installed: true, recommended: false },
    ];

    const { unmount } = render(
      <I18nProvider>
        <Section
          runtimeState={FALLBACK_DRIVER_STATE}
          recommendedProfile="windows-directml"
          runtimeArtifactsAvailable
          runtimeArtifactsAvailabilityLabel="Packaged app with runtime artifacts available"
          runtimeInstallBusy={false}
          runtimeInstallInProgress={false}
          runtimeInstallMode={null}
          runtimeInstallButtonLabel="Install selected profile"
          runtimeInstallFeedback={null}
          runtimeInstallError={null}
          manualArtifacts={artifacts}
          selectedManualProfile="windows-directml"
          onSelectedManualProfileChange={vi.fn()}
          onUseRecommendedProfile={vi.fn()}
          onInstallSelected={vi.fn()}
          formatRuntimeProfileLabel={formatRuntimeProfileLabel}
        />
      </I18nProvider>,
    );

    expect(screen.getAllByText(/Windows DirectML/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/NVIDIA CUDA/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/CPU/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/nvidia_driver_too_old_to_cpu/)).toBeTruthy();
    unmount();

    render(
      <I18nProvider>
        <Section
          runtimeState={FALLBACK_DRIVER_STATE}
          recommendedProfile=""
          runtimeArtifactsAvailable
          runtimeArtifactsAvailabilityLabel="Packaged app with runtime artifacts available"
          runtimeInstallBusy={false}
          runtimeInstallInProgress={false}
          runtimeInstallMode={null}
          runtimeInstallButtonLabel="Install selected profile"
          runtimeInstallFeedback={null}
          runtimeInstallError={null}
          manualArtifacts={[]}
          selectedManualProfile=""
          onSelectedManualProfileChange={vi.fn()}
          onUseRecommendedProfile={vi.fn()}
          onInstallSelected={vi.fn()}
          formatRuntimeProfileLabel={formatRuntimeProfileLabel}
        />
      </I18nProvider>,
    );

    const recButton = screen.getByRole("button", { name: /Use recommended profile/i });
    expect((recButton as HTMLButtonElement).disabled).toBe(true);
  });
});

describe.each([
  ["classic", RuntimeStartupToastClassic],
  ["noir", RuntimeStartupToastNoir],
])("RuntimeStartupToast parity (%s)", (_theme, Toast) => {
  it("shows DirectML recovery on Windows when DirectML artifact is available, and hides it on Darwin or when absent", async () => {
    setNavigatorPlatform("Win32");
    setDesktopBridgeProvider({
      desktop: makeDesktopBridge({
        listMiniBackendRuntimeArtifacts: vi.fn().mockResolvedValue([
          { profile: "windows-directml", version: "1.1.0", size: 500_000_000, installed: false, recommended: true },
        ]),
      }),
    });

    const first = render(
      <I18nProvider>
        <Toast />
      </I18nProvider>,
    );
    expect(await screen.findByRole("button", { name: "Switch to DirectML (GPU)" })).toBeTruthy();
    first.unmount();

    setNavigatorPlatform("Darwin");
    setDesktopBridgeProvider({
      desktop: makeDesktopBridge({
        listMiniBackendRuntimeArtifacts: vi.fn().mockResolvedValue([
          { profile: "windows-directml", version: "1.1.0", size: 500_000_000, installed: false, recommended: true },
        ]),
      }),
    });

    const second = render(
      <I18nProvider>
        <Toast />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText("Switched to CPU mode")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Switch to DirectML (GPU)" })).toBeNull();
    second.unmount();

    setNavigatorPlatform("Win32");
    setDesktopBridgeProvider({
      desktop: makeDesktopBridge({
        listMiniBackendRuntimeArtifacts: vi.fn().mockResolvedValue([
          { profile: "cpu", version: "1.1.0", size: 300_000_000, installed: true, recommended: false },
        ]),
      }),
    });

    render(
      <I18nProvider>
        <Toast />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText("Switched to CPU mode")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Switch to DirectML (GPU)" })).toBeNull();
  });
});
