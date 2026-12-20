import { BarChart3, X } from "lucide-react";
import { KomaDialog } from "@koma/ui/components/dialog";
import { useI18n } from "../../../i18n";
import {
  BenchmarkExplorerContent,
  type BenchmarkExplorerModalProps,
} from "./BenchmarkExplorerContent";

export const BenchmarkExplorerNoir = ({
  open,
  onClose,
  ...rest
}: BenchmarkExplorerModalProps) => {
  const { t } = useI18n();
  if (!open) return null;

  return (
    <KomaDialog
      open
      onClose={onClose}
      layerClassName="fixed inset-0 z-[135] flex items-center justify-center bg-ink/88 p-3 backdrop-blur-md sm:p-6"
      modalClassName="glass panel-cut halftone relative flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden text-paper"
      labelledBy="benchmark-explorer-title"
    >
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 z-10 h-[3px] w-full bg-gradient-to-r from-azure via-crimson/60 to-transparent"
      />
      <header className="relative flex items-start justify-between gap-4 border-b border-paper/10 px-5 pb-3.5 pt-4 sm:px-6">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="panel-cut-sm flex h-10 w-10 shrink-0 items-center justify-center border-2 border-azure bg-azure/10 text-azure"
          >
            <BarChart3 size={17} strokeWidth={2.2} />
          </span>
          <div>
            <p className="kicker">// BENCHMARK EXPLORER</p>
            <h2
              id="benchmark-explorer-title"
              className="font-display text-lg font-black uppercase tracking-tight text-paper sm:text-xl"
            >
              {t("benchmark.modal.title")}
            </h2>
            <p className="mt-0.5 font-mono text-[10px] tracking-wider text-paper/50">
              {t("benchmark.modal.subtitle")}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("modelManager.modal.closeAria")}
          className="panel-cut-sm hard-hover border border-paper/15 p-2 text-paper/60 hover:border-crimson/50 hover:text-crimson"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <BenchmarkExplorerContent {...rest} skin="noir" />
    </KomaDialog>
  );
};

export default BenchmarkExplorerNoir;
