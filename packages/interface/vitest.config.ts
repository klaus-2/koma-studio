import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";

/**
 * `.ts` test files that require a browser/DOM environment (`jsdom`)
 * rather than `node` (e.g., `window`, `document`, `localStorage`,
 * `FileReader`, `Canvas`, `ResizeObserver`, or `framer-motion` / `i18n` setup).
 *
 * Kept sorted alphabetically; verified for 100% disjoint union coverage by
 * `src/tests/vitestProjectsPartition.test.ts`.
 */
export const DOM_TS_TESTS: readonly string[] = [
  "src/app-router.test.ts",
  "src/components/dashboard/text-detection-preview/TextDetectionPreview.textState.test.ts",
  "src/components/dashboard/useSidebarThumbnailHydration.test.ts",
  "src/components/usePageTransitionPhase.test.ts",
  "src/hooks/tourNavigation.test.ts",
  "src/hooks/useAioExecutionPreparation.test.ts",
  "src/hooks/useDashboardProcessingStats.test.ts",
  "src/hooks/useModelManager.reconciliation.test.ts",
  "src/hooks/usePageTransition.test.ts",
  "src/hooks/useRenderFontCatalog.test.ts",
  "src/hooks/useUpdater.test.ts",
  "src/i18n/aioManualKeys.test.ts",
  "src/i18n/keyCoverage.test.ts",
  "src/i18n/plural.test.ts",
  "src/i18n/session-copy.test.ts",
  "src/i18n/stageLabelKeys.test.ts",
  "src/lib/font-catalog-cache.test.ts",
  "src/lib/tauri/api.test.ts",
  "src/lib/tauri/register.test.ts",
  "src/models/model-download-manager.test.ts",
  "src/pages/dashboard/hooks/aio-pipeline.preset.test.ts",
  "src/pages/dashboard/hooks/aio-pipeline.test.ts",
  "src/pages/dashboard/hooks/export-download.availability.test.ts",
  "src/pages/dashboard/hooks/export-download.encode.test.ts",
  "src/pages/dashboard/hooks/export-download.naming.test.ts",
  "src/pages/dashboard/hooks/export-download.text-only.test.ts",
  "src/pages/dashboard/hooks/export-download.trigger.test.ts",
  "src/pages/dashboard/hooks/exportEncodeWorker.test.ts",
  "src/pages/dashboard/hooks/exportSheetWorker.roundtrip.test.ts",
  "src/pages/dashboard/hooks/exportWorkerModule.test.ts",
  "src/pages/dashboard/hooks/image-collection.duplicates.test.ts",
  "src/pages/dashboard/hooks/image-collection.warmup.test.ts",
  "src/pages/dashboard/hooks/llm-providers.profiles.test.ts",
  "src/pages/dashboard/hooks/manual-tools.active-edit-state.test.ts",
  "src/pages/dashboard/hooks/useArchivePagePreload.test.ts",
  "src/pages/dashboard/hooks/useHoldOriginalShortcut.test.ts",
  "src/pages/dashboard/hooks/usePageUrlWindow.test.ts",
  "src/pages/dashboard/hooks/useRegionFocusScroll.test.ts",
  "src/pages/dashboard/hooks/useStageWheelZoom.test.ts",
  "src/pages/dashboard/hooks/workspace-persistence.registry.test.ts",
  "src/pages/dashboard/lib/aio-cloud-preview.test.ts",
  "src/pages/dashboard/lib/batch-mapping.test.ts",
  "src/pages/dashboard/lib/batch-pause-gate.test.ts",
  "src/pages/dashboard/stores/aio-pipeline-execution.pause.test.ts",
  "src/pages/dashboard/stores/aio-pipeline-store.test.ts",
  "src/pages/dashboard/stores/export-store.naming.test.ts",
  "src/pages/settings/hooks/use-mini-backend-thread-settings.test.ts",
  "src/pages/settings/hooks/use-render-mode-presets.test.ts",
  "src/pages/settings/hooks/use-settings-updater-controls.test.ts",
  "src/query/scanlationFeed.test.ts",
  "src/renderText.metrics-cache.test.ts",
  "src/services/discordWebhook.test.ts",
  "src/shortcuts/keyboardShortcutUtils.test.ts",
  "src/theme-store.test.ts",
  "src/typography/modeDefaults.test.ts",
  "src/typography/presetBrowserShared.test.ts",
  "src/typography/presetPreview.test.ts",
  "src/utils/aioModelPresetDefaults.test.ts",
  "src/utils/customLlm.test.ts",
  "src/utils/fileHash.test.ts",
  "src/utils/imagePerformance.test.ts",
  "src/utils/interactionGate.test.ts",
  "src/utils/koma-media-url.test.ts",
  "src/utils/miniBackendThreadSettings.test.ts",
  "src/utils/renderSizeDefaults.test.ts",
  "src/utils/runWhenIdle.test.ts",
  "src/utils/shallowStable.test.ts",
  "src/utils/webglCompose.test.ts",
  "src/utils/workspacePreloadSettings.test.ts",
  "src/workspace/dashboardWorkspace.serialization.roundtrip.test.ts",
  "src/workspace/workspaceSerializerJob.test.ts",
];

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@koma/interface": path.resolve(__dirname, "./src"),
      "@shared": path.resolve(__dirname, "../../packages/types/src"),
    },
  },
  test: {
    pool: "threads",
    css: false,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          setupFiles: ["./tests/setup.node.ts"],
          include: ["src/**/*.{test,spec}.ts"],
          exclude: ["**/node_modules/**", "**/dist/**", ...DOM_TS_TESTS],
          isolate: true,
        },
      },
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          setupFiles: ["./tests/setup.ts"],
          include: ["src/**/*.{test,spec}.tsx", ...DOM_TS_TESTS],
          exclude: ["**/node_modules/**", "**/dist/**"],
          isolate: true,
        },
      },
    ],
  },
});
