import { Info } from "lucide-react";
import type { TranslationModel } from "../../../models/types";
import { isDownloadOnlyModel } from "../../../models/translation-models-registry";
import {
  formatModelQualityTooltip,
  getModelLanguageHighlights,
  getModelQualityBadge,
} from "../../../models/untested-models";
import { useI18n } from "../../../i18n";
import { desktopBridge } from "@/lib/desktop-bridge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@koma/ui/components/tooltip";
import { formatLatencyMs, resolveModelTooltipCopy } from "../modelCardMeta";

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div className="mt-2">
    <p className="font-mono text-[9px] uppercase tracking-[0.22em] text-crimson">{title}</p>
    <div className="mt-0.5 text-[11px] leading-relaxed text-paper/75">{children}</div>
  </div>
);

export const ModelInfoTooltipNoir = ({
  model,
  sourceLanguage,
  targetLanguage,
}: {
  model: TranslationModel;
  sourceLanguage?: string | null;
  targetLanguage?: string | null;
}) => {
  const { t, translateDynamic } = useI18n();
  const {
    highlights,
    unique,
    bestFor,
    performance,
    notes,
    fallbackText: fallbackTooltipText,
    hasRich,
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
            aria-label={t("modelManager.tooltip.infoAria", { name: model.name })}
            className="inline-flex items-center gap-1 p-1.5 font-mono text-[10px] uppercase tracking-wider text-paper/55 transition-colors hover:text-azure"
          >
            <Info size={13} aria-hidden="true" />
            {t("modelManager.tooltip.info")}
          </button>
        </TooltipTrigger>
        <TooltipContent side="left" className="glass panel-cut-sm z-[140] max-w-sm p-3.5 text-paper">
          <div className="font-display text-xs font-black uppercase tracking-tight text-paper">
            <span aria-hidden="true" className="me-1.5 text-crimson">
              ▣
            </span>
            {model.name}
          </div>
          <div aria-hidden="true" className="mt-2 h-px bg-gradient-to-r from-crimson/60 to-transparent" />

          {qualityText && (
            <Section title={`// ${t("ranking.metric.quality")}`}>
              <p>
                {qualityText}
                {latencyText
                  ? ` · ${t("modelCard.benchmark.latencyLabel", { time: latencyText })}`
                  : ""}
              </p>
              {qualityBadge?.caveat && <p className="mt-0.5 text-paper/60">{qualityBadge.caveat}</p>}
              {qualityBadge?.kind === "untested" && qualityBadge.reason && (
                <p className="mt-0.5 text-paper/60">{qualityBadge.reason}</p>
              )}
            </Section>
          )}

          {langHighlights.length > 0 && (
            <Section title={`// ${t("modelCard.benchmark.byLanguageTitle")}`}>
              <p className="font-mono text-[10px] tabular-nums text-paper/80">
                {langHighlights.map((item) => `${item.label} ${item.score.toFixed(2)}`).join(" · ")}
              </p>
            </Section>
          )}

          {hasRich ? (
            <>
              {highlights && (
                <Section title={`// ${t("modelManager.tooltip.rich.highlights")}`}>
                  <ul className="space-y-0.5">
                    {highlights
                      .split("\n")
                      .filter(Boolean)
                      .map((line, i) => (
                        <li key={i}>
                          <span aria-hidden="true" className="me-1 text-crimson">
                            ▸
                          </span>
                          {line.trim().replace(/^[•-]\s*/, "")}
                        </li>
                      ))}
                  </ul>
                </Section>
              )}
              {unique && <Section title={`// ${t("modelManager.tooltip.rich.unique")}`}>{unique}</Section>}
              {bestFor && <Section title={`// ${t("modelManager.tooltip.rich.bestFor")}`}>{bestFor}</Section>}
              {performance && (
                <Section title={`// ${t("modelManager.tooltip.rich.performance")}`}>
                  {performance}
                </Section>
              )}
              {notes && <Section title={`// ${t("modelManager.tooltip.rich.notes")}`}>{notes}</Section>}
            </>
          ) : (
            <p className="mt-2 text-[11px] text-paper/75">{fallbackTooltipText}</p>
          )}

          {model.docsUrl && (
            <a
              href={model.docsUrl}
              onClick={async (e) => {
                e.preventDefault();
                e.stopPropagation();
                const openExternal = desktopBridge.desktop?.openExternal;
                if (typeof openExternal === "function") await openExternal(model.docsUrl ?? "");
                else window.open(model.docsUrl, "_blank", "noopener,noreferrer");
              }}
              className="mt-3 inline-block font-mono text-[10px] uppercase tracking-wider text-azure underline decoration-azure/40 underline-offset-2 hover:decoration-azure"
            >
              {t("modelManager.tooltip.docsUrl")} →
            </a>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

export default ModelInfoTooltipNoir;
