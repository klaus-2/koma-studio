import { m } from "framer-motion";
import { AlertTriangle, FileText, RefreshCcw, X } from "lucide-react";
import { KomaDialog } from "@koma/ui/components/dialog";
import { useI18n } from "../../../i18n";
import { btnGhost, btnPrimary } from "../../system/v2/kit";
import { describeUpdaterAction } from "../update-action";
import SyncPanelNoir from "./SyncPanelNoir";
import { LazyReleaseNotesMarkdown } from "../LazyReleaseNotesMarkdown";
import UpdaterDownloadProgress from "../UpdaterDownloadProgress";
import { isSourceSyncVisible } from "../../../hooks/useUpdaterSync";
import type { UseUpdaterApi } from "../../../hooks/useUpdater";

interface UpdateModalProps {
  open: boolean;
  currentVersion: string | null;
  newVersion: string | null;
  releaseNotes: string | null;
  onClose: () => void;
  updater: UseUpdaterApi;
}

// Noir variant — changelog + in-app installer update (release-page fallback).
export const UpdateModalNoir = ({
  open,
  currentVersion,
  newVersion,
  releaseNotes,
  onClose,
  updater,
}: UpdateModalProps) => {
  const { t } = useI18n();
  if (!open) return null;

  const action = describeUpdaterAction(updater);

  const renderPrimaryActions = () => {
    switch (action.kind) {
      case "update-now":
        return (
          <button
            type="button"
            onClick={() => void updater.downloadUpdate()}
            className={btnPrimary}
          >
            {t("update.modal.updateNow")}
          </button>
        );
      case "restart-install":
        return (
          <button
            type="button"
            onClick={() => void updater.installUpdate()}
            className={btnPrimary}
          >
            {t("update.modal.restartToUpdate")}
          </button>
        );
      case "update-error":
        return (
          <>
            <button
              type="button"
              onClick={() => void updater.openReleasePage()}
              className={btnGhost}
            >
              {t("update.modal.openReleasePage")}
            </button>
            <button
              type="button"
              onClick={() => void updater.downloadUpdate()}
              className={btnPrimary}
            >
              {t("update.modal.retryUpdate")}
            </button>
          </>
        );
      case "release-page":
        return (
          <button
            type="button"
            onClick={() => void updater.openReleasePage()}
            className={btnGhost}
          >
            {t("update.modal.openReleasePage")}
          </button>
        );
      default:
        return null;
    }
  };

  return (
    <KomaDialog
      open
      onClose={onClose}
      layerClassName="fixed inset-0 z-[150] flex items-center justify-center bg-ink/85 p-4 backdrop-blur-md"
      modalClassName="glass panel-cut halftone relative flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden"
      labelledBy="update-modal-noir-title"
    >
      <span
        aria-hidden
        className="absolute left-0 top-0 z-10 h-[3px] w-full bg-gradient-to-r from-crimson via-crimson/40 to-transparent"
      />
      <span
        aria-hidden
        className="v-text pointer-events-none absolute right-2 top-6 select-none font-display text-base font-black tracking-widest text-paper/[0.06]"
      >
        アップデート
      </span>

      {/* Header */}
      <header className="flex items-start justify-between gap-3 px-6 pb-4 pt-6">
        <div className="flex min-w-0 items-start gap-3.5 pe-4">
          <m.span
            aria-hidden
            initial={{ rotate: -8, scale: 0.8 }}
            animate={{ rotate: 0, scale: 1 }}
            transition={{ type: "spring", stiffness: 320, damping: 18, delay: 0.12 }}
            className="panel-cut-sm flex h-11 w-11 shrink-0 items-center justify-center border-2 border-crimson bg-crimson/10 text-crimson"
          >
            <RefreshCcw size={17} strokeWidth={2.5} />
          </m.span>
          <div className="min-w-0">
            <p className="kicker">// PATCH INBOUND</p>
            <h2
              id="update-modal-noir-title"
              className="font-display text-lg font-black uppercase tracking-tight text-paper"
            >
              {t("update.modal.title")}
            </h2>
            <p className="mt-1.5 flex items-center gap-2 font-mono text-[10px]">
              <span className="border border-paper/20 px-2 py-0.5 text-paper/50">
                {currentVersion
                  ? t("update.versionPrefix", { version: currentVersion })
                  : t("update.modal.unknownVersion")}
              </span>
              <span aria-hidden className="text-crimson">
                ▸▸
              </span>
              <span className="stamp !text-[10px]">
                {newVersion
                  ? t("update.versionPrefix", { version: newVersion })
                  : t("update.modal.unknownVersion")}
              </span>
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label={t("update.modal.closeAria")}
          className="panel-cut-sm shrink-0 border border-paper/15 p-1.5 text-paper/45 transition-colors hover:border-crimson/50 hover:text-crimson"
        >
          <X size={12} />
        </button>
      </header>

      {/* Body */}
      <div className="koma-noir-scrollbar flex-1 overflow-y-auto px-6 pb-4">
        <p className="mb-2 flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.24em] text-paper/40">
          <FileText size={10} className="text-crimson" /> {t("update.modal.releaseNotes")}
        </p>
        <div className="panel-cut-sm koma-noir-scrollbar max-h-56 overflow-y-auto border border-paper/10 bg-ink/60 p-3.5">
          {releaseNotes ? (
            <LazyReleaseNotesMarkdown markdown={releaseNotes} />
          ) : (
            <p className="font-mono text-[10px] uppercase tracking-wider text-paper/30">
              {t("update.modal.releaseNotesEmpty")}
            </p>
          )}
        </div>

        {isSourceSyncVisible() && <SyncPanelNoir />}
      </div>

      {/* Footer */}
      <footer className="flex flex-col gap-3 border-t border-paper/10 px-6 py-4">
        {action.kind === "download-progress" && <UpdaterDownloadProgress />}

        {action.kind === "update-error" && (
          <div
            role="alert"
            className="flex items-start gap-2 border-l-2 border-crimson bg-crimson/8 px-3 py-2 font-mono text-[11px] text-crimson"
          >
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            <div className="min-w-0 text-paper/80">
              {action.message ?? t("update.modal.retryUpdate")}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>
            {t("update.modal.laterAction")}
          </button>
          {renderPrimaryActions()}
        </div>
      </footer>
    </KomaDialog>
  );
};

export default UpdateModalNoir;
