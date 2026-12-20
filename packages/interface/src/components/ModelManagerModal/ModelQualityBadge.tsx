import {
  AlertTriangle,
  CheckCircle2,
  CircleDot,
  HelpCircle,
  Sparkles,
} from "lucide-react";
import { useThemeStore } from "@koma/ui/stores/theme-store";

import { useI18n } from "../../i18n";
import { isDownloadOnlyModel } from "../../models/translation-models-registry";
import type { AioLocalModelStage, TranslationModel } from "../../models/types";
import {
  formatModelQualityTooltip,
  getModelQualityBadge,
} from "../../models/untested-models";
import type { AioStageKey } from "../../types/aioModelPresets";
import {
  getQualityBadgeClass,
  type ModelQualityBadgeTone,
} from "./qualityBadgeTokens";

export interface ModelQualityBadgeProps {
  modelKey: string;
  stage?: AioLocalModelStage | AioStageKey;
  downloadOnly?: boolean;
  extension?: boolean;
  sourceLanguage?: string | null;
  targetLanguage?: string | null;
  showScore?: boolean;
  skin?: "classic" | "noir";
  classNameForRating?: (rating: ModelQualityBadgeTone) => string;
  wrapperClassName?: string;
}

function renderTierIcon(rating: ModelQualityBadgeTone) {
  switch (rating) {
    case "excellent":
      return <Sparkles size={11} aria-hidden="true" className="shrink-0" />;
    case "good":
      return <CheckCircle2 size={11} aria-hidden="true" className="shrink-0" />;
    case "ok":
      return <CircleDot size={11} aria-hidden="true" className="shrink-0" />;
    case "bad":
      return <AlertTriangle size={11} aria-hidden="true" className="shrink-0" />;
    default:
      return <HelpCircle size={11} aria-hidden="true" className="shrink-0" />;
  }
}

export const ModelQualityBadge = ({
  modelKey,
  stage,
  downloadOnly,
  extension,
  sourceLanguage,
  targetLanguage,
  showScore = true,
  skin,
  classNameForRating,
  wrapperClassName,
}: ModelQualityBadgeProps) => {
  const { t } = useI18n();
  const isNoirFamily = useThemeStore((s) => s.family === "noir");
  const badge = getModelQualityBadge(modelKey, {
    ...(stage ? { stage } : {}),
    ...(downloadOnly !== undefined ? { downloadOnly } : {}),
    ...(extension !== undefined ? { extension } : {}),
    ...(sourceLanguage !== undefined ? { sourceLanguage } : {}),
    ...(targetLanguage !== undefined ? { targetLanguage } : {}),
  });
  if (!badge) return null;

  const label = t(badge.labelKey);
  const title = formatModelQualityTooltip(badge, label, t);
  const rating: ModelQualityBadgeTone =
    badge.kind === "measured" && badge.rating ? badge.rating : "untested";
  const resolvedSkin = skin ?? (isNoirFamily ? "noir" : "classic");
  const className = classNameForRating
    ? classNameForRating(rating)
    : getQualityBadgeClass(resolvedSkin, rating);

  const scoreText =
    showScore && badge.kind === "measured" && badge.score !== undefined
      ? badge.score.toFixed(2)
      : null;

  const badgeElement = (
    <span
      role="note"
      className={className}
      title={title}
      aria-label={title}
      data-quality-rating={rating}
      data-quality-scope={badge.scopeLabel ?? "overall"}
    >
      {renderTierIcon(rating)}
      <span>{label}</span>
      {scoreText !== null && (
        <span className="tabular-nums opacity-90">· {scoreText}</span>
      )}
      {badge.scopeLabel && (
        <span className="opacity-85">· {badge.scopeLabel}</span>
      )}
    </span>
  );

  return wrapperClassName ? (
    <div className={wrapperClassName}>{badgeElement}</div>
  ) : (
    badgeElement
  );
};

export interface ModelCardQualityBadgeProps {
  model: TranslationModel;
  skin: "classic" | "noir";
  sourceLanguage?: string | null;
  targetLanguage?: string | null;
  wrapperClassName?: string;
}

export const ModelCardQualityBadge = ({
  model,
  skin,
  sourceLanguage,
  targetLanguage,
  wrapperClassName,
}: ModelCardQualityBadgeProps) => (
  <ModelQualityBadge
    modelKey={model.id}
    stage={model.stage}
    downloadOnly={isDownloadOnlyModel(model)}
    extension={model.modelRole === "extension"}
    sourceLanguage={sourceLanguage}
    targetLanguage={targetLanguage}
    skin={skin}
    wrapperClassName={wrapperClassName}
  />
);
