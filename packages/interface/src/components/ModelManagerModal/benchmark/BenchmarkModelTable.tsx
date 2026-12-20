import {
  CheckCircle2,
  Download,
  PlusCircle,
  RefreshCcw,
  XCircle,
} from "lucide-react";
import { useI18n } from "../../../i18n";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelBenchmarkScope, ModelInstallState } from "../../../models/types";
import { formatLatencyMs } from "../modelCardMeta";
import { ModelQualityBadge } from "../ModelQualityBadge";
import type { ScopedBenchmarkRow } from "./useBenchmarkExplorerState";
import styles from "./benchmarkStyles.module.css";

interface BenchmarkModelTableProps {
  readonly rows: readonly ScopedBenchmarkRow[];
  readonly entries: Record<string, ModelInstallState>;
  readonly languageFilter: string;
  readonly pairFilter: string;
  readonly selectedModelId: string | null;
  readonly onSelectRow: (modelId: string) => void;
  readonly onInstallModel: (modelId: string) => Promise<void>;
  readonly onUpdateModel: (modelId: string) => Promise<void>;
  readonly onRetryModel: (modelId: string) => Promise<void>;
  readonly onCancelModel: (modelId: string) => Promise<void>;
  readonly onStageModelIntoPreset: (stage: ModelBenchmarkScope, modelId: string) => void;
  readonly skin: "classic" | "noir";
}

export const BenchmarkModelTable = ({
  rows,
  entries,
  languageFilter,
  pairFilter,
  selectedModelId,
  onSelectRow,
  onInstallModel,
  onUpdateModel,
  onRetryModel,
  onCancelModel,
  onStageModelIntoPreset,
  skin,
}: BenchmarkModelTableProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  const [pairSource, pairTarget] =
    pairFilter !== "all" && pairFilter.includes("->")
      ? pairFilter.split("->")
      : [undefined, undefined];
  const badgeSource = pairSource ?? (languageFilter !== "all" ? languageFilter : undefined);
  const badgeTarget = pairTarget;

  return (
    <div className={noir ? "koma-noir-scrollbar overflow-x-auto" : styles.tableWrap}>
      <table className={noir ? "w-full border-collapse text-left text-[11px]" : styles.table}>
        <thead>
          <tr className={noir ? "border-b border-paper/15 font-mono text-[10px] uppercase tracking-wider text-paper/55" : undefined}>
            <th className={noir ? "px-2.5 py-2" : undefined}>{t("benchmark.table.model")}</th>
            <th className={noir ? "px-2.5 py-2" : undefined}>{t("benchmark.table.quality")}</th>
            <th className={noir ? "px-2.5 py-2" : undefined}>{t("benchmark.table.split")}</th>
            <th className={noir ? "px-2.5 py-2" : undefined}>{t("benchmark.table.latency")}</th>
            <th className={noir ? "px-2.5 py-2" : undefined}>{t("benchmark.table.coverage")}</th>
            <th className={noir ? "px-2.5 py-2" : undefined}>{t("benchmark.table.notes")}</th>
            <th className={noir ? "px-2.5 py-2 text-right" : undefined}>{t("benchmark.table.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const rec = row.record;
            const catalogModel = getLocalAioModelById(rec.id);
            const entry = entries[rec.id];
            const isSelected = selectedModelId === rec.id;
            const isBusy =
              entry?.status === "downloading" ||
              entry?.status === "queued" ||
              entry?.status === "verifying";
            const isInstalled = entry?.status === "installed";
            const isUpdate = entry?.status === "update_available";
            const isFailed = entry?.status === "failed" || entry?.status === "cancelled";

            return (
              <tr
                key={`${rec.stage}:${rec.id}`}
                onClick={() => onSelectRow(rec.id)}
                className={
                  isSelected
                    ? noir
                      ? "border-b border-paper/10 bg-crimson/10"
                      : styles.rowSelected
                    : noir
                      ? "border-b border-paper/10 hover:bg-paper/[0.03]"
                      : undefined
                }
              >
                <td className={noir ? "px-2.5 py-2" : undefined}>
                  <div className="font-semibold">{catalogModel?.name ?? rec.id}</div>
                  <div className="font-mono text-[9.5px] opacity-60">
                    {rec.id}
                    {catalogModel ? ` · ${catalogModel.fileSize}` : ` · ${rec.executorKind}`}
                  </div>
                </td>

                <td className={noir ? "px-2.5 py-2" : undefined}>
                  <ModelQualityBadge
                    modelKey={rec.id}
                    stage={rec.stage}
                    sourceLanguage={badgeSource}
                    targetLanguage={badgeTarget}
                    skin={skin}
                  />
                </td>

                <td className={noir ? "px-2.5 py-2 font-mono text-[10px] tabular-nums" : "font-mono text-[10px] tabular-nums"}>
                  {row.effectiveTuneScore !== null || row.effectiveValScore !== null
                    ? `${row.effectiveTuneScore !== null ? row.effectiveTuneScore.toFixed(2) : "—"} / ${
                        row.effectiveValScore !== null ? row.effectiveValScore.toFixed(2) : "—"
                      }`
                    : "—"}
                </td>

                <td className={noir ? "px-2.5 py-2 font-mono text-[10px] tabular-nums" : "font-mono text-[10px] tabular-nums"}>
                  {formatLatencyMs(rec.elapsedMs) ?? "—"}
                </td>

                <td className={noir ? "px-2.5 py-2 font-mono text-[10px] tabular-nums" : "font-mono text-[10px] tabular-nums"}>
                  {row.testedInScope
                    ? `${row.effectivePages}p${row.effectiveFailedPages > 0 ? ` (${row.effectiveFailedPages}!)` : ""}`
                    : "0p"}
                </td>

                <td className={noir ? "max-w-[220px] px-2.5 py-2 text-[10.5px] opacity-75" : "max-w-[220px] text-[10.5px] opacity-75"}>
                  {rec.caveat ?? rec.reason ?? rec.profile}
                </td>

                <td
                  className={noir ? "px-2.5 py-2" : undefined}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    {entry && isBusy && (
                      <button
                        type="button"
                        onClick={() => void onCancelModel(rec.id)}
                        className={noir ? "panel-cut-sm border border-gold/50 px-2 py-1 font-mono text-[9.5px] text-gold" : styles.ghostBtn}
                      >
                        <XCircle size={11} aria-hidden="true" />
                        {entry.progress?.percent !== null && entry.progress?.percent !== undefined
                          ? `${Math.round(entry.progress.percent)}%`
                          : t("modelCard.action.cancel")}
                      </button>
                    )}

                    {entry && !isBusy && isUpdate && (
                      <button
                        type="button"
                        onClick={() => void onUpdateModel(rec.id)}
                        className={noir ? "panel-cut-sm bg-crimson px-2 py-1 font-mono text-[9.5px] font-bold text-ink" : styles.primaryBtn}
                      >
                        <RefreshCcw size={10} aria-hidden="true" /> {t("modelCard.action.update")}
                      </button>
                    )}

                    {entry && !isBusy && isFailed && (
                      <button
                        type="button"
                        onClick={() => void onRetryModel(rec.id)}
                        className={noir ? "panel-cut-sm bg-crimson px-2 py-1 font-mono text-[9.5px] font-bold text-ink" : styles.primaryBtn}
                      >
                        <RefreshCcw size={10} aria-hidden="true" /> {t("modelCard.action.retry")}
                      </button>
                    )}

                    {entry && !isBusy && !isInstalled && !isUpdate && !isFailed && (
                      <button
                        type="button"
                        onClick={() => void onInstallModel(rec.id)}
                        className={noir ? "panel-cut-sm bg-crimson px-2 py-1 font-mono text-[9.5px] font-bold text-ink" : styles.primaryBtn}
                      >
                        <Download size={10} aria-hidden="true" /> {t("modelCard.action.install")}
                      </button>
                    )}

                    {entry && isInstalled && (
                      <span className="inline-flex items-center gap-1 font-mono text-[10px] text-emerald-400">
                        <CheckCircle2 size={11} aria-hidden="true" /> {t("modelManager.filters.installed")}
                      </span>
                    )}

                    <button
                      type="button"
                      onClick={() => onStageModelIntoPreset(rec.stage, rec.id)}
                      className={
                        noir
                          ? "panel-cut-sm inline-flex items-center gap-1 border border-paper/20 px-2 py-1 font-mono text-[9.5px] text-paper/80 hover:border-azure hover:text-azure"
                          : styles.ghostBtn
                      }
                    >
                      <PlusCircle size={10} aria-hidden="true" />
                      {t("benchmark.actions.addToPreset")}
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
