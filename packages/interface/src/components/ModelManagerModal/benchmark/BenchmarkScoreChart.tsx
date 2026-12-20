import { AlertTriangle } from "lucide-react";
import { useI18n } from "../../../i18n";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelQualityRating } from "../../../models/types";
import type { ScopedBenchmarkRow } from "./useBenchmarkExplorerState";
import { formatLatencyMs } from "../modelCardMeta";

interface BenchmarkScoreChartProps {
  readonly rows: readonly ScopedBenchmarkRow[];
  readonly selectedModelId: string | null;
  readonly onSelectModelId: (modelId: string) => void;
  readonly skin: "classic" | "noir";
}

const BAR_COLORS: Readonly<Record<ModelQualityRating, string>> = {
  excellent: "#22c55e",
  good: "#38bdf8",
  ok: "#f59e0b",
  bad: "#ef4444",
};

export const BenchmarkScoreChart = ({
  rows,
  selectedModelId,
  onSelectModelId,
  skin,
}: BenchmarkScoreChartProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  if (rows.length === 0) {
    return (
      <p className={noir ? "font-mono text-[11px] text-paper/50" : "text-xs opacity-70"}>
        {t("benchmark.charts.noMeasuredData")}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2" role="region" aria-label={t("benchmark.charts.scoreTitle")}>
      <div className="flex items-center justify-between gap-2 text-[10px] opacity-75">
        <span>{t("benchmark.charts.scoreSubtitle")}</span>
        <span className="font-mono tabular-nums">
          0.70 OK · 0.85 {t("modelCard.quality.good")} · 0.95 {t("modelCard.quality.excellent")}
        </span>
      </div>

      <div className="relative flex flex-col gap-1.5 pt-2">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-[38%] right-14 hidden sm:block"
        >
          {[70, 85, 95].map((pct) => (
            <span
              key={pct}
              style={{ left: `${pct}%` }}
              className="absolute inset-y-0 border-l border-dashed border-current opacity-20"
            />
          ))}
        </div>

        {rows.map((row) => {
          const score = row.effectiveScore ?? 0;
          const pct = Math.max(2, Math.min(100, score * 100));
          const rating: ModelQualityRating = row.effectiveRating ?? "bad";
          const color = BAR_COLORS[rating];
          const displayName = getLocalAioModelById(row.record.id)?.name ?? row.record.id;
          const isSelected = selectedModelId === row.record.id;
          const lat = formatLatencyMs(row.record.elapsedMs);

          return (
            <button
              key={row.record.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectModelId(row.record.id)}
              className={`group flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors ${
                isSelected
                  ? noir
                    ? "border-crimson/70 bg-crimson/12"
                    : "border-purple-400/70 bg-purple-500/15"
                  : noir
                    ? "border-paper/10 bg-ink/40 hover:border-paper/25"
                    : "border-slate-500/20 bg-transparent hover:border-slate-400/40"
              }`}
            >
              <div className="w-[38%] min-w-[120px] shrink-0 truncate">
                <span className="block truncate text-[11px] font-semibold">
                  {displayName}
                </span>
                <span className="block truncate font-mono text-[9.5px] opacity-65">
                  {row.effectivePages}p{lat ? ` · ${lat}` : ""}
                  {row.effectiveTuneScore !== null && row.effectiveValScore !== null
                    ? ` · T ${row.effectiveTuneScore.toFixed(2)} / V ${row.effectiveValScore.toFixed(2)}`
                    : ""}
                </span>
              </div>

              <div className="relative h-3.5 flex-1 overflow-hidden rounded-sm bg-slate-500/20">
                <div
                  style={{ width: `${pct}%`, backgroundColor: color }}
                  className="h-full rounded-sm transition-[width] duration-200"
                />
              </div>

              <div className="flex w-14 shrink-0 items-center justify-end gap-1 font-mono text-[11px] font-bold tabular-nums">
                {row.effectiveFailedPages > 0 && (
                  <AlertTriangle
                    size={11}
                    className="text-red-400"
                    aria-label={t("modelCard.benchmark.failedPagesShort", {
                      failed: row.effectiveFailedPages,
                      total: row.effectivePages,
                    })}
                  />
                )}
                <span style={{ color }}>{score.toFixed(2)}</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};
