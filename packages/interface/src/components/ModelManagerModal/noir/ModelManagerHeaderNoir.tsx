import { m } from "framer-motion";
import { AlertTriangle, BarChart3, CheckCircle2, Layers, X } from "lucide-react";
import { useI18n } from "../../../i18n";

interface ModelManagerHeaderNoirProps {
  readonly selectionStageLabel?: string;
  readonly lastRemoteCheckAt: number | null;
  readonly hideHeaderMeta: boolean;
  readonly installedCount: number;
  readonly totalCount: number;
  readonly updatesCount: number;
  readonly onOpenBenchmarks: () => void;
  readonly onClose: () => void;
}

export const ModelManagerHeaderNoir = ({
  selectionStageLabel,
  lastRemoteCheckAt,
  hideHeaderMeta,
  installedCount,
  totalCount,
  updatesCount,
  onOpenBenchmarks,
  onClose,
}: ModelManagerHeaderNoirProps) => {
  const { t, tPlural, localeTag } = useI18n();
  const title = t("modelManager.modal.title").trim();
  const words = title.split(/\s+/);

  return (
    <header className="relative flex items-start justify-between gap-4 px-5 pb-4 pt-5 sm:px-6">
      <div className="flex items-start gap-3.5">
        <m.span
          aria-hidden="true"
          initial={{ rotate: -8, scale: 0.8, opacity: 0 }}
          animate={{ rotate: 0, scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 320, damping: 18, delay: 0.15 }}
          className="panel-cut-sm flex h-11 w-11 items-center justify-center border-2 border-crimson bg-crimson/10 text-crimson"
        >
          <Layers size={18} strokeWidth={2.5} />
        </m.span>

        <div>
          <p className="kicker">// MODEL VAULT</p>
          <h2
            id="mm-title"
            className="font-display text-xl font-black uppercase leading-tight tracking-tight text-paper sm:text-2xl"
          >
            {words.length <= 1 ? (
              title
            ) : (
              <>
                <span>{words.slice(0, -1).join(" ")}</span>
                <em className="font-accent font-normal normal-case italic text-crimson">
                  {" "}
                  {words[words.length - 1]}
                </em>
              </>
            )}
          </h2>
          <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wider text-paper/40">
            {selectionStageLabel ?? "AIO"}
            {lastRemoteCheckAt && (
              <>
                {" "}
                <span aria-hidden="true" className="text-crimson/60">/</span>{" "}
                {t("modelManager.modal.verified")}{" "}
                {new Date(lastRemoteCheckAt).toLocaleTimeString(localeTag, {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </>
            )}
          </p>

          {!hideHeaderMeta && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 border border-mint/40 bg-mint/10 px-2 py-0.5 font-mono text-[9px] tracking-wider text-mint">
                <CheckCircle2 size={9} aria-hidden="true" /> {installedCount}/{totalCount}
              </span>
              {updatesCount > 0 ? (
                <span className="blink inline-flex items-center gap-1 border border-gold/50 bg-gold/10 px-2 py-0.5 font-mono text-[9px] tracking-wider text-gold">
                  <AlertTriangle size={9} aria-hidden="true" />{" "}
                  {tPlural("toolbar.modelSelect.updates", updatesCount)}
                </span>
              ) : (
                <span className="border border-paper/15 px-2 py-0.5 font-mono text-[9px] tracking-wider text-paper/40">
                  {t("modelManager.modal.upToDate")}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenBenchmarks}
          className="panel-cut-sm hard-hover inline-flex items-center gap-1.5 border border-azure/50 bg-azure/12 px-3 py-2 font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-[#7dd3fc] hover:border-azure hover:bg-azure/20"
        >
          <BarChart3 size={13} aria-hidden="true" />
          {t("benchmark.openButton")}
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("modelManager.modal.closeAria")}
          className="panel-cut-sm hard-hover me-3 border border-paper/15 p-2 text-paper/50 hover:border-crimson/50 hover:text-crimson focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
};
