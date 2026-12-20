import { AlertTriangle, Cpu } from "lucide-react";
import { useI18n } from "../../i18n";
import {
  GRADES,
  getMemoryUsageStyle,
  getToksStyle,
  type MemoryUsageTone,
  type ModelEvaluation,
} from "../../models/hardware-compatibility";
import styles from "./styles.module.css";

const GRADE_TONE_CLASS: Record<"mint" | "gold" | "crimson" | "neutral", string> = {
  mint: styles.hwToneMint ?? "",
  gold: styles.hwToneGold ?? "",
  crimson: styles.hwToneCrimson ?? "",
  neutral: styles.hwToneNeutral ?? "",
};

const MEM_TONE_CLASS: Record<MemoryUsageTone, string> = {
  mint: styles.hwToneMint ?? "",
  gold: styles.hwToneGold ?? "",
  orange: styles.hwToneOrange ?? "",
  crimson: styles.hwToneCrimson ?? "",
};

const BAR_TONE_CLASS: Record<MemoryUsageTone, string> = {
  mint: styles.hwBarMint ?? "",
  gold: styles.hwBarGold ?? "",
  orange: styles.hwBarOrange ?? "",
  crimson: styles.hwBarCrimson ?? "",
};

const TEXT_TONE_CLASS: Record<MemoryUsageTone, string> = {
  mint: styles.hwTextMint ?? "",
  gold: styles.hwTextGold ?? "",
  orange: styles.hwTextOrange ?? "",
  crimson: styles.hwTextCrimson ?? "",
};

export const ClassicHardwareFitStrip = ({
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

  return (
    <div data-testid="hardware-fit-panel" className={styles.hardwarePanel}>
      <div className={styles.hardwarePanelHeader}>
        <span className={styles.hardwareLabel}>
          <Cpu size={11} aria-hidden="true" />
          {t("modelCard.hardwareFit.label")}
        </span>
        {evaluation.grade !== "?" && (
          <span
            className={`${styles.gradeBadge} ${GRADE_TONE_CLASS[gradeInfo.tone]}`}
            title={t("modelCard.compat.scoreTooltip", { score: evaluation.score })}
          >
            <strong>{gradeInfo.letter}</strong> {t(gradeInfo.labelKey)}
          </span>
        )}
      </div>

      {hasMetrics && (
        <div
          data-testid="hardware-fit-grid"
          className={toksInfo ? styles.hardwareMetricsGrid3 : styles.hardwareMetricsGrid2}
        >
          {evaluation.grade !== "?" && (
            <div className={styles.hardwareMetricCell}>
              <span className={styles.hardwareCellLabel}>{memLabel}</span>
              <span className={styles.hardwareCellValue}>
                {evaluation.vramNeededGB.toFixed(1)} GB
              </span>
            </div>
          )}

          {usageStyle && usageText && (
            <div
              className={`${styles.hardwareUsageCell} ${
                toksInfo ? styles.hardwareUsageCellSpanMobile : ""
              } ${MEM_TONE_CLASS[usageStyle.tone]}`}
            >
              <span className={styles.hardwareUsageText}>{usageText}</span>
              <div aria-hidden="true" className={styles.hardwareUsageBarTrack}>
                <div
                  className={`${styles.hardwareUsageBarFill} ${BAR_TONE_CLASS[usageStyle.tone]}`}
                  style={{ width: `${usageBarPct}%` }}
                />
              </div>
            </div>
          )}

          {toksInfo && (
            <div className={styles.hardwareMetricCell}>
              <span className={styles.hardwareCellLabel}>{t("ranking.metric.speed")}</span>
              <span
                className={`${styles.hardwareCellValue} ${TEXT_TONE_CLASS[toksInfo.tone]}`}
              >
                {toksInfo.text}
              </span>
            </div>
          )}
        </div>
      )}

      {hasAlerts && (
        <div className={styles.hardwareAlertBar}>
          {evaluation.aboveHardware && (
            <span
              className={styles.hardwareAlertItem}
              title={t("modelCard.badge.aboveHardware")}
            >
              <AlertTriangle size={10} aria-hidden="true" />
              {t("modelCard.badge.aboveHardware")}
            </span>
          )}
          {evaluation.ramLimited && (
            <span className={styles.hardwareAlertItem}>
              {t("modelCard.compat.needsRam", { ram: evaluation.ramMinGB })}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
