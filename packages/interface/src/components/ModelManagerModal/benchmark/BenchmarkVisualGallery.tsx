import { useState } from "react";
import { CheckCircle2, Download, Maximize2, PlusCircle, ShieldCheck, X } from "lucide-react";
import { useI18n } from "../../../i18n";
import { BENCHMARK_VISUAL_GALLERY } from "../../../models/benchmark-visuals";
import type { BenchmarkVisualItem } from "../../../models/benchmark-dataset.types";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelBenchmarkScope, ModelInstallState } from "../../../models/types";
import { ModelQualityBadge } from "../ModelQualityBadge";

interface BenchmarkVisualGalleryProps {
  readonly entries: Record<string, ModelInstallState>;
  readonly onInstallModel: (modelId: string) => Promise<void>;
  readonly onStageModelIntoPreset: (stage: ModelBenchmarkScope, modelId: string) => void;
  readonly skin: "classic" | "noir";
}

type GalleryFilter = "all" | "detectText" | "cleanImage" | "pipeline";

export const BenchmarkVisualGallery = ({
  entries,
  onInstallModel,
  onStageModelIntoPreset,
  skin,
}: BenchmarkVisualGalleryProps) => {
  const { t, translateDynamic } = useI18n();
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [zoomed, setZoomed] = useState<BenchmarkVisualItem | null>(null);
  const noir = skin === "noir";

  const items = BENCHMARK_VISUAL_GALLERY.filter(
    (item) => filter === "all" || item.stage === filter,
  );

  return (
    <div className="flex flex-col gap-3">
      <div
        className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[11px] ${
          noir
            ? "border-azure/35 bg-azure/8 text-paper/80"
            : "border-sky-500/30 bg-sky-500/10"
        }`}
      >
        <ShieldCheck size={15} className="mt-0.5 shrink-0 text-sky-400" aria-hidden="true" />
        <span>{t("benchmark.visuals.privacyNotice")}</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {(["all", "detectText", "cleanImage", "pipeline"] as const).map((key) => {
          const active = filter === key;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => setFilter(key)}
              className={
                noir
                  ? `panel-cut-sm border px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider ${
                      active
                        ? "border-crimson bg-crimson/15 text-paper"
                        : "border-paper/15 text-paper/60 hover:text-paper"
                    }`
                  : `rounded-md border px-2.5 py-1 text-[11px] font-semibold ${
                      active
                        ? "border-purple-400/70 bg-purple-500/18"
                        : "border-slate-500/25 opacity-75 hover:opacity-100"
                    }`
              }
            >
              {t(`benchmark.visuals.filter.${key}`)}
            </button>
          );
        })}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {items.map((item) => (
          <article
            key={item.id}
            className={`flex flex-col gap-2.5 overflow-hidden border p-3 ${
              noir
                ? "panel-cut-sm border-paper/12 bg-ink-2"
                : "rounded-xl border-slate-500/20 bg-slate-900/20"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-xs font-bold">{translateDynamic(item.titleKey)}</h4>
                <p className="mt-0.5 text-[11px] opacity-75">
                  {translateDynamic(item.captionKey)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setZoomed(item)}
                aria-label={t("benchmark.visuals.zoomAria", {
                  title: translateDynamic(item.titleKey),
                })}
                className="shrink-0 rounded border border-current/20 p-1.5 opacity-75 hover:opacity-100"
              >
                <Maximize2 size={13} aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setZoomed(item)}
              className="group relative overflow-hidden rounded-lg border border-current/15 bg-black/40 text-left"
            >
              <img
                src={item.src}
                alt={translateDynamic(item.titleKey)}
                loading="lazy"
                className="h-52 w-full object-contain transition-transform duration-200 group-hover:scale-[1.02]"
              />
            </button>

            <p className="text-[11px] leading-relaxed opacity-80">
              {translateDynamic(item.tradeoffKey)}
            </p>
            {item.historicalNoteKey && (
              <p className="font-mono text-[10px] opacity-60">
                {translateDynamic(item.historicalNoteKey)}
              </p>
            )}

            <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-current/10 pt-2">
              {item.featuredModels.map((modelId) => {
                const model = getLocalAioModelById(modelId);
                const entry = entries[modelId];
                const isInstalled =
                  entry?.status === "installed" || entry?.status === "update_available";
                const isBusy =
                  entry?.status === "downloading" ||
                  entry?.status === "queued" ||
                  entry?.status === "verifying";
                const stage = (model?.stage ?? "cleanImage") as ModelBenchmarkScope;

                return (
                  <div
                    key={modelId}
                    className={`inline-flex flex-wrap items-center gap-1.5 rounded border px-2 py-1 text-[10px] ${
                      noir ? "border-paper/15 bg-ink/50" : "border-slate-500/25"
                    }`}
                  >
                    <span className="font-semibold">{model?.name ?? modelId}</span>
                    <ModelQualityBadge
                      modelKey={modelId}
                      stage={stage}
                      skin={skin}
                    />
                    {entry && !isInstalled && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onInstallModel(modelId)}
                        className="inline-flex items-center gap-1 font-semibold text-purple-400 hover:underline disabled:opacity-40"
                      >
                        <Download size={10} aria-hidden="true" />
                        {isBusy ? t("modelCard.status.downloading") : t("modelCard.action.install")}
                      </button>
                    )}
                    {isInstalled && (
                      <span className="inline-flex items-center gap-0.5 text-emerald-400">
                        <CheckCircle2 size={10} aria-hidden="true" />
                        {t("modelManager.filters.installed")}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => onStageModelIntoPreset(stage, modelId)}
                      className="inline-flex items-center gap-0.5 text-sky-400 hover:underline"
                    >
                      <PlusCircle size={10} aria-hidden="true" />
                      {t("benchmark.actions.addToPreset")}
                    </button>
                  </div>
                );
              })}
            </div>
          </article>
        ))}
      </div>

      {zoomed && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={translateDynamic(zoomed.titleKey)}
          onClick={() => setZoomed(null)}
          className="fixed inset-0 z-[160] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[90vh] max-w-[92vw] flex-col gap-2 rounded-xl border border-white/20 bg-slate-950 p-3 text-slate-100"
          >
            <div className="flex items-center justify-between gap-4">
              <strong className="text-sm">{translateDynamic(zoomed.titleKey)}</strong>
              <button
                type="button"
                onClick={() => setZoomed(null)}
                aria-label={t("modelManager.modal.closeAria")}
                className="rounded border border-white/20 p-1 hover:bg-white/10"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <img
              src={zoomed.src}
              alt={translateDynamic(zoomed.titleKey)}
              className="max-h-[75vh] w-auto object-contain"
            />
            <p className="text-xs text-slate-300">{translateDynamic(zoomed.tradeoffKey)}</p>
          </div>
        </div>
      )}
    </div>
  );
};
