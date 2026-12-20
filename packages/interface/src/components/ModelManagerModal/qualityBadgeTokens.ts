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
  "inline-flex max-w-full flex-wrap items-center gap-1 break-words border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] leading-tight";

const NOIR_BADGE_TONE: Readonly<Record<ModelQualityBadgeTone, string>> = {
  excellent: "border-[#22c55e]/55 bg-[#22c55e]/14 text-[#86efac]",
  good: "border-[#38bdf8]/55 bg-[#38bdf8]/14 text-[#7dd3fc]",
  ok: "border-[#f59e0b]/55 bg-[#f59e0b]/14 text-[#fcd34d]",
  bad: "border-[#f87171]/60 bg-[#ef4444]/16 text-[#fca5a5]",
  untested: "border-paper/25 bg-paper/8 text-paper/75",
};

const NOIR_HIGHLIGHT_CHIP_TONE: Readonly<Record<ModelQualityRating, string>> = {
  excellent: "border-[#22c55e]/40 bg-[#22c55e]/10 text-[#86efac]",
  good: "border-[#38bdf8]/40 bg-[#38bdf8]/10 text-[#7dd3fc]",
  ok: "border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#fcd34d]",
  bad: "border-[#f87171]/40 bg-[#ef4444]/10 text-[#fca5a5]",
};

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

export function getHighlightChipClass(
  skin: "classic" | "noir",
  rating: ModelQualityRating,
): string {
  if (skin === "noir") {
    return `inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono text-[9px] tabular-nums tracking-wider ${NOIR_HIGHLIGHT_CHIP_TONE[rating]}`;
  }
  return [styles.langChip, CLASSIC_MEASURED_TONE[rating]]
    .filter(Boolean)
    .join(" ");
}
