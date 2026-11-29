import { useI18n } from "../../i18n";
import { useUpdaterProgress } from "../../hooks/useUpdater";
import { formatBytesI18n } from "../../utils/formatBytes";

/**
 * Classic download-progress block for the Classic updater modal.
 * Subscribes to UpdaterProgressContext directly so download ticks re-render
 * only this leaf component.
 */
export const UpdaterDownloadProgressClassic = () => {
  const { t } = useI18n();
  const progress = useUpdaterProgress();
  const formatBytes = (value: number): string => formatBytesI18n(value, t);
  const percent = Math.min(100, Math.max(0, progress.percent));

  return (
    <div className="koma-modal__progress" role="status">
      <div className="koma-modal__progress-head">
        <span className="koma-modal__progress-title">
          {t("update.modal.downloadingProgress")}
        </span>
        <span className="koma-modal__progress-percent">{Math.round(percent)}%</span>
      </div>
      <div className="koma-progress-bar" aria-hidden="true">
        <div
          className="koma-progress-bar__fill"
          style={{ "--p": percent / 100 } as React.CSSProperties}
        />
      </div>
      <p className="koma-modal__progress-meta">
        <span>{formatBytes(progress.transferred)}</span>
        <span>{formatBytes(progress.total)}</span>
      </p>
    </div>
  );
};

export default UpdaterDownloadProgressClassic;
