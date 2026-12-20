import { BarChart3, Image as ImageIcon, Sliders } from "lucide-react";
import { useI18n } from "../../../i18n";
import type { TranslationKey } from "../../../i18n/messages";
import type { ModelBenchmarkScope } from "../../../models/types";
import {
  BENCHMARK_STAGE_ORDER,
  type BenchmarkExplorerViewTab,
} from "./useBenchmarkExplorerState";
import styles from "./benchmarkStyles.module.css";

const STAGE_LABEL_KEYS: Readonly<Record<ModelBenchmarkScope, TranslationKey>> = {
  detectText: "aio.stage.detectText",
  recognizeText: "aio.stage.recognizeText",
  translation: "aio.stage.getTranslations",
  segmentText: "aio.stage.segmentText",
  cleanImage: "aio.stage.cleanImage",
};

interface BenchmarkExplorerToolbarProps {
  readonly viewTab: BenchmarkExplorerViewTab;
  readonly onChangeViewTab: (tab: BenchmarkExplorerViewTab) => void;
  readonly activeStage: ModelBenchmarkScope;
  readonly onChangeStage: (stage: ModelBenchmarkScope) => void;
  readonly skin: "classic" | "noir";
}

export const BenchmarkExplorerToolbar = ({
  viewTab,
  onChangeViewTab,
  activeStage,
  onChangeStage,
  skin,
}: BenchmarkExplorerToolbarProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  const viewTabs: ReadonlyArray<{
    readonly key: BenchmarkExplorerViewTab;
    readonly icon: React.ReactNode;
    readonly label: string;
  }> = [
    {
      key: "overview",
      icon: <BarChart3 size={12} aria-hidden="true" />,
      label: t("benchmark.tabs.overview"),
    },
    {
      key: "visuals",
      icon: <ImageIcon size={12} aria-hidden="true" />,
      label: t("benchmark.tabs.visuals"),
    },
    {
      key: "presets",
      icon: <Sliders size={12} aria-hidden="true" />,
      label: t("benchmark.tabs.presets"),
    },
  ];

  return (
    <div
      className={
        noir
          ? "flex flex-wrap items-center justify-between gap-2 border-b border-paper/10 bg-ink/50 px-5 py-2.5"
          : styles.toolbar
      }
    >
      <div
        className={noir ? "flex flex-wrap items-center gap-1.5" : styles.tabGroup}
        role="tablist"
        aria-label={t("benchmark.modal.title")}
      >
        {viewTabs.map((tab) => {
          const active = viewTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChangeViewTab(tab.key)}
              className={
                noir
                  ? `panel-cut-sm inline-flex items-center gap-1.5 border px-3 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.14em] ${
                      active
                        ? "border-crimson bg-crimson text-ink"
                        : "border-paper/15 text-paper/70 hover:text-paper"
                    }`
                  : `${styles.tabBtn} ${active ? styles.tabBtnActive : ""}`
              }
            >
              {tab.icon}
              {tab.label}
            </button>
          );
        })}
      </div>

      {viewTab === "overview" && (
        <div
          className={noir ? "flex flex-wrap items-center gap-1.5" : styles.tabGroup}
          role="tablist"
          aria-label={t("benchmark.filters.stage")}
        >
          {BENCHMARK_STAGE_ORDER.map((stageKey) => {
            const active = activeStage === stageKey;
            return (
              <button
                key={stageKey}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onChangeStage(stageKey)}
                className={
                  noir
                    ? `panel-cut-sm border px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider ${
                        active
                          ? "border-azure bg-azure/15 text-[#7dd3fc]"
                          : "border-paper/15 text-paper/60 hover:text-paper"
                      }`
                    : `${styles.tabBtn} ${active ? styles.tabBtnActive : ""}`
                }
              >
                {t(STAGE_LABEL_KEYS[stageKey])}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
