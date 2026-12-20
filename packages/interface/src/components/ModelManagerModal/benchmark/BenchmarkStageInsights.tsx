import { AlertTriangle, CheckCircle2, Sliders } from "lucide-react";
import { useI18n } from "../../../i18n";
import {
  BENCHMARK_CLEAN_SWEEP,
  BENCHMARK_DETECT_SLICES,
  BENCHMARK_HIBI_PROFILES,
  BENCHMARK_METADATA,
} from "../../../models/benchmark-dataset";
import type { BenchmarkModelRecord } from "../../../models/benchmark-dataset.types";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelBenchmarkScope } from "../../../models/types";
import { formatLatencyMs } from "../modelCardMeta";

interface BenchmarkStageInsightsProps {
  readonly stage: ModelBenchmarkScope;
  readonly records: readonly BenchmarkModelRecord[];
  readonly onApplyCleanDefaults: () => void;
  readonly skin: "classic" | "noir";
}

export const BenchmarkStageInsights = ({
  stage,
  records,
  onApplyCleanDefaults,
  skin,
}: BenchmarkStageInsightsProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  if (stage === "detectText") {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-[11px] opacity-80">{t("benchmark.insights.detectSubtitle")}</p>
        <div className="grid gap-1.5">
          {BENCHMARK_DETECT_SLICES.map((row) => {
            const name = getLocalAioModelById(row.modelId)?.name ?? row.modelId;
            return (
              <div
                key={row.modelId}
                className={`grid grid-cols-[minmax(130px,1.2fr)_1fr_1fr] items-center gap-2 rounded border px-2.5 py-1.5 text-[11px] ${
                  noir ? "border-paper/10 bg-ink/40" : "border-slate-500/20"
                }`}
              >
                <span className="truncate font-semibold">{name}</span>
                <div className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
                  <span className="w-14 opacity-70">{t("benchmark.insights.regular22p")}</span>
                  <div className="h-2 flex-1 overflow-hidden rounded bg-slate-500/20">
                    <div
                      className="h-full bg-sky-400"
                      style={{ width: `${Math.round(row.regularScore * 100)}%` }}
                    />
                  </div>
                  <span className="w-9 text-right">{row.regularScore.toFixed(2)}</span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
                  <span className="w-14 opacity-70">{t("benchmark.insights.strips10p")}</span>
                  <div className="h-2 flex-1 overflow-hidden rounded bg-slate-500/20">
                    <div
                      className={row.failedStrips > 0 ? "h-full bg-red-400" : "h-full bg-amber-400"}
                      style={{ width: `${Math.round(row.stripScore * 100)}%` }}
                    />
                  </div>
                  <span className="w-12 text-right">
                    {row.failedStrips > 0 ? `${row.failedStrips}/10!` : row.stripScore.toFixed(2)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (stage === "recognizeText") {
    const winrt = BENCHMARK_METADATA.hibiWinrtBaseline;
    return (
      <div className="flex flex-col gap-2.5">
        <p className="text-[11px] opacity-80">{t("benchmark.insights.ocrSubtitle")}</p>
        <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
          {BENCHMARK_HIBI_PROFILES.map((prof) => (
            <div
              key={prof.profileId}
              className={`rounded border px-2.5 py-2 font-mono text-[10px] ${
                noir ? "border-paper/12 bg-ink/40" : "border-slate-500/20"
              }`}
            >
              <div className="font-semibold opacity-80">{prof.profileId}</div>
              <div className="mt-1 flex items-center justify-between text-xs font-bold tabular-nums">
                <span>{prof.score.toFixed(4)}</span>
                <span className="text-[10px] font-normal opacity-70">
                  {prof.failedPages > 0 ? `${prof.failedPages} fail` : formatLatencyMs(prof.medianMs) ?? "—"}
                </span>
              </div>
            </div>
          ))}
        </div>
        <div
          className={`flex items-start gap-2 rounded border px-3 py-2 text-[11px] ${
            noir
              ? "border-azure/35 bg-azure/8 text-paper/80"
              : "border-sky-500/30 bg-sky-500/10"
          }`}
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-sky-400" aria-hidden="true" />
          <span>
            {t("benchmark.insights.hibiWinrtBaseline", {
              score: (winrt.score26NonStrip * 100).toFixed(1),
              strips: winrt.stripFailuresOver10k,
              packs: winrt.hostInstalledPacks.join(", "),
            })}
          </span>
        </div>
      </div>
    );
  }

  if (stage === "translation") {
    const measured = records
      .filter((r) => r.status === "measured")
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    return (
      <div className="flex flex-col gap-2">
        <div
          className={`flex items-start gap-2 rounded border px-3 py-2 text-[11px] ${
            noir
              ? "border-gold/50 bg-gold/10 text-[#fcd34d]"
              : "border-amber-500/40 bg-amber-500/12 text-amber-300"
          }`}
          role="note"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{t("benchmark.insights.translationPendingNotice")}</span>
        </div>
        <div className="grid gap-1.5 sm:grid-cols-2">
          {measured.map((rec) => {
            const name = getLocalAioModelById(rec.id)?.name ?? rec.id;
            return (
              <div
                key={rec.id}
                className={`flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11px] ${
                  noir ? "border-paper/12 bg-ink/40" : "border-slate-500/20"
                }`}
              >
                <span className="truncate font-semibold">{name}</span>
                <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-85">
                  Primary {(rec.score ?? 0).toFixed(2)}
                  {rec.allToEnScore !== null ? ` · →EN ${rec.allToEnScore.toFixed(2)}` : ""}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const keyConfigs = ["crop3", "crop5", "crop7", "original", "resize", "baka_crop3"] as const;
  const lamaSweep = keyConfigs
    .map((cfg) =>
      BENCHMARK_CLEAN_SWEEP.find((r) => r.configId === cfg && r.modelId === "lama_manga"),
    )
    .filter((item): item is NonNullable<typeof item> => item !== undefined);

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] opacity-80">{t("benchmark.insights.cleanSubtitle")}</p>
        <button
          type="button"
          onClick={onApplyCleanDefaults}
          className={
            noir
              ? "panel-cut-sm inline-flex items-center gap-1.5 border border-mint/50 bg-mint/12 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-wider text-[#86efac]"
              : "inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300"
          }
        >
          <Sliders size={11} aria-hidden="true" />
          {t("benchmark.insights.applyCleanDefaults")}
        </button>
      </div>
      <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
        {lamaSweep.map((row) => (
          <div
            key={row.configId}
            className={`rounded border px-2.5 py-2 font-mono text-[10px] ${
              row.configId === "crop3"
                ? noir
                  ? "border-mint/50 bg-mint/10"
                  : "border-emerald-500/45 bg-emerald-500/10"
                : noir
                  ? "border-paper/12 bg-ink/40"
                  : "border-slate-500/20"
            }`}
          >
            <div className="flex items-center justify-between">
              <strong className="uppercase">{row.configId}</strong>
              {row.configId === "crop3" && (
                <CheckCircle2 size={12} className="text-emerald-400" aria-hidden="true" />
              )}
            </div>
            <div className="mt-1 flex items-center justify-between text-xs font-bold tabular-nums">
              <span>{row.score.toFixed(4)}</span>
              <span
                className={
                  row.criticalFailures <= 1 ? "text-emerald-400" : "text-red-400"
                }
              >
                {t("benchmark.insights.criticalCount", { count: row.criticalFailures })}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
