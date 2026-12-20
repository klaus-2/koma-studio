import { CheckCircle2 } from "lucide-react";
import { useI18n } from "../../../i18n";
import { BENCHMARK_METADATA } from "../../../models/benchmark-dataset";
import type { AioLocalModelStage, ModelInstallState } from "../../../models/types";
import { BenchmarkExplorerToolbar } from "./BenchmarkExplorerToolbar";
import { BenchmarkHeatmap } from "./BenchmarkHeatmap";
import { BenchmarkModelTable } from "./BenchmarkModelTable";
import { BenchmarkOverviewFilters } from "./BenchmarkOverviewFilters";
import { BenchmarkPresetBuilder } from "./BenchmarkPresetBuilder";
import { BenchmarkScatterChart } from "./BenchmarkScatterChart";
import { BenchmarkScoreChart } from "./BenchmarkScoreChart";
import { BenchmarkStageInsights } from "./BenchmarkStageInsights";
import { BenchmarkVisualGallery } from "./BenchmarkVisualGallery";
import { useBenchmarkExplorerState } from "./useBenchmarkExplorerState";
import styles from "./benchmarkStyles.module.css";

export interface BenchmarkExplorerModalProps {
  readonly open: boolean;
  readonly initialStage?: AioLocalModelStage | null;
  readonly initialLanguage?: string;
  readonly initialTargetLanguage?: string;
  readonly entries: Record<string, ModelInstallState>;
  readonly onClose: () => void;
  readonly onInstallModel: (modelId: string) => Promise<void>;
  readonly onUpdateModel: (modelId: string) => Promise<void>;
  readonly onRetryModel: (modelId: string) => Promise<void>;
  readonly onCancelModel: (modelId: string) => Promise<void>;
  readonly onSelectModel?: (modelKey: string) => void;
}

interface BenchmarkExplorerContentProps
  extends Omit<BenchmarkExplorerModalProps, "open" | "onClose"> {
  readonly skin: "classic" | "noir";
}

export const BenchmarkExplorerContent = ({
  initialStage,
  initialLanguage,
  initialTargetLanguage,
  entries,
  onInstallModel,
  onUpdateModel,
  onRetryModel,
  onCancelModel,
  onSelectModel,
  skin,
}: BenchmarkExplorerContentProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  const state = useBenchmarkExplorerState({
    initialStage,
    initialLanguage,
    initialTargetLanguage,
    entries,
    onSelectModel,
  });

  const cardCls = noir
    ? "panel-cut-sm border border-paper/12 bg-ink-2 p-3.5"
    : styles.card;
  const headingCls = noir
    ? "mb-2 font-mono text-[11px] font-bold uppercase tracking-wider text-paper"
    : styles.cardTitle;

  return (
    <>
      <BenchmarkExplorerToolbar
        viewTab={state.viewTab}
        onChangeViewTab={state.setViewTab}
        activeStage={state.activeStage}
        onChangeStage={state.handleStageChange}
        skin={skin}
      />

      <div
        className={
          noir
            ? "koma-noir-scrollbar flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4"
            : styles.body
        }
      >
        {state.feedback && (
          <div
            role="status"
            className={
              noir
                ? "flex items-center gap-2 border border-mint/50 bg-mint/10 px-3 py-2 font-mono text-[11px] text-[#86efac]"
                : styles.successBanner
            }
          >
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>{state.feedback}</span>
          </div>
        )}

        <div className={noir ? "grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4" : styles.kpiRow}>
          <div className={cardCls}>
            <div className="font-mono text-[9.5px] uppercase tracking-wider opacity-65">
              {t("benchmark.kpi.corpus")}
            </div>
            <div className="mt-0.5 text-sm font-bold tabular-nums">
              {t("benchmark.kpi.corpusValue", {
                pages: BENCHMARK_METADATA.corpusPages,
                langs: BENCHMARK_METADATA.primaryLanguages.length,
              })}
            </div>
          </div>
          <div className={cardCls}>
            <div className="font-mono text-[9.5px] uppercase tracking-wider opacity-65">
              {t("benchmark.kpi.coverage")}
            </div>
            <div className="mt-0.5 text-sm font-bold tabular-nums">
              {t("benchmark.kpi.coverageValue", {
                measured: BENCHMARK_METADATA.measuredModels,
                total: BENCHMARK_METADATA.totalCatalogModels,
              })}
            </div>
          </div>
          <div className={cardCls}>
            <div className="font-mono text-[9.5px] uppercase tracking-wider opacity-65">
              {t("benchmark.kpi.hardware")}
            </div>
            <div className="mt-0.5 text-xs font-bold">{BENCHMARK_METADATA.hardwareLabel}</div>
          </div>
          <div className={cardCls}>
            <div className="font-mono text-[9.5px] uppercase tracking-wider opacity-65">
              {t("benchmark.kpi.split")}
            </div>
            <div className="mt-0.5 text-sm font-bold tabular-nums">
              {t("benchmark.kpi.splitValue", {
                tune: BENCHMARK_METADATA.tunePages,
                val: BENCHMARK_METADATA.valPages,
              })}
            </div>
          </div>
        </div>

        {state.viewTab === "overview" && (
          <>
            <BenchmarkOverviewFilters
              activeStage={state.activeStage}
              languageFilter={state.languageFilter}
              onChangeLanguage={state.setLanguageFilter}
              pairFilter={state.pairFilter}
              availablePairs={state.availablePairs}
              onChangePair={state.setPairFilter}
              executorFilter={state.executorFilter}
              onChangeExecutor={state.setExecutorFilter}
              sortBy={state.sortBy}
              onChangeSort={state.setSortBy}
              search={state.search}
              onChangeSearch={state.setSearch}
              measuredOnly={state.measuredOnly}
              onChangeMeasuredOnly={state.setMeasuredOnly}
              skin={skin}
            />

            <div className={noir ? "grid gap-3 lg:grid-cols-2" : styles.gridTwo}>
              <section className={cardCls}>
                <h3 className={headingCls}>{t("benchmark.charts.scoreTitle")}</h3>
                <BenchmarkScoreChart
                  rows={state.measuredChartRows}
                  selectedModelId={state.selectedModelId}
                  onSelectModelId={state.setSelectedModelId}
                  skin={skin}
                />
              </section>
              <section className={cardCls}>
                <h3 className={headingCls}>{t("benchmark.charts.scatterTitle")}</h3>
                <BenchmarkScatterChart
                  rows={state.measuredChartRows}
                  selectedModelId={state.selectedModelId}
                  onSelectModelId={state.setSelectedModelId}
                  skin={skin}
                />
              </section>
            </div>

            <section className={cardCls}>
              <h3 className={headingCls}>{t("benchmark.heatmap.title")}</h3>
              <BenchmarkHeatmap
                stage={state.activeStage}
                records={state.stageRecords}
                activeLanguage={state.languageFilter}
                activePair={state.pairFilter}
                selectedModelId={state.selectedModelId}
                onSelectLanguage={state.setLanguageFilter}
                onSelectPair={state.setPairFilter}
                onSelectModelId={state.setSelectedModelId}
                skin={skin}
              />
            </section>

            <section className={cardCls}>
              <h3 className={headingCls}>{t("benchmark.insights.title")}</h3>
              <BenchmarkStageInsights
                stage={state.activeStage}
                records={state.stageRecords}
                onApplyCleanDefaults={state.applyVerifiedCleanSettings}
                skin={skin}
              />
            </section>

            <section className={cardCls}>
              <h3 className={headingCls}>
                {t("benchmark.table.title", { count: state.scopedRows.length })}
              </h3>
              <BenchmarkModelTable
                rows={state.scopedRows}
                entries={entries}
                languageFilter={state.languageFilter}
                pairFilter={state.pairFilter}
                selectedModelId={state.selectedModelId}
                onSelectRow={state.setSelectedModelId}
                onInstallModel={onInstallModel}
                onUpdateModel={onUpdateModel}
                onRetryModel={onRetryModel}
                onCancelModel={onCancelModel}
                onStageModelIntoPreset={state.stageModelIntoPreset}
                skin={skin}
              />
            </section>
          </>
        )}

        {state.viewTab === "visuals" && (
          <BenchmarkVisualGallery
            entries={entries}
            onInstallModel={onInstallModel}
            onStageModelIntoPreset={state.stageModelIntoPreset}
            skin={skin}
          />
        )}

        {state.viewTab === "presets" && (
          <BenchmarkPresetBuilder
            presets={state.presets}
            presetTargetId={state.presetTargetId}
            onSelectExistingPreset={state.selectExistingPreset}
            presetSourceLang={state.presetSourceLang}
            onChangeSourceLang={state.setPresetSourceLang}
            presetName={state.presetName}
            onChangeName={state.setPresetName}
            presetDescription={state.presetDescription}
            onChangeDescription={state.setPresetDescription}
            draftStages={state.draftStages}
            onChangeDraftStage={(stage, modelId) =>
              state.setDraftStages((prev) => ({ ...prev, [stage]: modelId }))
            }
            applyCleanDefaults={state.applyCleanDefaults}
            onToggleApplyCleanDefaults={state.setApplyCleanDefaults}
            entries={entries}
            onInstallModel={onInstallModel}
            onFillWinners={state.fillBenchmarkWinners}
            onSavePreset={() => {
              state.savePreset();
            }}
            onApplyToPipeline={state.applyDraftToPipeline}
            skin={skin}
          />
        )}
      </div>
    </>
  );
};
