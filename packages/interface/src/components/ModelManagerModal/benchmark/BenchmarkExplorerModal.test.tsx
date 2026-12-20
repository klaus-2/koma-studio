// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setDesktopBridgeProvider } from "@/lib/desktop-bridge";
import { useThemeStore } from "@koma/ui/stores/theme-store";
import { I18nProvider } from "../../../i18n";
import { LOCALE_STORAGE_KEY } from "../../../i18n/config";
import { loadTranslationCatalog } from "../../../i18n/messages";
import {
  LOCAL_AIO_MODELS_REGISTRY,
} from "../../../models/translation-models-registry";
import type { ModelInstallState } from "../../../models/types";
import { useAioPipelineStore } from "../../../pages/dashboard/stores/aio-pipeline-store";
import { loadPresetState } from "../../../utils/aioModelPresets";
import { ModelManagerModal } from "../ModelManagerModal";
import { BenchmarkExplorerModal } from "./BenchmarkExplorerModal";

function makeEntries(): Record<string, ModelInstallState> {
  const entries: Record<string, ModelInstallState> = {};
  for (const model of LOCAL_AIO_MODELS_REGISTRY) {
    entries[model.id] = {
      model,
      status: model.id === "font_rtdetr_v2" ? "installed" : "not_installed",
      installedVersion: model.id === "font_rtdetr_v2" ? model.version : null,
      availableVersion: model.version,
      installedAt: null,
      checksumSHA256: null,
      updateAvailable: false,
      error: null,
      errorCode: null,
      progress: null,
      incomplete: false,
    };
  }
  return entries;
}

const noopAsync = async (): Promise<void> => undefined;

beforeAll(async () => {
  setDesktopBridgeProvider({ desktop: null });
  await loadTranslationCatalog("en");
});

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(LOCALE_STORAGE_KEY, "en");
  useThemeStore.setState({ family: "classic" });
  useAioPipelineStore.setState({
    aioPresetState: loadPresetState(),
    aioMaskDilation: 7,
    aioHdStrategy: "resize",
    aioHdCropMargin: 64,
    aioHdCropTriggerSize: 256,
  });
});

describe("BenchmarkExplorerModal & Vault button integration", () => {
  it("opens the Benchmark Explorer from the Model Vault header button in both Classic and Noir", async () => {
    for (const skin of ["classic", "noir"] as const) {
      useThemeStore.setState({ family: skin });
      const view = render(
        <I18nProvider>
          <ModelManagerModal
            open
            entries={makeEntries()}
            diskSpace={null}
            installedCount={1}
            totalCount={LOCAL_AIO_MODELS_REGISTRY.length}
            updatesCount={0}
            installedSizeBytes={0}
            checkingRemoteUpdates={false}
            lastRemoteCheckAt={null}
            defaultLanguageFilter="en"
            focusedModelId={null}
            selectedModelId="baberu_ocr_v1_2"
            selectionStage="recognizeText"
            localStageFilter="recognizeText"
            batch={{ active: false, total: 0, completed: 0, cancelled: false }}
            onClose={() => undefined}
            onSetLanguageFilter={() => undefined}
            onInstallModel={noopAsync}
            onUpdateModel={noopAsync}
            onUninstallModel={noopAsync}
            onRetryModel={noopAsync}
            onCancelModel={noopAsync}
            onSelectModel={() => undefined}
            onInstallAll={noopAsync}
            onCancelAll={noopAsync}
            onCheckUpdatesNow={noopAsync}
          />
        </I18nProvider>,
      );

      const openBtn = await screen.findByRole("button", { name: /Benchmarks/i });
      fireEvent.click(openBtn);

      await waitFor(() => {
        expect(screen.getByRole("heading", { name: /Model Benchmark Explorer/i })).toBeDefined();
      });

      view.unmount();
    }
  });

  it("filters by language and translation pair, renders charts/heatmap, and installs models directly", async () => {
    const onInstallModel = vi.fn(async () => undefined);
    useThemeStore.setState({ family: "noir" });

    render(
      <I18nProvider>
        <BenchmarkExplorerModal
          open
          initialStage="recognizeText"
          initialLanguage="all"
          entries={makeEntries()}
          onClose={() => undefined}
          onInstallModel={onInstallModel}
          onUpdateModel={noopAsync}
          onRetryModel={noopAsync}
          onCancelModel={noopAsync}
        />
      </I18nProvider>,
    );

    const langSelect = screen.getByLabelText(/Filter by language/i);
    fireEvent.change(langSelect, { target: { value: "en" } });

    await waitFor(() => {
      const table = screen.getByRole("heading", { name: /Full Benchmark Dataset/i }).closest("section");
      expect(table).not.toBeNull();
      if (table) {
        const baberuCell = within(table).getByText("baberu_ocr_v1_2 · 116.61MB");
        const row = baberuCell.closest("tr");
        expect(row).not.toBeNull();
        if (row) {
          expect(within(row).getByRole("note").textContent).toContain("0.85");
          expect(within(row).getByRole("note").getAttribute("data-quality-rating")).toBe("good");
          const installBtn = within(row).getByRole("button", { name: /Install/i });
          fireEvent.click(installBtn);
        }
      }
    });
    expect(onInstallModel).toHaveBeenCalledWith("baberu_ocr_v1_2");

    const translateTab = screen.getByRole("tab", { name: /Get Translations/i });
    fireEvent.click(translateTab);

    await waitFor(() => {
      expect(screen.getByText(/pending human review/i)).toBeDefined();
      expect(screen.getByLabelText(/Filter by language pair/i)).toBeDefined();
    });
  });

  it("shows all 5 sanitized visuals with lightbox zoom and direct model installation", async () => {
    const onInstallModel = vi.fn(async () => undefined);
    render(
      <I18nProvider>
        <BenchmarkExplorerModal
          open
          initialStage="cleanImage"
          entries={makeEntries()}
          onClose={() => undefined}
          onInstallModel={onInstallModel}
          onUpdateModel={noopAsync}
          onRetryModel={noopAsync}
          onCancelModel={noopAsync}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: /Visual Results/i }));

    await waitFor(() => {
      const images = screen.getAllByRole("img");
      expect(images.length).toBe(5);
      expect(screen.getByText(/sanitized benchmark visuals/i)).toBeDefined();
    });

    const installBtns = screen.getAllByRole("button", { name: /Install/i });
    expect(installBtns.length).toBeGreaterThan(0);
    if (installBtns[0]) fireEvent.click(installBtns[0]);
    expect(onInstallModel).toHaveBeenCalled();

    const zoomBtns = screen.getAllByRole("button", { name: /Enlarge benchmark visual/i });
    if (zoomBtns[0]) fireEvent.click(zoomBtns[0]);
    await waitFor(() => {
      const dialogs = screen.getAllByRole("dialog");
      expect(dialogs.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("creates and updates presets and applies verified Clean config to the active pipeline", async () => {
    render(
      <I18nProvider>
        <BenchmarkExplorerModal
          open
          initialStage="cleanImage"
          initialLanguage="en"
          entries={makeEntries()}
          onClose={() => undefined}
          onInstallModel={noopAsync}
          onUpdateModel={noopAsync}
          onRetryModel={noopAsync}
          onCancelModel={noopAsync}
        />
      </I18nProvider>,
    );

    const applyCleanBtn = screen.getByRole("button", {
      name: /Apply verified Clean defaults/i,
    });
    fireEvent.click(applyCleanBtn);
    expect(useAioPipelineStore.getState().aioMaskDilation).toBe(3);
    expect(useAioPipelineStore.getState().aioHdStrategy).toBe("crop");
    expect(useAioPipelineStore.getState().aioHdCropMargin).toBe(192);
    expect(useAioPipelineStore.getState().aioHdCropTriggerSize).toBe(512);

    fireEvent.click(screen.getByRole("tab", { name: /Presets & Config/i }));

    fireEvent.click(screen.getByRole("button", { name: /Fill verified winners/i }));
    const nameInput = screen.getByLabelText(/Preset title/i);
    fireEvent.change(nameInput, { target: { value: "My Benchmark EN" } });
    fireEvent.click(screen.getByRole("button", { name: /Create & Activate Preset/i }));

    const afterCreate = loadPresetState();
    const created = afterCreate.presets.find((p) => p.name === "My Benchmark EN");
    expect(created).toBeDefined();
    expect(created?.stageModels.recognizeText).toBe("baberu_ocr_v1_2");
    expect(created?.stageModels.detectText).toBe("font_rtdetr_v2");
    expect(created?.stageModels.cleanImage).toBe("lama_manga");

    fireEvent.change(nameInput, { target: { value: "My Benchmark EN v2" } });
    fireEvent.click(screen.getByRole("button", { name: /Update Existing Preset/i }));

    const afterUpdate = loadPresetState();
    expect(afterUpdate.presets.some((p) => p.name === "My Benchmark EN v2")).toBe(true);
    expect(useAioPipelineStore.getState().aioPresetState.presets.some((p) => p.name === "My Benchmark EN v2")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Apply to Active Pipeline/i }));
    expect(useAioPipelineStore.getState().aioStageSelection.recognizeText).toBe("baberu_ocr_v1_2");
  });
});
