import { useThemeStore } from "@koma/ui/stores/theme-store";

import type { ModelQualityRating } from "../../models/types";
import styles from "./styles.module.css";

const MANAGE_BUTTON_NOIR =
  "panel-cut-sm hard-hover inline-flex items-center gap-1.5 border border-crimson/40 bg-crimson/10 px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-crimson focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson";

const STAGE_SELECT_NOIR =
  "panel-cut-sm w-full appearance-none border border-paper/12 bg-ink px-2.5 py-1.5 font-mono text-[11px] uppercase text-paper/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson";

const QUALITY_BADGE_BASE_NOIR =
  "mt-1 inline-flex max-w-full items-center break-words border px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.16em]";

const QUALITY_BADGE_TONE_NOIR: Readonly<Record<ModelQualityRating | "untested", string>> = {
  excellent: "border-[#22c55e]/50 bg-[#22c55e]/12 text-[#4ade80]",
  good: "border-azure/50 bg-azure/10 text-azure",
  ok: "border-[#f59e0b]/50 bg-[#f59e0b]/12 text-[#fbbf24]",
  bad: "border-[#ef4444]/60 bg-[#ef4444]/15 text-[#f87171]",
  untested: "border-paper/20 bg-paper/5 text-paper/50",
};

const QUALITY_BADGE_TONE_CLASSIC: Readonly<Record<ModelQualityRating | "untested", string>> = {
  excellent: styles.qualityExcellent ?? "",
  good: styles.qualityGood ?? "",
  ok: styles.qualityOk ?? "",
  bad: styles.qualityBad ?? "",
  untested: styles.qualityUntested ?? "",
};

export interface StageControlTokens {
  manageButton: string;
  select: string;
  qualityBadgeClass: (rating: ModelQualityRating | "untested") => string;
}

/** Classic/noir class tokens for AIO stage model controls — the only place that knows both families. */
export function useStageControlTokens(): StageControlTokens {
  const noir = useThemeStore((s) => s.family === "noir");
  return {
    manageButton: noir ? MANAGE_BUTTON_NOIR : (styles.manageButton ?? ""),
    select: noir ? STAGE_SELECT_NOIR : "koma-select",
    qualityBadgeClass: (rating) =>
      noir
        ? `${QUALITY_BADGE_BASE_NOIR} ${QUALITY_BADGE_TONE_NOIR[rating]}`
        : `${styles.qualityBadge ?? ""} ${QUALITY_BADGE_TONE_CLASSIC[rating]}`.trim(),
  };
}
