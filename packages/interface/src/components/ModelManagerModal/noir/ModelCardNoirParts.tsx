import { AlertTriangle, Cpu } from "lucide-react";
import { useI18n } from "../../../i18n";
import {
  GRADES,
  getMemoryUsageStyle,
  getToksStyle,
  type MemoryUsageTone,
  type ModelEvaluation,
} from "../../../models/hardware-compatibility";

const MEM_CELL_TONES: Record<MemoryUsageTone, string> = {
  mint: "border-[#22c55e]/35 bg-[#22c55e]/10 text-[#86efac]",
  gold: "border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#fcd34d]",
  orange: "border-[#f97316]/45 bg-[#f97316]/12 text-[#fdba74]",
  crimson: "border-[#ef4444]/50 bg-[#ef4444]/12 text-[#fca5a5]",
};

const MEM_BAR_TONES: Record<MemoryUsageTone, string> = {
  mint: "bg-[#22c55e]",
  gold: "bg-[#f59e0b]",
  orange: "bg-[#f97316]",
  crimson: "bg-[#ef4444]",
};

const TOKS_TEXT_TONES: Record<MemoryUsageTone, string> = {
  mint: "text-[#86efac]",
  gold: "text-[#fcd34d]",
  orange: "text-[#fdba74]",
  crimson: "text-[#fca5a5]",
};

export const NoirStamp = ({
  tone,
  title,
  children,
}: {
  tone: "mint" | "gold" | "crimson" | "danger" | "azure" | "neutral";
  title?: string;
  children: React.ReactNode;
}) => {
  const tones = {
    mint: "border-[#22c55e]/50 bg-[#22c55e]/12 text-[#86efac]",
    gold: "border-[#f59e0b]/50 bg-[#f59e0b]/12 text-[#fcd34d]",
    crimson: "border-crimson/55 bg-crimson/12 text-crimson",
    danger: "border-[#f87171]/60 bg-[#ef4444]/16 text-[#fca5a5]",
    azure: "border-azure/50 bg-azure/12 text-[#7dd3fc]",
    neutral: "border-paper/25 bg-paper/8 text-paper/75",
  };
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.14em] ${tones[tone]}`}
    >
      {children}
    </span>
  );
};

export const NoirHardwareFitStrip = ({
  evaluation,
  usesRamPool,
}: {
  evaluation: ModelEvaluation;
  usesRamPool: boolean;
}) => {
  const { t } = useI18n();
  if (evaluation.grade === "?" && !evaluation.aboveHardware) return null;
  const gradeInfo = GRADES[evaluation.grade];
  const memLabel = t(usesRamPool ? "modelManager.tooltip.ram" : "modelManager.tooltip.vram");
  const usageStyle = evaluation.memPct !== null ? getMemoryUsageStyle(evaluation.memPct) : null;
  const usageText =
    evaluation.memPct !== null
      ? t(usesRamPool ? "modelCard.compat.ramUsage" : "modelCard.compat.vramUsage", {
          pct: evaluation.memPct,
        })
      : null;
  const usageBarPct =
    evaluation.memPct !== null ? Math.min(100, Math.max(4, evaluation.memPct)) : 0;

  const toksInfo = (() => {
    if (evaluation.toksPerSec === null) return null;
    const offloading =
      evaluation.status === "can-run-slow" || (evaluation.memPct ?? 0) > 100;
    const style = getToksStyle(evaluation.toksPerSec, offloading);
    const range = evaluation.toksPerSecRange;
    const value =
      range && range[0] !== range[1]
        ? `~${range[0]}–${range[1]}`
        : `~${evaluation.toksPerSec}`;
    return {
      tone: style.tone,
      text: `${value} ${t("modelCard.compat.toksUnit")}`,
    };
  })();

  const hasMetrics = evaluation.grade !== "?" || usageText !== null || toksInfo !== null;
  const hasAlerts = evaluation.aboveHardware || evaluation.ramLimited;
  const gridColsClass = toksInfo
    ? "grid-cols-2 sm:grid-cols-[minmax(70px,0.72fr)_minmax(124px,1.48fr)_minmax(90px,1fr)]"
    : "grid-cols-[minmax(76px,0.72fr)_minmax(136px,1.68fr)]";

  return (
    <div
      data-testid="hardware-fit-panel"
      className="flex flex-col gap-2 border border-paper/10 bg-ink/50 px-2.5 py-2 font-mono text-[10px] text-paper/75"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-[0.14em] text-paper/55">
          <Cpu size={11} aria-hidden="true" />
          {t("modelCard.hardwareFit.label")}
        </span>
        {evaluation.grade !== "?" && (
          <NoirStamp
            tone={gradeInfo.tone === "crimson" ? "danger" : gradeInfo.tone}
            title={t("modelCard.compat.scoreTooltip", { score: evaluation.score })}
          >
            <strong className="font-black">{gradeInfo.letter}</strong> {t(gradeInfo.labelKey)}
          </NoirStamp>
        )}
      </div>

      {hasMetrics && (
        <div data-testid="hardware-fit-grid" className={`grid ${gridColsClass} gap-1.5`}>
          {evaluation.grade !== "?" && (
            <div className="flex flex-col justify-between gap-0.5 border border-paper/10 bg-ink-2/70 px-2 py-1.5">
              <span className="text-[8.5px] uppercase tracking-[0.16em] text-paper/45">
                {memLabel}
              </span>
              <span className="text-[11px] font-bold tabular-nums text-paper">
                {evaluation.vramNeededGB.toFixed(1)} GB
              </span>
            </div>
          )}

          {usageStyle && usageText && (
            <div
              className={`flex flex-col justify-between gap-1 border px-2 py-1.5 ${
                toksInfo ? "col-span-2 sm:col-span-1" : ""
              } ${MEM_CELL_TONES[usageStyle.tone]}`}
            >
              <span className="text-[9.5px] font-semibold leading-snug tabular-nums">
                {usageText}
              </span>
              <div aria-hidden="true" className="h-[3px] w-full overflow-hidden bg-paper/12">
                <div
                  className={`h-full ${MEM_BAR_TONES[usageStyle.tone]}`}
                  style={{ width: `${usageBarPct}%` }}
                />
              </div>
            </div>
          )}

          {toksInfo && (
            <div className="flex flex-col justify-between gap-0.5 border border-paper/10 bg-ink-2/70 px-2 py-1.5">
              <span className="text-[8.5px] uppercase tracking-[0.16em] text-paper/45">
                {t("ranking.metric.speed")}
              </span>
              <span
                className={`text-[11px] font-bold tabular-nums ${TOKS_TEXT_TONES[toksInfo.tone]}`}
              >
                {toksInfo.text}
              </span>
            </div>
          )}
        </div>
      )}

      {hasAlerts && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border border-[#f59e0b]/45 bg-[#f59e0b]/10 px-2 py-1 text-[9.5px] font-semibold uppercase tracking-[0.1em] text-[#fcd34d]">
          {evaluation.aboveHardware && (
            <span
              className="inline-flex items-center gap-1"
              title={t("modelCard.badge.aboveHardware")}
            >
              <AlertTriangle size={10} aria-hidden="true" />
              {t("modelCard.badge.aboveHardware")}
            </span>
          )}
          {evaluation.ramLimited && (
            <span className="tabular-nums">
              {t("modelCard.compat.needsRam", { ram: evaluation.ramMinGB })}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
