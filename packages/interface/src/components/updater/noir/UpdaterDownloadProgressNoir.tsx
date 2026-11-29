import { m } from "framer-motion";
import { useI18n } from "../../../i18n";
import { useUpdaterProgress } from "../../../hooks/useUpdater";
import { formatBytesI18n } from "../../../utils/formatBytes";

/**
 * Noir download-progress block for the Noir updater modal.
 * Subscribes to UpdaterProgressContext directly so download ticks re-render
 * only this leaf component.
 */
export const UpdaterDownloadProgressNoir = () => {
  const { t } = useI18n();
  const progress = useUpdaterProgress();
  const formatBytes = (value: number): string => formatBytesI18n(value, t);
  const percent = Number.isFinite(progress.percent)
    ? Math.min(100, Math.max(0, progress.percent))
    : 0;
  const roundedPercent = Math.round(percent);
  const indeterminate = progress.total <= 0 && percent <= 0;

  return (
    <div
      className="panel-cut-sm w-full border border-paper/12 bg-ink/70 p-3 font-mono"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden="true" className="blink text-[10px] text-crimson">
            ▼
          </span>
          <span className="truncate text-[10px] font-bold uppercase tracking-[0.16em] text-paper">
            {t("update.modal.downloadingProgress")}
          </span>
        </span>
        <span className="shrink-0 tabular-nums text-[11px] font-bold text-crimson">
          {roundedPercent}%
        </span>
      </div>

      <div
        className="panel-cut-sm relative mt-2 h-2 overflow-hidden border border-paper/10 bg-ink"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : roundedPercent}
      >
        <m.div
          className={`stripes-anim h-full w-full origin-left bg-crimson bg-[repeating-linear-gradient(-45deg,rgba(7,7,12,0.3)_0_6px,transparent_6px_12px)] bg-[length:17px_17px] ${indeterminate ? "animate-pulse opacity-65" : ""}`}
          initial={false}
          animate={{ scaleX: indeterminate ? 1 : percent / 100 }}
          transition={{ type: "spring", stiffness: 90, damping: 22 }}
        />
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 text-[10px] tabular-nums text-paper/45">
        <span>
          {formatBytes(progress.transferred)}
          {progress.total > 0 && (
            <>
              <span className="text-paper/25"> / </span>
              {formatBytes(progress.total)}
            </>
          )}
        </span>
        {progress.speed > 0 && (
          <span className="shrink-0 text-paper/55">
            {formatBytes(progress.speed)}/s
          </span>
        )}
      </div>
    </div>
  );
};

export default UpdaterDownloadProgressNoir;
