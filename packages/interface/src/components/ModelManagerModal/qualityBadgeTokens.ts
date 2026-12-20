import type { ModelQualityRating } from "../../models/types";
import styles from "./styles.module.css";

export type ModelQualityBadgeTone = ModelQualityRating | "untested";

const CLASSIC_MEASURED_TONE: Readonly<Record<ModelQualityRating, string>> = {
  excellent: styles.qualityExcellent ?? "",
  good: styles.qualityGood ?? "",
  ok: styles.qualityOk ?? "",
  bad: styles.qualityBad ?? "",
};

const NOIR_BADGE_BASE =
  "inline-flex max-w-full items-center gap-1 break-words border px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.16em]";

const NOIR_BADGE_TONE: Readonly<Record<ModelQualityBadgeTone, string>> = {
  excellent: "border-[#22c55e]/50 bg-[#22c55e]/12 text-[#4ade80]",
  good: "border-azure/50 bg-azure/10 text-azure",
  ok: "border-[#f59e0b]/50 bg-[#f59e0b]/12 text-[#fbbf24]",
  bad: "border-[#ef4444]/60 bg-[#ef4444]/15 text-[#f87171]",
  untested: "border-paper/20 bg-paper/5 text-paper/50",
};

/**
 * Classic and Noir class tokens for ModelManagerModal quality badges.
 * Keeps theme-specific classes isolated from shared badge logic.
 */
export function getQualityBadgeClass(
  skin: "classic" | "noir",
  rating: ModelQualityBadgeTone,
): string {
  if (skin === "noir") {
    return `${NOIR_BADGE_BASE} ${NOIR_BADGE_TONE[rating]}`;
  }
  if (rating === "untested") {
    return styles.untestedBadge ?? "";
  }
  return [styles.qualityBadge, CLASSIC_MEASURED_TONE[rating]]
    .filter(Boolean)
    .join(" ");
}
