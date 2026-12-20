// @vitest-environment jsdom

import { render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeProvider } from "@/lib/desktop-bridge";
import { useThemeStore } from "@koma/ui/stores/theme-store";

import { I18nProvider } from "../../i18n";
import { LOCALE_STORAGE_KEY } from "../../i18n/config";
import { loadTranslationCatalog } from "../../i18n/messages";
import {
  getLocalAioModelById,
  getTranslationModelById,
} from "../../models/translation-models-registry";
import type { ModelInstallState, TranslationModel } from "../../models/types";
import type { ModelQualityBadgeInfo } from "../../models/untested-models";
import { TRANSLATION_AUTO_MODEL_KEY } from "../../utils/translationAutoResolution";
import StageModelSelect from "../AioStageModelControls/StageModelSelect";
import TranslationModelControl from "../AioStageModelControls/TranslationModelControl";
import { ModelCardClassic } from "./ModelCardClassic";
import { ModelCardNoir } from "./noir/ModelCardNoir";
import { ModelInfoTooltipClassic } from "./ModelInfoTooltipClassic";
import { ModelInfoTooltipNoir } from "./noir/ModelInfoTooltipNoir";

const mockState = vi.hoisted(() => ({
  override: null as ((key: string) => ModelQualityBadgeInfo | null) | null,
}));

vi.mock("../../models/untested-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../models/untested-models")>();
  return {
    ...actual,
    getModelQualityBadge: (
      key: string,
      options?: Parameters<typeof actual.getModelQualityBadge>[1],
    ): ModelQualityBadgeInfo | null => {
      if (mockState.override) return mockState.override(key);
      return actual.getModelQualityBadge(key, options);
    },
  };
});

vi.mock("@koma/ui/components/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
}));

import {
  TESTED_MODEL_KEYS,
  UNTESTED_MODEL_KEYS,
  getModelQualityBadge,
  isUntestedModel,
} from "../../models/untested-models";

const noopAsync = async (): Promise<void> => undefined;

function makeState(
  modelId: string,
  overrides?: Partial<ModelInstallState> & { modelOverrides?: Partial<TranslationModel> },
): ModelInstallState {
  const baseModel = getTranslationModelById(modelId) ?? getLocalAioModelById(modelId);
  if (!baseModel) {
    throw new Error(`Unknown model in test: ${modelId}`);
  }
  const { modelOverrides, ...rest } = overrides ?? {};
  const model: TranslationModel = { ...baseModel, ...modelOverrides };
  return {
    model,
    status: "not_installed",
    installedVersion: null,
    availableVersion: model.version,
    installedAt: null,
    checksumSHA256: null,
    updateAvailable: false,
    error: null,
    errorCode: null,
    progress: null,
    incomplete: false,
    ...rest,
  };
}

function renderCard(
  skin: "classic" | "noir",
  entry: ModelInstallState,
  locale: "en" | "pt-br" | "ar" = "en",
) {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  useThemeStore.setState({ family: skin });
  return render(
    <I18nProvider>
      {skin === "classic" ? (
        <ModelCardClassic
          entry={entry}
          onInstall={noopAsync}
          onUpdate={noopAsync}
          onUninstall={noopAsync}
          onRetry={noopAsync}
          onCancel={noopAsync}
        />
      ) : (
        <ModelCardNoir
          entry={entry}
          onInstall={noopAsync}
          onUpdate={noopAsync}
          onUninstall={noopAsync}
          onRetry={noopAsync}
          onCancel={noopAsync}
        />
      )}
    </I18nProvider>,
  );
}

const INDEPENDENT_FIXTURE: Readonly<Record<string, ModelQualityBadgeInfo>> = {
  fixture_exc: {
    kind: "measured",
    rating: "excellent",
    labelKey: "modelCard.quality.excellent",
    score: 0.97,
    coveredPages: 32,
    reviewStatus: "verified",
    tooltipKey: "modelCard.quality.tooltip",
  },
  fixture_good: {
    kind: "measured",
    rating: "good",
    labelKey: "modelCard.quality.good",
    score: 0.88,
    coveredPages: 32,
    reviewStatus: "verified",
    tooltipKey: "modelCard.quality.tooltip",
  },
  fixture_ok: {
    kind: "measured",
    rating: "ok",
    labelKey: "modelCard.quality.ok",
    score: 0.75,
    coveredPages: 16,
    reviewStatus: "verified",
    tooltipKey: "modelCard.quality.tooltip",
  },
  fixture_bad: {
    kind: "measured",
    rating: "bad",
    labelKey: "modelCard.quality.bad",
    score: 0.69,
    coveredPages: 32,
    reviewStatus: "verified",
    tooltipKey: "modelCard.quality.tooltip",
  },
  fixture_untested: {
    kind: "untested",
    labelKey: "modelCard.badge.untested",
    reason: "fixture untested",
  },
};

beforeAll(async () => {
  setDesktopBridgeProvider({ desktop: null });
  await Promise.all([
    loadTranslationCatalog("en"),
    loadTranslationCatalog("pt-br"),
    loadTranslationCatalog("ar"),
  ]);
});

beforeEach(() => {
  mockState.override = null;
  window.localStorage.clear();
  document.documentElement.dir = "ltr";
  useThemeStore.setState({ family: "classic" });
});

describe("Item 20 quality classification and single-badge parity", () => {
  it("derives tested and untested sets cleanly and preserves other stages", () => {
    expect(TESTED_MODEL_KEYS.has("hayai_ocr_v2_7")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("hayai_ocr_v2_7")).toBe(false);
    expect(UNTESTED_MODEL_KEYS.has("hunyuan_7b_mt_v1_0")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("hunyuan_ocr_1_5_gguf")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("opencv_lama")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("lama_manga_int8")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("koharu_text_sam_ts_l")).toBe(true);
    expect(UNTESTED_MODEL_KEYS.has("opus-mt-ja-en")).toBe(true);

    // Other-stage list preserved
    expect(isUntestedModel("sdxl_instruct_pix2pix")).toBe(true);
    expect(isUntestedModel("waifu2x_swin_unet_art_scan_2x")).toBe(false);
    expect(
      getModelQualityBadge("style_classifier_8head", {
        stage: "detectText",
        extension: true,
      }),
    ).toBeNull();

    // New unbenchmarked ID inside a benchmarked stage defaults to untested
    expect(
      getModelQualityBadge("future_ocr_model", { stage: "recognizeText" })?.kind,
    ).toBe("untested");
    expect(isUntestedModel("future_ocr_model", "recognizeText")).toBe(true);
  });

  it("renders all 5 tiers from an independent fixture with accessible role=note in Classic and Noir", async () => {
    const cases: ReadonlyArray<readonly [string, string, string, string]> = [
      ["fixture_exc", "excellent", "Excellent", "0.97"],
      ["fixture_good", "good", "Good", "0.88"],
      ["fixture_ok", "ok", "OK", "0.75"],
      ["fixture_bad", "bad", "Bad", "0.69"],
      ["fixture_untested", "untested", "Not tested", "Not tested"],
    ];

    for (const skin of ["classic", "noir"] as const) {
      for (const [fixtureKey, expectedAttr, expectedText, expectedNamePart] of cases) {
        mockState.override = (key) =>
          key === "lama_manga" ? (INDEPENDENT_FIXTURE[fixtureKey] ?? null) : null;
        const view = renderCard(skin, makeState("lama_manga"), "en");
        await waitFor(() => {
          const notes = within(view.container).getAllByRole("note");
          expect(notes.length).toBe(1);
          const note = notes[0];
          expect(note?.getAttribute("data-quality-rating")).toBe(expectedAttr);
          expect(note?.textContent?.trim()).toBe(expectedText);
          expect(note?.getAttribute("aria-label")).toContain(expectedNamePart);
        });
        expect(screen.getByRole("note", { name: new RegExp(expectedNamePart) })).toBeDefined();
        view.unmount();
      }
    }
  });

  it("renders real measured tiers and keeps speed separate on hostile meiki_ocr in Classic and Noir", async () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["lama_manga", "good", "Good"],
      ["font_rtdetr_v2", "ok", "OK"],
      ["meiki_ocr", "bad", "Bad"],
      ["hunyuan_7b_mt_v1_0", "untested", "Not tested"],
    ];

    for (const skin of ["classic", "noir"] as const) {
      for (const [modelId, expectedAttr, expectedText] of cases) {
        const view = renderCard(skin, makeState(modelId, { status: "not_installed" }), "en");
        await waitFor(() => {
          const notes = within(view.container).getAllByRole("note");
          expect(notes.length).toBe(1);
          expect(notes[0]?.getAttribute("data-quality-rating")).toBe(expectedAttr);
          expect(notes[0]?.textContent?.trim()).toBe(expectedText);
        });
        if (modelId === "meiki_ocr") {
          // Speed indicator remains independently visible as "Excellent" while quality is "Bad"
          expect(within(view.container).getByText("Excellent")).toBeDefined();
        }
        expect(screen.getByRole("button", { name: /install/i })).toBeEnabled();
        view.unmount();
      }
    }
  });

  it("never gives a measured quality grade to a download_only model (hostile)", async () => {
    const hostile = makeState("lama_manga", {
      modelOverrides: { runtimeSupport: "download_only" },
    });
    for (const skin of ["classic", "noir"] as const) {
      const view = renderCard(skin, hostile, "en");
      await waitFor(() => {
        const note = within(view.container).getByRole("note", { name: /Not tested/i });
        expect(note.getAttribute("data-quality-rating")).toBe("untested");
        expect(within(view.container).getAllByRole("note").length).toBe(1);
      });
      view.unmount();
    }
  });

  it("localizes Good/OK/Bad/Not tested in PT-BR and AR (dir=rtl) across both Classic and Noir", async () => {
    const ptCases: ReadonlyArray<readonly [string, string, RegExp]> = [
      ["lama_manga", "Bom", /0\.86/],
      ["font_rtdetr_v2", "OK", /0\.78/],
      ["hy_mt3_1_8b", "Ruim", /revisão humana pendente/i],
      ["hunyuan_7b_mt_v1_0", "Não testado", /Não testado/i],
    ];
    for (const skin of ["classic", "noir"] as const) {
      for (const [modelId, label, nameRe] of ptCases) {
        const view = renderCard(skin, makeState(modelId), "pt-br");
        await waitFor(() => {
          expect(document.documentElement.dir).toBe("ltr");
          const note = within(view.container).getByRole("note", { name: nameRe });
          expect(note.textContent?.trim()).toBe(label);
        });
        view.unmount();
      }
    }

    const arCases: ReadonlyArray<readonly [string, string, RegExp]> = [
      ["lama_manga", "جيد", /0\.86/],
      ["font_rtdetr_v2", "مقبول", /0\.78/],
      ["meiki_ocr", "سيئ", /0\.09/],
      ["got_ocr2", "غير مُختبر", /غير مُختبر/],
    ];
    for (const skin of ["classic", "noir"] as const) {
      for (const [modelId, label, nameRe] of arCases) {
        const view = renderCard(skin, makeState(modelId), "ar");
        await waitFor(() => {
          expect(document.documentElement.dir).toBe("rtl");
          const note = within(view.container).getByRole("note", { name: nameRe });
          expect(note.textContent?.trim()).toBe(label);
        });
        view.unmount();
      }
    }
  });

  it("renders verified quality line inside ModelInfoTooltipClassic and ModelInfoTooltipNoir", async () => {
    for (const skin of ["classic", "noir"] as const) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, "pt-br");
      useThemeStore.setState({ family: skin });
      const hyModel = getTranslationModelById("hy_mt3_1_8b");
      const hunyuanModel = getTranslationModelById("hunyuan_7b_mt_v1_0");
      if (!hyModel || !hunyuanModel) throw new Error("Missing translation model fixture");

      const hyView = render(
        <I18nProvider>
          {skin === "classic" ? (
            <ModelInfoTooltipClassic model={hyModel} />
          ) : (
            <ModelInfoTooltipNoir model={hyModel} />
          )}
        </I18nProvider>,
      );
      await waitFor(() => {
        const content = within(hyView.container).getByTestId("tooltip-content");
        expect(content.textContent).toContain("revisão humana pendente");
        expect(content.textContent).toContain("0.61");
      });
      hyView.unmount();

      const hView = render(
        <I18nProvider>
          {skin === "classic" ? (
            <ModelInfoTooltipClassic model={hunyuanModel} />
          ) : (
            <ModelInfoTooltipNoir model={hunyuanModel} />
          )}
        </I18nProvider>,
      );
      await waitFor(() => {
        const content = within(hView.container).getByTestId("tooltip-content");
        expect(content.textContent).toContain("Não testado");
      });
      hView.unmount();
    }
  });

  it("renders accessible benchmark quality badge on StageModelSelect for no-download composition hibi_global", async () => {
    const hibiOption = {
      key: "hibi_global",
      name: "Hibi Global OCR",
      device: "cpu_gpu",
      use_case: "model.hibi_global.description",
      available: true,
      implemented: true,
    };
    for (const skin of ["classic", "noir"] as const) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, "en");
      useThemeStore.setState({ family: skin });
      const view = render(
        <I18nProvider>
          <StageModelSelect
            label="OCR"
            stage="recognizeText"
            value="hibi_global"
            options={[hibiOption]}
            selectedModel={hibiOption}
            statusText={null}
            formatOptionLabel={(o) => o.name}
            onSelectModel={() => undefined}
            onOpenManager={() => undefined}
          />
        </I18nProvider>,
      );
      await waitFor(() => {
        const note = within(view.container).getByRole("note", { name: /0\.43/ });
        expect(note.getAttribute("data-quality-rating")).toBe("bad");
        expect(note.textContent?.trim()).toBe("Bad");
        expect(within(view.container).getAllByRole("note").length).toBe(1);
      });
      view.unmount();
    }
  });

  it("renders accessible quality badge on TranslationModelControl for remote services and auto composition", async () => {
    const legacyOptions = [
      { key: "google_translate", name: "Google Translate", available: true, implemented: true },
      { key: "microsoft_translator", name: "Microsoft Translator", available: false, implemented: true },
      { key: "deepl_translate", name: "DeepL Translate", available: false, implemented: true },
      { key: "libretranslate", name: "LibreTranslate", available: false, implemented: true },
    ];

    for (const skin of ["classic", "noir"] as const) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, "en");
      useThemeStore.setState({ family: skin });

      // All 4 remote/legacy services -> Not tested
      for (const remote of legacyOptions) {
        const view = render(
          <I18nProvider>
            <TranslationModelControl
              selectedModelId={remote.key}
              sourceLanguage="ja"
              targetLanguage="en"
              entries={{}}
              legacyOptions={legacyOptions}
              installedCount={0}
              updatesCount={0}
              selectedSummary={remote.name}
              supportSummary=""
              autoResolved={null}
              onSelectModel={() => undefined}
              onOpenManager={() => undefined}
            />
          </I18nProvider>,
        );
        await waitFor(() => {
          const note = within(view.container).getByRole("note", { name: /Not tested/i });
          expect(note.getAttribute("data-quality-rating")).toBe("untested");
          expect(within(view.container).getAllByRole("note").length).toBe(1);
        });
        view.unmount();
      }

      // Auto unresolved -> Not tested
      const autoEmpty = render(
        <I18nProvider>
          <TranslationModelControl
            selectedModelId={TRANSLATION_AUTO_MODEL_KEY}
            sourceLanguage="ja"
            targetLanguage="en"
            entries={{}}
            legacyOptions={legacyOptions}
            installedCount={0}
            updatesCount={0}
            selectedSummary="Auto"
            supportSummary=""
            autoResolved={null}
            onSelectModel={() => undefined}
            onOpenManager={() => undefined}
          />
        </I18nProvider>,
      );
      await waitFor(() => {
        const note = within(autoEmpty.container).getByRole("note", { name: /Not tested/i });
        expect(note.getAttribute("data-quality-rating")).toBe("untested");
      });
      autoEmpty.unmount();

      // Auto resolved to measured hy_mt3_1_8b -> reflects real executor rating + pending review caveat
      const autoResolved = render(
        <I18nProvider>
          <TranslationModelControl
            selectedModelId={TRANSLATION_AUTO_MODEL_KEY}
            sourceLanguage="ja"
            targetLanguage="en"
            entries={{}}
            legacyOptions={legacyOptions}
            installedCount={1}
            updatesCount={0}
            selectedSummary="Auto"
            supportSummary=""
            autoResolved={{ key: "hy_mt3_1_8b", name: "HY-MT3 1.8B" }}
            onSelectModel={() => undefined}
            onOpenManager={() => undefined}
          />
        </I18nProvider>,
      );
      await waitFor(() => {
        const note = within(autoResolved.container).getByRole("note", {
          name: /pending human review/i,
        });
        expect(note.getAttribute("data-quality-rating")).toBe("bad");
        expect(note.textContent?.trim()).toBe("Bad");
      });
      autoResolved.unmount();

      const customProfile = render(
        <I18nProvider>
          <TranslationModelControl
            selectedModelId="custom:my-translator"
            sourceLanguage="ja"
            targetLanguage="en"
            entries={{}}
            legacyOptions={legacyOptions}
            installedCount={0}
            updatesCount={0}
            selectedSummary="My Translator (Custom)"
            supportSummary=""
            autoResolved={null}
            onSelectModel={() => undefined}
            onOpenManager={() => undefined}
          />
        </I18nProvider>,
      );
      await waitFor(() => {
        const note = within(customProfile.container).getByRole("note", { name: /Not tested/i });
        expect(note.getAttribute("data-quality-rating")).toBe("untested");
        expect(within(customProfile.container).getAllByRole("note").length).toBe(1);
      });
      customProfile.unmount();
    }
  });

  it("exposes yolo_bubble partial-failure count (10/32) in Classic/Noir cards, tooltips, and StageModelSelect", async () => {
    const yoloModel = getLocalAioModelById("yolo_bubble");
    if (!yoloModel) throw new Error("Missing yolo_bubble fixture");
    const yoloOption = {
      key: "yolo_bubble",
      name: yoloModel.name,
      device: "cpu_gpu",
      use_case: yoloModel.description,
      available: true,
      implemented: true,
    };

    const cases: ReadonlyArray<{ locale: "en" | "pt-br"; expectedFailureText: RegExp; expectedLabel: string }> = [
      { locale: "en", expectedFailureText: /32 pages \(10 failed\)/, expectedLabel: "Bad" },
      { locale: "pt-br", expectedFailureText: /32 páginas \(10 falharam\)/, expectedLabel: "Ruim" },
    ];

    for (const { locale, expectedFailureText, expectedLabel } of cases) {
      for (const skin of ["classic", "noir"] as const) {
        const cardView = renderCard(skin, makeState("yolo_bubble"), locale);
        await waitFor(() => {
          const note = within(cardView.container).getByRole("note", { name: expectedFailureText });
          expect(note.getAttribute("data-quality-rating")).toBe("bad");
          expect(note.getAttribute("title")).toMatch(/0\.11/);
          expect(note.textContent?.trim()).toBe(expectedLabel);
          expect(within(cardView.container).getAllByRole("note").length).toBe(1);
        });
        cardView.unmount();

        window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
        useThemeStore.setState({ family: skin });
        const tipView = render(
          <I18nProvider>
            {skin === "classic" ? (
              <ModelInfoTooltipClassic model={yoloModel} />
            ) : (
              <ModelInfoTooltipNoir model={yoloModel} />
            )}
          </I18nProvider>,
        );
        await waitFor(() => {
          const content = within(tipView.container).getByTestId("tooltip-content");
          expect(content.textContent).toMatch(expectedFailureText);
          expect(content.textContent).toContain("0.11");
        });
        tipView.unmount();

        const selectView = render(
          <I18nProvider>
            <StageModelSelect
              label="Detect"
              stage="detectText"
              value="yolo_bubble"
              options={[yoloOption]}
              selectedModel={yoloOption}
              statusText={null}
              formatOptionLabel={(o) => o.name}
              onSelectModel={() => undefined}
              onOpenManager={() => undefined}
            />
          </I18nProvider>,
        );
        await waitFor(() => {
          const note = within(selectView.container).getByRole("note", { name: expectedFailureText });
          expect(note.getAttribute("data-quality-rating")).toBe("bad");
          expect(note.textContent?.trim()).toBe(expectedLabel);
        });
        selectView.unmount();
      }
    }
  });
});
