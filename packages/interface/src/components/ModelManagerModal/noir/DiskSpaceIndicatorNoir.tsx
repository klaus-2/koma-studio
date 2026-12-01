import { m } from "framer-motion";
import { AlertTriangle, FolderOpen, HardDrive, RotateCcw } from "lucide-react";
import { useI18n } from "../../../i18n";
import { useModelStorageLocation } from "../../../hooks/useModelManager";
import { formatBytes } from "../../../models/model-storage";
import type { DiskSpaceInfo } from "../../../models/types";

interface DiskSpaceIndicatorProps {
  diskSpace: DiskSpaceInfo | null;
  installedCount: number;
  totalCount: number;
  installedSizeBytes: number;
}

export const DiskSpaceIndicatorNoir = ({
  diskSpace, installedCount, totalCount, installedSizeBytes,
}: DiskSpaceIndicatorProps) => {
  const { t } = useI18n();
  const storage = useModelStorageLocation();
  const usagePercent = diskSpace
    ? ((diskSpace.totalBytes - diskSpace.freeBytes) / diskSpace.totalBytes) * 100
    : 0;
  const isDanger = usagePercent > 90;
  const isWarning = usagePercent > 75 && !isDanger;
  const fillColor = isDanger ? "bg-crimson" : isWarning ? "bg-gold" : "bg-mint";
  const pctColor = isDanger ? "text-crimson" : isWarning ? "text-gold" : "text-mint";

  return (
    <div className="min-w-[240px] flex-1 space-y-1.5">
      <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-wider text-paper/50">
        <HardDrive size={12} className="text-azure" />
        <span>
          {t("modelManager.disk.free", { space: diskSpace ? formatBytes(diskSpace.freeBytes) : "—" })}
          <span aria-hidden className="mx-1.5 text-crimson/60">/</span>
          {t("modelManager.disk.models", { installed: installedCount, total: totalCount, size: formatBytes(installedSizeBytes) })}
        </span>
        {diskSpace && <span className={`ml-auto font-bold ${pctColor}`}>{usagePercent.toFixed(0)}%</span>}
      </div>

      {diskSpace ? (
        <div aria-hidden className="panel-cut-sm h-1.5 overflow-hidden border border-paper/10 bg-ink">
          <m.div
            className={`h-full w-full origin-left ${fillColor}`}
            initial={{ scaleX: 0 }}
            animate={{ scaleX: usagePercent / 100 }}
            transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
          />
        </div>
      ) : (
        <div className="flex items-center gap-1.5 font-mono text-[10px] text-gold">
          <AlertTriangle size={11} />
          <span>{t("modelManager.disk.notVerified")}</span>
        </div>
      )}

      {storage.canChangeLocation && (
        <div className="space-y-1 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
            <FolderOpen size={11} className="shrink-0 text-azure" />
            <span
              className="max-w-[260px] truncate text-paper/65"
              title={storage.activePath ?? undefined}
            >
              {storage.activePath ?? t("modelManager.storage.label")}
            </span>
            {storage.isCustom && (
              <span className="border border-azure/40 bg-azure/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-azure">
                {t("modelManager.storage.customBadge")}
              </span>
            )}
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void storage.chooseFolder()}
                disabled={storage.changingStorageDir || storage.hasActiveDownload}
                title={t("modelManager.storage.hint")}
                className="panel-cut-sm hard-hover border border-paper/15 bg-ink/80 px-2 py-0.5 font-mono text-[9px] font-bold uppercase tracking-[0.12em] text-paper/75 hover:border-azure/50 hover:text-paper disabled:cursor-not-allowed disabled:opacity-40"
              >
                {storage.changingStorageDir
                  ? t("modelManager.storage.changing")
                  : t("modelManager.storage.change")}
              </button>
              {storage.isCustom && (
                <button
                  type="button"
                  onClick={() => void storage.resetFolder()}
                  disabled={storage.changingStorageDir || storage.hasActiveDownload}
                  aria-label={t("modelManager.storage.reset")}
                  className="panel-cut-sm hard-hover inline-flex items-center gap-1 border border-paper/15 bg-ink/80 px-2 py-0.5 font-mono text-[9px] font-bold uppercase tracking-[0.12em] text-paper/65 hover:border-paper/35 hover:text-paper disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RotateCcw size={9} />
                  <span>{t("modelManager.storage.reset")}</span>
                </button>
              )}
              {storage.canOpenFolder && (
                <button
                  type="button"
                  onClick={storage.openFolder}
                  aria-label={t("modelManager.storage.openFolderAria")}
                  title={t("modelManager.storage.openFolderAria")}
                  className="panel-cut-sm hard-hover inline-flex items-center justify-center border border-paper/15 bg-ink/80 p-1 text-paper/60 hover:border-azure/50 hover:text-azure"
                >
                  <FolderOpen size={10} />
                </button>
              )}
            </div>
          </div>

          {storage.storageDirError && (
            <div
              role="alert"
              className="flex items-center gap-1.5 font-mono text-[10px] text-crimson"
            >
              <AlertTriangle size={10} className="shrink-0" />
              <span>{storage.storageDirError}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default DiskSpaceIndicatorNoir;
