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
  skin?: "classic" | "noir";
  classNameForRating?: (rating: ModelQualityBadgeTone) => string;
  wrapperClassName?: string;
}

export const ModelQualityBadge = ({
  modelKey,
  stage,
  downloadOnly,
  extension,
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

  const badgeElement = (
    <span
      role="note"
      className={className}
      title={title}
      aria-label={title}
      data-quality-rating={rating}
    >
      {label}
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
  wrapperClassName?: string;
}

export const ModelCardQualityBadge = ({
  model,
  skin,
  wrapperClassName,
}: ModelCardQualityBadgeProps) => (
  <ModelQualityBadge
    modelKey={model.id}
    stage={model.stage}
    downloadOnly={isDownloadOnlyModel(model)}
    extension={model.modelRole === "extension"}
    skin={skin}
    wrapperClassName={wrapperClassName}
  />
);
