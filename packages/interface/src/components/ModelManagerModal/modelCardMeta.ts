import { getBenchmarkRecordById } from "../../models/benchmark-dataset";
import { isDownloadOnlyModel } from "../../models/translation-models-registry";
import type { ModelBenchmarkScope, TranslationModel } from "../../models/types";
import {
  getModelLanguageHighlights,
  getModelQualityBadge,
  type ModelLanguageHighlight,
  type ModelQualityBadgeInfo,
} from "../../models/untested-models";

const BENCHMARKED_STAGES: ReadonlySet<string> = new Set([
  "detectText",
  "recognizeText",
  "translation",
  "segmentText",
  "cleanImage",
]);

function toBenchmarkScope(stage: TranslationModel["stage"]): ModelBenchmarkScope | undefined {
  return BENCHMARKED_STAGES.has(stage) ? (stage as ModelBenchmarkScope) : undefined;
}

export interface ResolvedModelTooltipCopy {
  readonly highlights: string | null;
  readonly unique: string | null;
  readonly bestFor: string | null;
  readonly performance: string | null;
  readonly notes: string | null;
  readonly fallbackText: string;
  readonly hasRich: boolean;
}

export function resolveOptionalTranslation(
  key: string | undefined,
  translateDynamic: (k: string) => string,
): string | null {
  if (!key) return null;
  const resolved = translateDynamic(key);
  if (!resolved || resolved === key) return null;
  return resolved;
}

export function resolveModelTooltipCopy(
  model: Pick<TranslationModel, "name" | "description" | "tooltipKey">,
  translateDynamic: (k: string) => string,
): ResolvedModelTooltipCopy {
  const k = model.tooltipKey;
  const highlights = resolveOptionalTranslation(k ? `${k}.highlights` : undefined, translateDynamic);
  const unique = resolveOptionalTranslation(k ? `${k}.unique` : undefined, translateDynamic);
  const bestFor = resolveOptionalTranslation(k ? `${k}.bestFor` : undefined, translateDynamic);
  const performance = resolveOptionalTranslation(
    k ? `${k}.performance` : undefined,
    translateDynamic,
  );
  const notes = resolveOptionalTranslation(k ? `${k}.notes` : undefined, translateDynamic);
  const flatTooltip = resolveOptionalTranslation(k, translateDynamic);
  const descriptionText = resolveOptionalTranslation(model.description, translateDynamic);

  return {
    highlights,
    unique,
    bestFor,
    performance,
    notes,
    fallbackText: flatTooltip ?? descriptionText ?? model.name,
    hasRich: Boolean(highlights || unique || bestFor || performance || notes),
  };
}

export function formatLatencyMs(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) {
    return null;
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  if (ms < 10000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  return `${Math.round(ms / 1000)} s`;
}

export interface CardBenchmarkSummary {
  readonly badge: ModelQualityBadgeInfo | null;
  readonly latencyText: string | null;
  readonly languageHighlights: readonly ModelLanguageHighlight[];
  readonly hiddenHighlightsCount: number;
  readonly hasFailedPages: boolean;
  readonly pendingHumanReview: boolean;
  readonly overallFallbackScore: number | null;
  readonly caveat: string | null;
}

const MAX_CARD_HIGHLIGHTS = 4;

export function buildCardBenchmarkSummary(
  model: TranslationModel,
  sourceLanguage?: string | null,
  targetLanguage?: string | null,
): CardBenchmarkSummary {
  const badge = getModelQualityBadge(model.id, {
    stage: model.stage,
    downloadOnly: isDownloadOnlyModel(model),
    extension: model.modelRole === "extension",
    sourceLanguage,
    targetLanguage,
  });

  const scope = toBenchmarkScope(model.stage);
  const record = scope ? getBenchmarkRecordById(model.id, scope) : null;
  const latencyText =
    badge?.kind === "measured"
      ? formatLatencyMs(badge.latencyMs ?? record?.elapsedMs)
      : badge?.overallScore !== undefined
        ? formatLatencyMs(badge.latencyMs ?? record?.elapsedMs)
        : null;

  const isLangSensitiveStage =
    model.stage === "recognizeText" || model.stage === "translation";
  const allHighlights =
    isLangSensitiveStage && record?.status === "measured"
      ? getModelLanguageHighlights(model.id, model.stage)
      : [];

  const showHighlights =
    allHighlights.length >= 2 &&
    (!badge?.isScoped || badge.kind === "untested");

  const languageHighlights = showHighlights
    ? allHighlights.slice(0, MAX_CARD_HIGHLIGHTS)
    : [];
  const hiddenHighlightsCount = showHighlights
    ? Math.max(0, allHighlights.length - MAX_CARD_HIGHLIGHTS)
    : 0;

  return {
    badge,
    latencyText,
    languageHighlights,
    hiddenHighlightsCount,
    hasFailedPages:
      badge?.kind === "measured" &&
      badge.failedPages !== undefined &&
      badge.failedPages > 0,
    pendingHumanReview:
      badge?.kind === "measured" &&
      badge.reviewStatus === "pending_human_review",
    overallFallbackScore:
      badge?.kind === "untested" && badge.isScoped && badge.overallScore !== undefined
        ? badge.overallScore
        : null,
    caveat: badge?.caveat ?? record?.caveat ?? null,
  };
}
