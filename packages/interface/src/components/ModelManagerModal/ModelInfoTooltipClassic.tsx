import { Info } from "lucide-react";

import type { TranslationModel } from "../../models/types";
import { isDownloadOnlyModel } from "../../models/translation-models-registry";
import {
  formatModelQualityTooltip,
  getModelLanguageHighlights,
  getModelQualityBadge,
} from "../../models/untested-models";
import { useI18n } from "../../i18n";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@koma/ui/components/tooltip";
import { formatLatencyMs, resolveModelTooltipCopy } from "./modelCardMeta";
import styles from "./styles.module.css";

import { desktopBridge } from "@/lib/desktop-bridge";

export interface ModelInfoTooltipProps {
  model: TranslationModel;
  sourceLanguage?: string | null;
  targetLanguage?: string | null;
}

export const ModelInfoTooltipClassic = ({
  model,
  sourceLanguage,
  targetLanguage,
}: ModelInfoTooltipProps) => {
  const { t, translateDynamic } = useI18n();
  const {
    highlights,
    unique,
    bestFor,
    performance,
    notes,
    fallbackText: fallbackTooltipText,
    hasRich: hasRichContent,
  } = resolveModelTooltipCopy(model, translateDynamic);
  const qualityBadge = getModelQualityBadge(model.id, {
    stage: model.stage,
    downloadOnly: isDownloadOnlyModel(model),
    extension: model.modelRole === "extension",
    sourceLanguage,
    targetLanguage,
  });
  const qualityText = qualityBadge
    ? formatModelQualityTooltip(qualityBadge, t(qualityBadge.labelKey), t)
    : null;
  const latencyText = formatLatencyMs(qualityBadge?.latencyMs);
  const langHighlights =
    model.stage === "recognizeText" || model.stage === "translation"
      ? getModelLanguageHighlights(model.id, model.stage).slice(0, 8)
      : [];

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={styles.infoButton}
            aria-label={t("modelManager.tooltip.infoAria", { name: model.name })}
          >
            <Info size={14} aria-hidden="true" />
            {t("modelManager.tooltip.info")}
          </button>
        </TooltipTrigger>
        <TooltipContent side="left" className={`z-[140] ${styles.infoTooltip}`}>
          <div className={styles.infoTitle}>{model.name}</div>
          <div className={styles.infoDivider} />

          {qualityText && (
            <div className={styles.richSection}>
              <p className={styles.richSectionTitle}>{t("ranking.metric.quality")}</p>
              <p className={styles.richText}>
                {qualityText}
                {latencyText ? ` · ${t("modelCard.benchmark.latencyLabel", { time: latencyText })}` : ""}
              </p>
              {qualityBadge?.caveat && (
                <p className={styles.richText}>{qualityBadge.caveat}</p>
              )}
              {qualityBadge?.kind === "untested" && qualityBadge.reason && (
                <p className={styles.richText}>{qualityBadge.reason}</p>
              )}
            </div>
          )}

          {langHighlights.length > 0 && (
            <div className={styles.richSection}>
              <p className={styles.richSectionTitle}>
                {t("modelCard.benchmark.byLanguageTitle")}
              </p>
              <p className={styles.richText}>
                {langHighlights
                  .map((item) => `${item.label} ${item.score.toFixed(2)}`)
                  .join(" · ")}
              </p>
            </div>
          )}

          {hasRichContent ? (
            <>
              {highlights && (
                <div className={styles.richSection}>
                  <p className={styles.richSectionTitle}>
                    {t("modelManager.tooltip.rich.highlights")}
                  </p>
                  <ul className={styles.richList}>
                    {highlights
                      .split("\n")
                      .filter(Boolean)
                      .map((line: string, i: number) => (
                        <li key={i} className={styles.richListItem}>
                          • {line.trim().replace(/^[•-]\s*/, "")}
                        </li>
                      ))}
                  </ul>
                </div>
              )}
              {unique && (
                <div className={styles.richSection}>
                  <p className={styles.richSectionTitle}>
                    {t("modelManager.tooltip.rich.unique")}
                  </p>
                  <p className={styles.richText}>{unique}</p>
                </div>
              )}
              {bestFor && (
                <div className={styles.richSection}>
                  <p className={styles.richSectionTitle}>
                    {t("modelManager.tooltip.rich.bestFor")}
                  </p>
                  <p className={styles.richText}>{bestFor}</p>
                </div>
              )}
              {performance && (
                <div className={styles.richSection}>
                  <p className={styles.richSectionTitle}>
                    {t("modelManager.tooltip.rich.performance")}
                  </p>
                  <p className={styles.richText}>{performance}</p>
                </div>
              )}
              {notes && (
                <div className={styles.richSection}>
                  <p className={styles.richSectionTitle}>
                    {t("modelManager.tooltip.rich.notes")}
                  </p>
                  <p className={styles.richText}>{notes}</p>
                </div>
              )}
            </>
          ) : (
            <p className={styles.infoLine}>{fallbackTooltipText}</p>
          )}

          {model.docsUrl && (
            <div className={styles.richSection}>
              <a
                href={model.docsUrl}
                onClick={async (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const openExternal = desktopBridge.desktop?.openExternal;
                  if (typeof openExternal === "function") {
                    await openExternal(model.docsUrl ?? "");
                  } else {
                    window.open(model.docsUrl, "_blank", "noopener,noreferrer");
                  }
                }}
                className={styles.docsLink}
              >
                {t("modelManager.tooltip.docsUrl")} →
              </a>
            </div>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

export default ModelInfoTooltipClassic;
