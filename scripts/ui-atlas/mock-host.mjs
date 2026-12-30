import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads the current KŌMA Studio version from tauri.conf.json so captured UI
 * screenshots always reflect the active repository version.
 */
export function readRepoVersion(repoRoot) {
  try {
    const raw = fs.readFileSync(
      path.join(repoRoot, "apps/tauri/src-tauri/tauri.conf.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // fallback below
  }
  return "1.9.1";
}

/**
 * Realistic in-memory desktop bridge handler for headless UI Atlas capture.
 * Avoids requiring the Python sidecar or real filesystem dialogs while keeping
 * every desktop-only UI control (Model Vault storage folder, Updater, Runtime
 * profiles, Disk Space) visible and authentic.
 */
export function createAtlasMockHost({ repoRoot }) {
  const version = readRepoVersion(repoRoot);
  const nowIso = new Date().toISOString();

  const installedModels = [
    {
      modelId: "font_rtdetr_v2",
      version: "1.0.0",
      installedAt: nowIso,
      checksumSHA256: "atlas-mock-rtdetr",
      status: "installed",
      origin: "download",
      modelDir: "D:\\KOMA-Studio\\models\\font_rtdetr_v2",
      manifestPath: "D:\\KOMA-Studio\\models\\font_rtdetr_v2\\manifest.json",
      sizeBytes: 171_000_000,
    },
    {
      modelId: "manga_ocr",
      version: "1.0.0",
      installedAt: nowIso,
      checksumSHA256: "atlas-mock-manga-ocr",
      status: "installed",
      origin: "download",
      modelDir: "D:\\KOMA-Studio\\models\\manga_ocr",
      manifestPath: "D:\\KOMA-Studio\\models\\manga_ocr\\manifest.json",
      sizeBytes: 425_000_000,
    },
    {
      modelId: "lama_large_512px",
      version: "1.0.0",
      installedAt: nowIso,
      checksumSHA256: "atlas-mock-lama",
      status: "installed",
      origin: "download",
      modelDir: "D:\\KOMA-Studio\\models\\lama_large_512px",
      manifestPath: "D:\\KOMA-Studio\\models\\lama_large_512px\\manifest.json",
      sizeBytes: 206_000_000,
    },
    {
      modelId: "nllb-200-600m-int8",
      version: "1.0.0",
      installedAt: nowIso,
      checksumSHA256: "atlas-mock-nllb",
      status: "installed",
      origin: "download",
      modelDir: "D:\\KOMA-Studio\\models\\nllb-200-600m-int8",
      manifestPath: "D:\\KOMA-Studio\\models\\nllb-200-600m-int8\\manifest.json",
      sizeBytes: 640_000_000,
    },
  ];

  const storageConfig = {
    path: "D:\\KOMA-Studio\\models",
    defaultPath: "C:\\Users\\KomaUser\\AppData\\Local\\KOMA Studio\\models",
    isCustom: true,
  };

  const runtimeState = {
    status: "serving",
    profile: "windows-nvidia",
    version: "1.3.0",
    installed: true,
    running: true,
    ready: true,
    url: "http://127.0.0.1:43901",
    message: "Mini-backend serving on CUDA (RTX 3060 12 GB)",
    error: null,
    progress: null,
  };

  const runtimeArtifacts = [
    {
      profile: "windows-nvidia",
      version: "1.3.0",
      size: 2_450_000_000,
      installed: true,
      recommended: true,
    },
    {
      profile: "windows-directml",
      version: "1.3.0",
      size: 1_120_000_000,
      installed: false,
      recommended: false,
    },
    {
      profile: "windows-cpu",
      version: "1.3.0",
      size: 680_000_000,
      installed: false,
      recommended: false,
    },
  ];

  const updaterState = {
    status: "not-available",
    currentVersion: version,
    newVersion: null,
    channel: "stable",
    autoInstall: false,
    autoInstallSupported: true,
    checkedAt: Date.now() - 120_000,
    releaseNotes: null,
    error: null,
  };

  const handlers = new Map([
    // Runtime & updater
    ["desktop:runtime:get-mini-backend-state", () => runtimeState],
    ["desktop:runtime:list-mini-backend-artifacts", () => runtimeArtifacts],
    [
      "desktop:runtime:install-recommended-mini-backend",
      () => ({ ok: true, profile: "windows-nvidia", reason: null }),
    ],
    [
      "desktop:runtime:install-mini-backend-profile",
      () => ({ ok: true, profile: "windows-nvidia", reason: null }),
    ],
    ["desktop:runtime:reset-local-settings", () => undefined],
    ["desktop:runtime:restart-app", () => undefined],
    ["desktop:runtime:set-mini-backend-thread-override", () => ({ ok: true })],
    ["desktop:locale:get-preferences", () => ({ locale: "en" })],
    ["desktop:updater:get-state", () => updaterState],
    ["desktop:updater:check", () => updaterState],
    ["desktop:updater:download", () => undefined],
    ["desktop:updater:install", () => undefined],
    ["desktop:updater:set-auto-install", () => updaterState],
    ["desktop:updater:ack-ui-ready", () => true],
    ["desktop:check-local-backend", () => true],
    ["desktop:restart-local-backend", () => true],
    ["desktop:logging:session-log", () => undefined],
    ["desktop:open-external", () => undefined],
    ["desktop:open-community-link", () => undefined],
    ["desktop:system:reveal-path", () => ({ opened: true, path: storageConfig.path })],

    // Models
    ["desktop-models:list-installed", () => installedModels],
    [
      "desktop-models:get-disk-space",
      () => ({
        freeBytes: 186_400_000_000,
        totalBytes: 512_000_000_000,
        path: storageConfig.path,
      }),
    ],
    ["desktop-models:check-updates", () => []],
    ["desktop-models:list-active", () => []],
    ["desktop-models:get-storage-config", () => storageConfig],
    [
      "desktop-models:choose-storage-dir",
      () => ({
        cancelled: true,
        changed: false,
        config: storageConfig,
        sidecarRestarted: false,
      }),
    ],
    [
      "desktop-models:reset-storage-dir",
      () => ({
        cancelled: false,
        changed: false,
        config: storageConfig,
        sidecarRestarted: false,
      }),
    ],

    // Workspace & files
    [
      "desktop-workspace:load-autosave",
      () => ({ found: false, payload: null }),
    ],
    ["desktop-workspace:save-autosave", () => ({ saved: true })],
    ["desktop-workspace:clear-autosave", () => ({ cleared: true })],
    [
      "desktop-workspace:list-backups",
      () => ({ backups: [] }),
    ],
    [
      "desktop-workspace:export-current",
      () => ({ cancelled: true, filePath: null }),
    ],
    [
      "desktop-files:save-blob",
      () => ({ cancelled: true, filePath: null }),
    ],

    // Auth / API
    [
      "desktop:api:auth:config",
      () => ({
        ok: true,
        status: 200,
        payload: {
          captchaEnabled: false,
          emailDeliveryEnabled: false,
          desktopClientEnforced: false,
        },
      }),
    ],
    [
      "desktop:api:auth:session",
      () => ({
        ok: true,
        status: 200,
        payload: {
          user: {
            id: "koma-atlas-user",
            name: "Kōma Editor",
            email: "editor@koma-studio.site",
            emailVerified: true,
          },
        },
      }),
    ],
    [
      "desktop:api:auth:refresh-session",
      () => ({ ok: true, status: 200, payload: { refreshed: false } }),
    ],
    [
      "desktop:api:fonts:list",
      () => ({
        system: ["Arial", "Impact", "Segoe UI", "Verdana"],
        custom: [],
      }),
    ],
    [
      "desktop:api:llm-profiles:list",
      () => [
        {
          id: "sample-openrouter",
          stage: "translation",
          label: "OpenRouter (Custom)",
          apiBase: "https://openrouter.ai/api/v1",
          apiKey: "",
          model: "google/gemini-2.5-flash",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    ],
    [
      "desktop:api:blogger:load-config",
      () => ({ config: {}, secureStorage: true }),
    ],
    [
      "desktop:api:imgur:load-config",
      () => ({
        config: {},
        secureStorage: true,
        rateLimit: { remaining: 50, resetAt: null },
      }),
    ],
    ["desktop:api:discord-webhook:load-secret-url", () => ({ url: "" })],
    ["desktop:api:identity:hardware-id", () => "koma-atlas-hw"],
    ["desktop:api:identity:machine-fingerprint", () => "koma-atlas-fp"],
    ["desktop:api:security:cert-pinning-snapshot", () => ({})],
    ["desktop-images:list-folder", () => ({ files: [], nextCursor: null })],
    ["desktop-images:allow-paths", () => []],
    ["discord-rpc:set-enabled", () => false],
    ["discord-rpc:is-connected", () => false],
    ["discord-rpc:is-enabled", () => false],
    ["discord-rpc:get-preset-assets", () => ({})],
  ]);

  return {
    version,
    async handle(channel, args) {
      if (channel === "desktop-models:download" && args?.payload?.id === "qwen_image_2_1_sdcpp") {
        const { id, version: modelVersion, checksumSHA256, expectedDownloadBytes } = args.payload;
        const modelDir = path.join(storageConfig.path, id);
        installedModels.push({
          modelId: id, version: modelVersion, checksumSHA256, installedAt: nowIso, status: "installed", origin: "download",
          modelDir, manifestPath: path.join(modelDir, "manifest.json"), sizeBytes: expectedDownloadBytes,
        });
        return { queued: true, queueLength: 1 };
      }
      const fn = handlers.get(channel);
      if (fn) return fn();
      if (channel.startsWith("discord-rpc:")) return undefined;
      return null;
    },
  };
}

/**
 * Intercepts local Python sidecar HTTP requests inside Playwright so the UI
 * renders as fully connected (CUDA RTX 3060 12 GB, healthy runtime, full AIO
 * catalog) without booting Python.
 */
export async function installBackendApiMocks(page, localApiUrl) {
  const normalizedBase = localApiUrl.replace(/\/+$/, "");

  await page.route(`${normalizedBase}/**`, async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;

    if (pathname === "/health" || pathname === "/api/health") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "ok",
          version: "1.3.0",
          device: "cuda",
          gpu_name: "NVIDIA GeForce RTX 3060",
          vram_gb: 12.0,
        }),
      });
      return;
    }

    if (pathname === "/dewatermark/repair") {
      const fixture = new URL("../../apps/tauri/e2e/fixtures/pages/page-1.png", import.meta.url);
      await route.fulfill({ contentType: "image/png", path: fileURLToPath(fixture) });
      return;
    }

    if (pathname === "/pipeline/options") {
      await route.fulfill({ json: { stages: { imageEdit: [{ key: "qwen_image_2_1_sdcpp", available: true }] } } });
      return;
    }

    if (pathname.includes("/device") || pathname.includes("/hardware")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          cuda_available: true,
          mps_available: false,
          directml_available: false,
          openvino_available: false,
          device: "cuda",
          device_name: "NVIDIA GeForce RTX 3060",
          vram_gb: 12.0,
          ram_gb: 32.0,
          cpu_threads: 12,
        }),
      });
      return;
    }

    if (pathname.includes("/models") || pathname.includes("/catalog")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "ok",
          device: {
            cuda_available: true,
            mps_available: false,
            directml_available: false,
            openvino_available: false,
            device: "cuda",
            device_name: "NVIDIA GeForce RTX 3060",
            vram_gb: 12.0,
            ram_gb: 32.0,
          },
          models: {},
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });
}
