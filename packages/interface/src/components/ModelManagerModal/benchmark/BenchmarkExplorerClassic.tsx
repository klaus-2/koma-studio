import { BarChart3, X } from "lucide-react";
import { KomaDialog } from "@koma/ui/components/dialog";
import { useI18n } from "../../../i18n";
import {
  BenchmarkExplorerContent,
  type BenchmarkExplorerModalProps,
} from "./BenchmarkExplorerContent";
import styles from "./benchmarkStyles.module.css";

export const BenchmarkExplorerClassic = ({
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
      layerClassName={styles.backdrop ?? ""}
      modalClassName={styles.modal ?? ""}
      labelledBy="benchmark-explorer-title"
    >
      <header className={styles.header}>
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-sky-400/40 bg-sky-500/15 text-sky-400"
          >
            <BarChart3 size={17} />
          </span>
          <div>
            <h2 id="benchmark-explorer-title" className={styles.headerTitle}>
              {t("benchmark.modal.title")}
            </h2>
            <p className={styles.headerSub}>{t("benchmark.modal.subtitle")}</p>
          </div>
        </div>
        <button
          type="button"
          className={styles.closeBtn}
          onClick={onClose}
          aria-label={t("modelManager.modal.closeAria")}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <BenchmarkExplorerContent {...rest} skin="classic" />
    </KomaDialog>
  );
};

export default BenchmarkExplorerClassic;
