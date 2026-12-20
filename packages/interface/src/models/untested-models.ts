import type { AioStageKey } from "../types/aioModelPresets";
import {
  BENCHMARK_MODEL_RECORDS,
  getBenchmarkRecordById,
} from "./benchmark-dataset";
import type { BenchmarkModelRecord } from "./benchmark-dataset.types";
import type {
  AioLocalModelStage,
  ModelBenchmarkScope,
  ModelQualityEvidence,
  ModelQualityRating,
} from "./types";

const UI_REMOTE_BENCHMARK_KEYS: ReadonlySet<string> = new Set<string>([
  "google_translate",
  "microsoft_translator",
  "libretranslate",
  "hibi_ocr_space",
  "hibi_google_lens",
]);

function toBenchmarkScope(
  stage: AioLocalModelStage | AioStageKey | undefined,
): ModelBenchmarkScope | undefined {
  switch (stage) {
    case "detectText":
    case "recognizeText":
    case "translation":
    case "segmentText":
    case "cleanImage":
      return stage;
    case "getTranslations":
      return "translation";
    default:
      return undefined;
  }
}

export function scoreToQualityRating(score: number): ModelQualityRating {
  if (score >= 0.95) return "excellent";
  if (score >= 0.85) return "good";
  if (score >= 0.7) return "ok";
  return "bad";
}

export function normalizeBenchmarkLanguage(lang: string | null | undefined): string | null {
  if (!lang) return null;
  const normalized = lang.trim().toLowerCase().replace(/_/g, "-");
  if (!normalized || normalized === "all" || normalized === "*" || normalized === "auto") {
    return null;
  }
  if (normalized === "zh-hant") return "zh-tw";
  return normalized;
}

export function formatBenchmarkLangCode(lang: string): string {
  return lang.trim().toUpperCase();
}

function recordToEvidence(record: BenchmarkModelRecord): ModelQualityEvidence {
  if (record.status === "measured" && record.rating !== null && record.score !== null) {
    return {
      state: "measured",
      stage: record.stage,
      rating: record.rating,
      score: record.score,
      coveredPages: record.coveredPages,
      ...(record.failedPages > 0 ? { failedPages: record.failedPages } : {}),
      coveredLanguages: record.coveredLanguages,
      profile: record.profile,
      reviewStatus: record.reviewStatus,
      ...(record.caveat ? { caveat: record.caveat } : {}),
      latencyMs: record.elapsedMs,
      metricName: record.metricName,
    };
  }
  return {
    state: "untested",
    stage: record.stage,
    reason: record.reason ?? "not benchmarked in local suite",
    reviewStatus: record.reviewStatus,
  };
}

function buildUiBenchmarkRatings(): Readonly<Record<string, ModelQualityEvidence>> {
  const entries: Record<string, ModelQualityEvidence> = {};
  for (const record of BENCHMARK_MODEL_RECORDS) {
    if (record.backendOnly) continue;
    if (record.executorKind === "remote" && !UI_REMOTE_BENCHMARK_KEYS.has(record.id)) {
      continue;
    }
    if (!Object.hasOwn(entries, record.id)) {
      entries[record.id] = recordToEvidence(record);
    }
  }
  const deeplCsv = getBenchmarkRecordById("deepl", "translation");
  entries.deepl_translate = deeplCsv
    ? recordToEvidence(deeplCsv)
    : {
        state: "untested",
        stage: "translation",
        reason: "remote provider unconfigured (offline)",
        reviewStatus: "not_applicable",
      };
  return entries;
}

function buildBackendOnlyRatings(): Readonly<Record<string, ModelQualityEvidence>> {
  const entries: Record<string, ModelQualityEvidence> = {};
  for (const record of BENCHMARK_MODEL_RECORDS) {
    if (!record.backendOnly) continue;
    entries[record.id] = recordToEvidence(record);
  }
  return entries;
}

export const BENCHMARK_MODEL_RATINGS: Readonly<Record<string, ModelQualityEvidence>> =
  buildUiBenchmarkRatings();

export const BACKEND_ONLY_BENCHMARK_RATINGS: Readonly<Record<string, ModelQualityEvidence>> =
  buildBackendOnlyRatings();

export const OTHER_STAGE_UNTESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>([
  "sdxl_instruct_pix2pix",
  "flux2_klein_4b_gguf_q4",
  "flux2_klein_4b_gguf_q8",
  "flux2_klein_4b",
  "longcat_image_edit_turbo",
  "qwen_image_edit_2511_gguf_q2",
  "qwen_image_edit_2511_gguf_q4",
  "qwen_image_edit_2511",
  "firered_image_edit_1_1_gguf_q3",
  "firered_image_edit_1_1",
  "flux3_klein_sdcpp",
  "qwen_image_2_1_sdcpp",
  "qwen_controlnet_inpaint",
  "rorem_sdcpp",
]);

export const TESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>(
  Object.entries(BENCHMARK_MODEL_RATINGS)
    .filter(([, evidence]) => evidence.state === "measured")
    .map(([key]) => key),
);

export const UNTESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>([
  ...Object.entries(BENCHMARK_MODEL_RATINGS)
    .filter(([, evidence]) => evidence.state === "untested")
    .map(([key]) => key),
  ...OTHER_STAGE_UNTESTED_MODEL_KEYS,
]);

export type ModelQualityLabelKey =
  | "modelCard.quality.excellent"
  | "modelCard.quality.good"
  | "modelCard.quality.ok"
  | "modelCard.quality.bad";

export type ModelQualityTooltipKey =
  | "modelCard.quality.tooltip"
  | "modelCard.quality.tooltipPendingReview"
  | "modelCard.quality.tooltipWithFailures";

export const QUALITY_LABEL_KEYS: Readonly<Record<ModelQualityRating, ModelQualityLabelKey>> = {
  excellent: "modelCard.quality.excellent",
  good: "modelCard.quality.good",
  ok: "modelCard.quality.ok",
  bad: "modelCard.quality.bad",
};

export interface ModelLanguageHighlight {
  readonly code: string;
  readonly label: string;
  readonly score: number;
  readonly rating: ModelQualityRating;
  readonly pages: number;
  readonly failedPages: number;
}

export interface ModelQualityBadgeInfo {
  readonly kind: "measured" | "untested";
  readonly rating?: ModelQualityRating;
  readonly labelKey: ModelQualityLabelKey | "modelCard.badge.untested";
  readonly score?: number;
  readonly coveredPages?: number;
  readonly failedPages?: number;
  readonly reviewStatus?: ModelQualityEvidence["reviewStatus"];
  readonly tooltipKey?: ModelQualityTooltipKey;
  readonly reason?: string;
  readonly scopeLabel?: string;
  readonly isScoped?: boolean;
  readonly overallScore?: number;
  readonly overallRating?: ModelQualityRating;
  readonly overallCoveredPages?: number;
  readonly overallCoveredLanguages?: readonly string[];
  readonly latencyMs?: number | null;
  readonly metricName?: string;
  readonly caveat?: string;
}

export function formatModelQualityTooltip(
  badge: ModelQualityBadgeInfo,
  label: string,
  translate: (
    key: ModelQualityTooltipKey,
    vars: { label: string; score: string; pages: number; failed?: number },
  ) => string,
): string {
  if (
    badge.kind === "measured" &&
    badge.tooltipKey &&
    badge.score !== undefined &&
    badge.coveredPages !== undefined
  ) {
    const base = translate(badge.tooltipKey, {
      label,
      score: badge.score.toFixed(2),
      pages: badge.coveredPages,
      ...(badge.failedPages !== undefined && badge.failedPages > 0
        ? { failed: badge.failedPages }
        : {}),
    });
    return badge.scopeLabel ? `${badge.scopeLabel}: ${base}` : base;
  }
  if (badge.scopeLabel) {
    return badge.overallScore !== undefined
      ? `${label} (${badge.scopeLabel}; overall ${badge.overallScore.toFixed(2)})`
      : `${label} (${badge.scopeLabel})`;
  }
  return label;
}

export function getModelQualityEvidence(
  key: string,
  stage?: AioLocalModelStage | AioStageKey,
): ModelQualityEvidence | null {
  const scope = toBenchmarkScope(stage);
  const direct = Object.hasOwn(BENCHMARK_MODEL_RATINGS, key)
    ? BENCHMARK_MODEL_RATINGS[key]
    : Object.hasOwn(BACKEND_ONLY_BENCHMARK_RATINGS, key)
      ? BACKEND_ONLY_BENCHMARK_RATINGS[key]
      : undefined;
  if (direct) {
    if (scope && direct.stage && direct.stage !== scope) {
      return {
        state: "untested",
        stage: scope,
        reason: "no benchmark evidence for this stage",
      };
    }
    return direct;
  }
  if (OTHER_STAGE_UNTESTED_MODEL_KEYS.has(key)) {
    return {
      state: "untested",
      reason: "not benchmarked in local suite",
    };
  }
  if (scope) {
    return {
      state: "untested",
      stage: scope,
      reason: "no benchmark evidence for this model yet",
    };
  }
  return null;
}

export function getModelLanguageHighlights(
  key: string,
  stage?: AioLocalModelStage | AioStageKey,
): readonly ModelLanguageHighlight[] {
  const scope = toBenchmarkScope(stage);
  const record = getBenchmarkRecordById(key, scope);
  if (!record || record.status !== "measured") return [];

  if (record.stage === "translation") {
    return Object.values(record.byPair)
      .map((pair): ModelLanguageHighlight => ({
        code: pair.pair,
        label: `${formatBenchmarkLangCode(pair.source)}→${formatBenchmarkLangCode(pair.target)}`,
        score: pair.score,
        rating: scoreToQualityRating(pair.score),
        pages: pair.pages,
        failedPages: 0,
      }))
      .sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
  }

  return Object.values(record.byLanguage)
    .map((entry): ModelLanguageHighlight => ({
      code: entry.lang,
      label: formatBenchmarkLangCode(entry.lang),
      score: entry.score,
      rating: scoreToQualityRating(entry.score),
      pages: entry.pages,
      failedPages: entry.failedPages,
    }))
    .sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
}

function buildMeasuredBadge(
  rating: ModelQualityRating,
  score: number,
  coveredPages: number,
  failedPages: number | undefined,
  reviewStatus: ModelQualityEvidence["reviewStatus"],
  extra: Partial<ModelQualityBadgeInfo>,
): ModelQualityBadgeInfo {
  const cleanFailed = failedPages !== undefined && failedPages > 0 ? failedPages : undefined;
  return {
    kind: "measured",
    rating,
    labelKey: QUALITY_LABEL_KEYS[rating],
    score,
    coveredPages,
    ...(cleanFailed !== undefined ? { failedPages: cleanFailed } : {}),
    reviewStatus,
    tooltipKey:
      reviewStatus === "pending_human_review"
        ? "modelCard.quality.tooltipPendingReview"
        : cleanFailed !== undefined
          ? "modelCard.quality.tooltipWithFailures"
          : "modelCard.quality.tooltip",
    ...extra,
  };
}

export function getModelQualityBadge(
  key: string,
  options?: {
    readonly stage?: AioLocalModelStage | AioStageKey;
    readonly downloadOnly?: boolean;
    readonly extension?: boolean;
    readonly sourceLanguage?: string | null;
    readonly targetLanguage?: string | null;
  },
): ModelQualityBadgeInfo | null {
  if (options?.extension) return null;
  if (options?.downloadOnly) {
    const ev = getModelQualityEvidence(key, options.stage);
    return {
      kind: "untested",
      labelKey: "modelCard.badge.untested",
      reason:
        ev?.state === "untested"
          ? ev.reason
          : "download-only model without runnable local benchmark",
    };
  }

  const evidence = getModelQualityEvidence(key, options?.stage);
  if (!evidence) return null;
  if (evidence.state === "untested") {
    return {
      kind: "untested",
      labelKey: "modelCard.badge.untested",
      reason: evidence.reason,
      ...(evidence.reviewStatus ? { reviewStatus: evidence.reviewStatus } : {}),
    };
  }

  const record = getBenchmarkRecordById(key, evidence.stage);
  const src = normalizeBenchmarkLanguage(options?.sourceLanguage);
  const tgt = normalizeBenchmarkLanguage(options?.targetLanguage);

  if (evidence.stage === "recognizeText" && src && record) {
    const langEntry = record.byLanguage[src];
    const scopeLabel = formatBenchmarkLangCode(src);
    if (langEntry) {
      const scopedRating = scoreToQualityRating(langEntry.score);
      return buildMeasuredBadge(
        scopedRating,
        langEntry.score,
        langEntry.pages,
        langEntry.failedPages,
        evidence.reviewStatus,
        {
          scopeLabel,
          isScoped: true,
          overallScore: evidence.score,
          overallRating: evidence.rating,
          overallCoveredPages: evidence.coveredPages,
          overallCoveredLanguages: evidence.coveredLanguages,
          latencyMs: evidence.latencyMs,
          metricName: evidence.metricName,
          ...(evidence.caveat ? { caveat: evidence.caveat } : {}),
        },
      );
    }
    return {
      kind: "untested",
      labelKey: "modelCard.badge.untested",
      scopeLabel,
      isScoped: true,
      reason: `not benchmarked for ${scopeLabel} (measured on: ${evidence.coveredLanguages.join(", ")})`,
      overallScore: evidence.score,
      overallRating: evidence.rating,
      overallCoveredPages: evidence.coveredPages,
      overallCoveredLanguages: evidence.coveredLanguages,
      latencyMs: evidence.latencyMs,
      metricName: evidence.metricName,
      reviewStatus: evidence.reviewStatus,
    };
  }

  if (evidence.stage === "translation" && src && record) {
    if (tgt) {
      const pairKey = `${src}->${tgt}`;
      const pairLabel = `${formatBenchmarkLangCode(src)}→${formatBenchmarkLangCode(tgt)}`;
      const pairEntry = record.byPair[pairKey];
      if (pairEntry) {
        const scopedRating = scoreToQualityRating(pairEntry.score);
        return buildMeasuredBadge(
          scopedRating,
          pairEntry.score,
          pairEntry.pages,
          0,
          evidence.reviewStatus,
          {
            scopeLabel: pairLabel,
            isScoped: true,
            overallScore: evidence.score,
            overallRating: evidence.rating,
            overallCoveredPages: evidence.coveredPages,
            overallCoveredLanguages: evidence.coveredLanguages,
            latencyMs: evidence.latencyMs,
            metricName: evidence.metricName,
            ...(evidence.caveat ? { caveat: evidence.caveat } : {}),
          },
        );
      }
      return {
        kind: "untested",
        labelKey: "modelCard.badge.untested",
        scopeLabel: pairLabel,
        isScoped: true,
        reason: `not benchmarked for ${pairLabel}`,
        overallScore: evidence.score,
        overallRating: evidence.rating,
        overallCoveredPages: evidence.coveredPages,
        overallCoveredLanguages: evidence.coveredLanguages,
        latencyMs: evidence.latencyMs,
        metricName: evidence.metricName,
        reviewStatus: evidence.reviewStatus,
      };
    }

    const primaryPair = Object.values(record.byPair).find(
      (entry) => entry.source === src && entry.profile === "group_primary",
    );
    if (primaryPair) {
      const pairLabel = `${formatBenchmarkLangCode(primaryPair.source)}→${formatBenchmarkLangCode(primaryPair.target)}`;
      const scopedRating = scoreToQualityRating(primaryPair.score);
      return buildMeasuredBadge(
        scopedRating,
        primaryPair.score,
        primaryPair.pages,
        0,
        evidence.reviewStatus,
        {
          scopeLabel: pairLabel,
          isScoped: true,
          overallScore: evidence.score,
          overallRating: evidence.rating,
          overallCoveredPages: evidence.coveredPages,
          overallCoveredLanguages: evidence.coveredLanguages,
          latencyMs: evidence.latencyMs,
          metricName: evidence.metricName,
          ...(evidence.caveat ? { caveat: evidence.caveat } : {}),
        },
      );
    }
    const scopeLabel = formatBenchmarkLangCode(src);
    return {
      kind: "untested",
      labelKey: "modelCard.badge.untested",
      scopeLabel,
      isScoped: true,
      reason: `not benchmarked for ${scopeLabel}`,
      overallScore: evidence.score,
      overallRating: evidence.rating,
      overallCoveredPages: evidence.coveredPages,
      overallCoveredLanguages: evidence.coveredLanguages,
      latencyMs: evidence.latencyMs,
      metricName: evidence.metricName,
      reviewStatus: evidence.reviewStatus,
    };
  }

  return buildMeasuredBadge(
    evidence.rating,
    evidence.score,
    evidence.coveredPages,
    evidence.failedPages,
    evidence.reviewStatus,
    {
      overallScore: evidence.score,
      overallRating: evidence.rating,
      overallCoveredPages: evidence.coveredPages,
      overallCoveredLanguages: evidence.coveredLanguages,
      latencyMs: evidence.latencyMs,
      metricName: evidence.metricName,
      ...(evidence.caveat ? { caveat: evidence.caveat } : {}),
    },
  );
}

export function isUntestedModel(
  key: string,
  stage?: AioLocalModelStage | AioStageKey,
): boolean {
  const evidence = getModelQualityEvidence(key, stage);
  return evidence?.state === "untested";
}
