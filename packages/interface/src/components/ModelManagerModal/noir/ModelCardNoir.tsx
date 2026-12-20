import { m } from "framer-motion";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  RefreshCcw,
  Star,
  Trash2,
  XCircle,
} from "lucide-react";
import { useI18n } from "../../../i18n";
import type { ModelInstallState } from "../../../models/types";
import {
  isDownloadOnlyModel,
  modelStageLabel,
} from "../../../models/translation-models-registry";
import { useEffectiveHardware } from "../../../hooks/useEffectiveHardware";
import {
  evaluateKomaModel,
  usesUnifiedMemory,
  type ModelEvaluation,
} from "../../../models/hardware-compatibility";
import { buildCardBenchmarkSummary } from "../modelCardMeta";
import { ModelCardQualityBadge } from "../ModelQualityBadge";
import { getHighlightChipClass } from "../qualityBadgeTokens";
import { NoirHardwareFitStrip, NoirStamp } from "./ModelCardNoirParts";
import { ModelInfoTooltipNoir } from "./ModelInfoTooltipNoir";
import { ModelProgressBarNoir } from "./ModelProgressBarNoir";

const EASE = [0.22, 1, 0.36, 1] as const;

interface ModelCardProps {
  entry: ModelInstallState;
  evaluation?: ModelEvaluation;
  sourceLanguage?: string | null;
  targetLanguage?: string | null;
  focused?: boolean;
  selected?: boolean;
  selectable?: boolean;
  onInstall: (modelId: string) => Promise<void>;
  onUpdate: (modelId: string) => Promise<void>;
  onUninstall: (modelId: string) => Promise<void>;
  onRetry: (modelId: string) => Promise<void>;
  onCancel: (modelId: string) => Promise<void>;
  onSelect?: (modelId: string) => void;
}

export const ModelCardNoir = ({
  entry,
  evaluation: passedEvaluation,
  sourceLanguage,
  targetLanguage,
  focused = false,
  selected = false,
  selectable = true,
  onInstall,
  onUpdate,
  onUninstall,
  onRetry,
  onCancel,
  onSelect,
}: ModelCardProps) => {
  const { t, translateDynamic } = useI18n();
  const { model } = entry;
  const { effectiveHardware } = useEffectiveHardware();
  const evaluation =
    passedEvaluation ??
    evaluateKomaModel(model, effectiveHardware, { sourceLanguage, targetLanguage });
  const isRecommended = evaluation.recommendedForHardware && !evaluation.aboveHardware;
  const usesRamPool =
    usesUnifiedMemory(effectiveHardware) || effectiveHardware.estimatedVRAM === null;
  const bench = buildCardBenchmarkSummary(model, sourceLanguage, targetLanguage);

  const isActive =
    entry.status === "downloading" || entry.status === "queued" || entry.status === "verifying";
  const isExtension = model.modelRole === "extension";
  const isInstalledStatus = entry.status === "installed" || entry.status === "update_available";
  const canSelect = selectable && !isExtension && isInstalledStatus;

  const statusStamp = (() => {
    if (selected && isInstalledStatus)
      return <NoirStamp tone="crimson"><CheckCircle2 size={10} aria-hidden="true" /> {t("modelCard.status.selected")}</NoirStamp>;
    if (entry.status === "installed")
      return <NoirStamp tone="mint">v{entry.installedVersion ?? model.version}</NoirStamp>;
    if (entry.status === "update_available")
      return <NoirStamp tone="gold"><AlertTriangle size={10} aria-hidden="true" /> v{model.version}</NoirStamp>;
    if (entry.status === "failed")
      return <NoirStamp tone="danger"><XCircle size={10} aria-hidden="true" /> {t("modelCard.status.failed")}</NoirStamp>;
    if (entry.status === "verifying")
      return <NoirStamp tone="azure"><span className="blink">●</span> {t("modelCard.status.verifying")}</NoirStamp>;
    if (entry.status === "queued")
      return <NoirStamp tone="azure">{t("modelCard.status.queued")}</NoirStamp>;
    if (entry.status === "downloading") {
      const done = (entry.progress?.percent ?? 0) >= 100;
      return <NoirStamp tone="crimson"><span className="blink">●</span> {t(done ? "modelCard.status.installing" : "modelCard.status.downloading")}</NoirStamp>;
    }
    if (entry.status === "cancelled")
      return <NoirStamp tone="neutral">{t("modelCard.status.cancelled")}</NoirStamp>;
    if (entry.status === "incomplete") {
      const progressText =
        entry.presentFiles != null && entry.expectedFiles != null
          ? ` (${t("modelCard.status.incompleteProgress", { present: entry.presentFiles, total: entry.expectedFiles })})`
          : "";
      return (
        <NoirStamp tone="danger" title={entry.failureReason ?? undefined}>
          {t("modelCard.status.incomplete")}
          {progressText}
        </NoirStamp>
      );
    }
    return <NoirStamp tone="neutral">{t("modelCard.status.notInstalled")}</NoirStamp>;
  })();

  const btnBase =
    "panel-cut-sm hard-hover inline-flex items-center gap-1.5 px-3 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.16em] focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson disabled:cursor-not-allowed disabled:opacity-40";
  const btnPrimary = `${btnBase} bg-crimson text-ink`;
  const btnGhost = `${btnBase} border border-paper/20 bg-transparent text-paper/75 hover:text-paper`;
  const btnWarn = `${btnBase} border border-gold/50 bg-gold/10 text-gold`;

  const actionButton = (() => {
    if (isActive)
      return <button type="button" className={btnWarn} onClick={() => void onCancel(model.id)}>{t("modelCard.action.cancel")}</button>;
    if (entry.status === "installed")
      return <button type="button" className={btnGhost} onClick={() => void onUninstall(model.id)}><Trash2 size={11} aria-hidden="true" /> {t("modelCard.action.remove")}</button>;
    if (entry.status === "update_available")
      return <button type="button" className={btnPrimary} onClick={() => void onUpdate(model.id)}><RefreshCcw size={11} aria-hidden="true" /> {t("modelCard.action.update")}</button>;
    if (entry.status === "incomplete")
      return (
        <>
          <button type="button" className={btnPrimary} onClick={() => void onInstall(model.id)}><RefreshCcw size={11} aria-hidden="true" /> {t("modelCard.action.resume")}</button>
          <button type="button" className={btnGhost} onClick={() => void onUninstall(model.id)}><Trash2 size={11} aria-hidden="true" /> {t("modelCard.action.remove")}</button>
        </>
      );
    if (entry.status === "failed" || entry.status === "cancelled")
      return <button type="button" className={btnPrimary} onClick={() => void onRetry(model.id)}><RefreshCcw size={11} aria-hidden="true" /> {t("modelCard.action.retry")}</button>;
    return <button type="button" className={btnPrimary} onClick={() => void onInstall(model.id)}><Download size={11} aria-hidden="true" /> {t("modelCard.action.install")}</button>;
  })();

  return (
    <m.article
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: EASE }}
      data-model-id={model.id}
      data-install-status={entry.status}
      style={{ "--card-shadow": "rgba(62,242,176,0.85)" } as React.CSSProperties}
      className={`panel-cut-sm group relative flex flex-col gap-2.5 border p-4 transition-[transform,filter,border-color] duration-200 hover:-translate-x-[2px] hover:-translate-y-[2px] hover:[filter:drop-shadow(5px_5px_0_var(--card-shadow))] ${
        selected || focused ? "border-crimson/60 bg-ink-3" : "border-paper/12 bg-ink-2"
      }`}
    >
      {selected && <span aria-hidden="true" className="absolute left-0 top-0 h-full w-[3px] bg-crimson" />}

      <header className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <h4 className="font-display text-sm font-extrabold uppercase tracking-tight text-paper">{model.name}</h4>
          {isRecommended && (
            <span className="stamp inline-flex items-center gap-1 !border-gold/60 !bg-gold/12 !text-[#fcd34d]">
              <Star size={8} fill="currentColor" aria-hidden="true" /> {t("modelCard.recommended")}
            </span>
          )}
          {isExtension && <NoirStamp tone="azure" title={t("modelManager.sections.extensionsSubtitle")}>{t("modelCard.badge.autoExtension")}</NoirStamp>}
          {isDownloadOnlyModel(model) && <NoirStamp tone="azure" title={t("modelCard.badge.downloadOnly")}>{t("modelCard.badge.downloadOnly")}</NoirStamp>}
          {model.nonCommercial && <NoirStamp tone="gold" title={t("modelCard.badge.nonCommercialHint")}>{t("modelCard.badge.nonCommercial")}</NoirStamp>}
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] uppercase tracking-wider text-paper/55">
          <span>{modelStageLabel(model.stage)}</span>
          <span aria-hidden="true" className="text-crimson/60">/</span>
          <span>{model.requirements.gpu ? t("modelCard.hardware.gpu") : t("modelCard.hardware.cpu")}</span>
          <span aria-hidden="true" className="text-crimson/60">/</span>
          <span>{model.fileSize}</span>
        </p>
      </header>

      {bench.badge && (
        <div className="flex flex-col gap-1.5 border border-paper/10 bg-ink/50 px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <ModelCardQualityBadge model={model} skin="noir" sourceLanguage={sourceLanguage} targetLanguage={targetLanguage} />
            {bench.latencyText && (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums text-paper/70">
                <Clock size={10} aria-hidden="true" /> {bench.latencyText}
              </span>
            )}
            {bench.hasFailedPages && bench.badge.failedPages && bench.badge.coveredPages && (
              <NoirStamp tone="danger">
                <AlertTriangle size={9} aria-hidden="true" />
                {t("modelCard.benchmark.failedPagesShort", { failed: bench.badge.failedPages, total: bench.badge.coveredPages })}
              </NoirStamp>
            )}
            {bench.pendingHumanReview && <NoirStamp tone="gold">{t("modelCard.benchmark.pendingReviewShort")}</NoirStamp>}
            {bench.overallFallbackScore !== null && (
              <span className="font-mono text-[10px] tabular-nums text-paper/60">
                {t("modelCard.benchmark.overallRef", { score: bench.overallFallbackScore.toFixed(2) })}
              </span>
            )}
          </div>
          {bench.languageHighlights.length > 0 && (
            <div className="flex flex-wrap items-center gap-1" aria-label={t("modelCard.benchmark.byLanguageTitle")}>
              {bench.languageHighlights.map((item) => (
                <span key={item.code} className={getHighlightChipClass("noir", item.rating)} title={`${item.label}: ${item.score.toFixed(2)} (${item.pages}p)`}>
                  {item.label} {item.score.toFixed(2)}
                </span>
              ))}
              {bench.hiddenHighlightsCount > 0 && (
                <span className="font-mono text-[9px] text-paper/55">
                  {t("modelCard.benchmark.moreLanguages", { count: bench.hiddenHighlightsCount })}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <NoirHardwareFitStrip evaluation={evaluation} usesRamPool={usesRamPool} />

      <p className="line-clamp-2 text-xs leading-relaxed text-paper/65">{translateDynamic(model.description)}</p>

      {entry.progress && isActive && <ModelProgressBarNoir progress={entry.progress} onCancel={() => void onCancel(model.id)} />}

      <footer className="mt-auto flex items-center justify-between gap-2 border-t border-paper/10 pt-2.5">
        <div>{statusStamp}</div>
        <div className="flex items-center gap-1.5">
          {isExtension && isInstalledStatus && (
            <NoirStamp tone="mint"><CheckCircle2 size={10} aria-hidden="true" /> {t("modelCard.status.activeAutomatically")}</NoirStamp>
          )}
          {canSelect && (
            <button type="button" disabled={selected} onClick={() => onSelect?.(model.id)} className={btnGhost}>
              {selected ? <><CheckCircle2 size={11} aria-hidden="true" /> {t("modelCard.action.active")}</> : t("modelCard.action.use")}
            </button>
          )}
          {actionButton}
          <ModelInfoTooltipNoir model={model} sourceLanguage={sourceLanguage} targetLanguage={targetLanguage} />
        </div>
      </footer>

      {entry.error && (
        <p className="border-l-2 border-crimson bg-crimson/5 px-2 py-1 font-mono text-[10px] text-crimson">
          {entry.errorCode ? translateDynamic(`modelManager.downloadError.${entry.errorCode}`) : translateDynamic(entry.error)}
        </p>
      )}
    </m.article>
  );
};

export default ModelCardNoir;
