import { useMemo } from "react";
import { AlertTriangle, CheckCircle2, Download, ExternalLink, FolderOpen, Info, Layers, RefreshCcw, RotateCcw, Star, Trash2, X } from "lucide-react";

import { useEffectiveHardware } from "../../hooks/useEffectiveHardware";
import {
  GRADES,
  evaluateAndRankStageModels,
  getMemoryUsageStyle,
  usesUnifiedMemory,
  type ModelEvaluation,
} from "../../models/hardware-compatibility";
import { formatBytes, estimateModelRequiredDiskBytes } from "../../models/model-storage";
import { useModelStorageLocation } from "../../hooks/useModelManager";
import type { DiskSpaceInfo, ModelInstallState, TranslationModel } from "../../models/types";
import { useI18n } from "../../i18n";
import { KomaDialog } from "@koma/ui/components/dialog";
import { HardwareProfileBar } from "./HardwareProfileBar";
import styles from "./styles.module.css";

import { desktopBridge } from "@/lib/desktop-bridge";
interface EnhanceImageModelManagerModalProps {
  open: boolean;
  diskSpace: DiskSpaceInfo | null;
  entries: Record<string, ModelInstallState>;
  selectedModelId: string;
  onClose: () => void;
  onSelectModel: (modelId: string) => void;
  onInstallModel: (modelId: string) => Promise<void>;
  onUpdateModel: (modelId: string) => Promise<void>;
  onUninstallModel: (modelId: string) => Promise<void>;
  onRetryModel: (modelId: string) => Promise<void>;
  onCancelModel: (modelId: string) => Promise<void>;
  onImportModel: (model: TranslationModel) => Promise<void>;
}

const sortEntries = (
  entries: ModelInstallState[],
  evaluations: Map<string, ModelEvaluation>,
): ModelInstallState[] =>
  [...entries].sort((a, b) => {
    const evA = evaluations.get(a.model.id);
    const evB = evaluations.get(b.model.id);
    const recDiff =
      Number(Boolean(evB?.recommendedForHardware && !evB.aboveHardware)) -
      Number(Boolean(evA?.recommendedForHardware && !evA.aboveHardware));
    if (recDiff !== 0) return recDiff;
    const rankDiff = (evB?.rank ?? 0) - (evA?.rank ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return a.model.name.localeCompare(b.model.name, "pt-BR");
  });

const openModelDocs = (url: string): void => {
  const openCommunityLink = desktopBridge.desktop?.openCommunityLink;
  if (openCommunityLink) {
    void openCommunityLink(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
};

export const EnhanceImageModelManagerModal = ({
  open,
  diskSpace,
  entries,
  selectedModelId,
  onClose,
  onSelectModel,
  onInstallModel,
  onUpdateModel,
  onUninstallModel,
  onRetryModel,
  onCancelModel,
  onImportModel,
}: EnhanceImageModelManagerModalProps) => {
  const { t, translateDynamic } = useI18n();
  const storage = useModelStorageLocation();
  const { effectiveHardware } = useEffectiveHardware();
  const enhanceEntries = useMemo(
    () => Object.values(entries).filter((entry) => entry.model.stage === "enhanceImage"),
    [entries],
  );
  const enhanceEvaluations = useMemo(
    () =>
      evaluateAndRankStageModels(
        enhanceEntries.map((entry) => entry.model),
        effectiveHardware,
      ),
    [effectiveHardware, enhanceEntries],
  );
  const usesRamPool =
    usesUnifiedMemory(effectiveHardware) || effectiveHardware.estimatedVRAM === null;
  const statusLabel = (entry: ModelInstallState): string => {
    if (entry.status === "installed") return t("modelManager.status.installed");
    if (entry.status === "update_available") return t("modelManager.status.updateAvailable");
    if (entry.status === "downloading") return t("modelManager.status.downloading");
    if (entry.status === "queued") return t("modelManager.status.queued");
    if (entry.status === "verifying") return t("modelManager.status.verifying");
    if (entry.status === "failed") return t("modelManager.status.failed");
    if (entry.status === "cancelled") return t("modelManager.status.cancelled");
    if (entry.status === "incomplete") return t("modelManager.status.incomplete");
    return t("modelManager.status.notInstalled");
  };
  if (!open) {
    return null;
  }

  const installableEntries = sortEntries(
    enhanceEntries.filter((entry) => entry.model.installStrategy !== "manual_import"),
    enhanceEvaluations,
  );
  const importEntries = sortEntries(
    enhanceEntries.filter((entry) => entry.model.installStrategy === "manual_import"),
    enhanceEvaluations,
  );

  return (
    <KomaDialog
      open
      onClose={onClose}
      layerClassName={styles.backdrop ?? ""}
      modalClassName={styles.modal}
      labelledBy="enhance-mm-title"
    >
        <header className={styles.header}>
          <div className={styles.headerTitle}>
            <Layers size={18} />
            <div>
              <h2 id="enhance-mm-title">{t("modelManager.enhance.title")}</h2>
              <p>{t("modelManager.enhance.description")}</p>
              <p>
                {t("modelManager.enhance.freeSpace")}: {diskSpace ? formatBytes(diskSpace.freeBytes) : t("modelManager.enhance.notChecked")}
              </p>
              {storage.canChangeLocation && (
                <div className={styles.storageWrap}>
                  <div className={styles.storageRow}>
                    <FolderOpen size={11} className={styles.storageIcon} />
                    <span className={styles.storagePath} title={storage.activePath ?? undefined}>
                      {storage.activePath ?? t("modelManager.storage.label")}
                    </span>
                    {storage.isCustom && (
                      <span className={styles.storageBadge}>{t("modelManager.storage.customBadge")}</span>
                    )}
                    <div className={styles.storageActions}>
                      <button
                        type="button"
                        className={styles.storageBtn}
                        onClick={() => void storage.chooseFolder()}
                        disabled={storage.changingStorageDir || storage.hasActiveDownload}
                      >
                        {storage.changingStorageDir
                          ? t("modelManager.storage.changing")
                          : t("modelManager.storage.change")}
                      </button>
                      {storage.isCustom && (
                        <button
                          type="button"
                          className={styles.storageBtn}
                          onClick={() => void storage.resetFolder()}
                          disabled={storage.changingStorageDir || storage.hasActiveDownload}
                        >
                          <RotateCcw size={10} />
                          <span>{t("modelManager.storage.reset")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {storage.storageDirError && (
                    <p className={styles.storageError} role="alert">{storage.storageDirError}</p>
                  )}
                </div>
              )}
            </div>
          </div>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label={t("modelManager.enhance.closeAria")}>
            <X size={16} />
          </button>
        </header>

        <HardwareProfileBar />

        <div className={styles.body}>
          <section className={styles.catalogSection}>
            <div className={styles.catalogHeader}>
              <h3>{t("modelManager.enhance.directInstall")}</h3>
              <p>{t("modelManager.enhance.directInstallDesc")}</p>
            </div>
            <div className={styles.modelGrid}>
              {installableEntries.map((entry) => {
                const selected = selectedModelId === entry.model.id;
                const canUse = entry.status === "installed" || entry.status === "update_available";
                const ev = enhanceEvaluations.get(entry.model.id);
                const gradeInfo = ev ? GRADES[ev.grade] : null;
                return (
                  <article key={entry.model.id} className={[styles.modelCard, selected ? styles.modelCardFocused : ""].filter(Boolean).join(" ")}>
                    <header className={styles.modelCardHeader}>
                      <div>
                        <h4 className={styles.modelCardTitle}>
                          {entry.model.name}
                          {ev?.recommendedForHardware && !ev.aboveHardware && (
                            <span className={styles.recommendedBadge}>
                              <Star size={7} /> {t("modelCard.recommended")}
                            </span>
                          )}
                          {ev && gradeInfo && ev.grade !== "?" && (
                            <span
                              className={styles.gradeBadge}
                              style={{
                                borderColor: `${gradeInfo.color}66`,
                                backgroundColor: `${gradeInfo.color}1a`,
                                color: gradeInfo.color,
                              }}
                              title={t("modelCard.compat.scoreTooltip", { score: ev.score })}
                            >
                              <strong>{gradeInfo.letter}</strong> {t(gradeInfo.labelKey)}
                            </span>
                          )}
                        </h4>
                        {ev?.aboveHardware && (
                          <span className={styles.vramBadge} title={t("modelCard.badge.aboveHardware")}>
                            <AlertTriangle size={10} /> {t("modelCard.badge.aboveHardware")}
                          </span>
                        )}
                        <p className={styles.modelCardMeta}>
                          {entry.model.fileSize} • {entry.model.requirements.gpu ? "GPU" : "CPU"} • {entry.model.speed}
                        </p>
                        {ev && ev.grade !== "?" && (
                          <p className={styles.compatMeta}>
                            <span>{ev.vramNeededGB.toFixed(1)} GB</span>
                            {ev.memPct !== null && (() => {
                              const usageStyle = getMemoryUsageStyle(ev.memPct);
                              return (
                                <span
                                  className={styles.memUsageBadge}
                                  style={{
                                    borderColor: `${usageStyle.color}66`,
                                    backgroundColor: `${usageStyle.color}1a`,
                                    color: usageStyle.color,
                                  }}
                                >
                                  {t(
                                    usesRamPool
                                      ? "modelCard.compat.ramUsage"
                                      : "modelCard.compat.vramUsage",
                                    { pct: ev.memPct },
                                  )}
                                </span>
                              );
                            })()}
                          </p>
                        )}
                      </div>
                    </header>
                    <p className={styles.modelCardDescription}>{translateDynamic(entry.model.description)}</p>
                    <p className={styles.modelCardMeta}>
                      {t("modelManager.enhance.statusLabel")}: {statusLabel(entry)} • {t("modelManager.enhance.estimatedDisk")}: {formatBytes(estimateModelRequiredDiskBytes(entry.model))}
                    </p>
                    {entry.model.notes ? <p className={styles.modelCardMeta}>{entry.model.notes}</p> : null}
                    <div className={styles.modelCardFooter}>
                      <div className={styles.actionsSlot}>
                        {canUse ? (
                          <button type="button" className={styles.ghostButton} onClick={() => onSelectModel(entry.model.id)} disabled={selected}>
                            <CheckCircle2 size={14} /> {selected ? t("modelManager.actions.selected") : t("modelManager.actions.useModel")}
                          </button>
                        ) : null}
                        {entry.status === "installed" ? (
                          <button type="button" className={styles.ghostButton} onClick={() => void onUninstallModel(entry.model.id)}>
                            <Trash2 size={14} /> {t("modelManager.actions.uninstall")}
                          </button>
                        ) : entry.status === "update_available" ? (
                          <button type="button" className={styles.primaryButton} onClick={() => void onUpdateModel(entry.model.id)}>
                            <RefreshCcw size={14} /> {t("modelManager.actions.update")}
                          </button>
                        ) : entry.status === "queued" || entry.status === "downloading" || entry.status === "verifying" ? (
                          <button type="button" className={styles.warningButton} onClick={() => void onCancelModel(entry.model.id)}>
                            {t("stitch.workspace.cancel")}
                          </button>
                        ) : entry.status === "failed" || entry.status === "cancelled" || entry.status === "incomplete" ? (
                          <button type="button" className={styles.primaryButton} onClick={() => void onRetryModel(entry.model.id)}>
                            <RefreshCcw size={14} /> {t("modelManager.actions.retry")}
                          </button>
                        ) : (
                          <button type="button" className={styles.primaryButton} onClick={() => void onInstallModel(entry.model.id)}>
                            <Download size={14} /> {t("modelManager.actions.install")}
                          </button>
                        )}
                        {entry.model.docsUrl ? (
                          <button
                            type="button"
                            className={styles.ghostButton}
                            onClick={() => openModelDocs(entry.model.docsUrl ?? "")}
                          >
                            <ExternalLink size={14} /> {t("modelManager.actions.source")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          <section className={styles.catalogSection}>
            <div className={styles.catalogHeader}>
              <h3>{t("modelManager.enhance.manualImport")}</h3>
              <p>{t("modelManager.enhance.manualImportDesc")}</p>
            </div>
            <div className={styles.modelGrid}>
              {importEntries.map((entry) => {
                const selected = selectedModelId === entry.model.id;
                const canUse = entry.status === "installed" || entry.status === "update_available";
                const ev = enhanceEvaluations.get(entry.model.id);
                const gradeInfo = ev ? GRADES[ev.grade] : null;
                return (
                  <article key={entry.model.id} className={[styles.modelCard, selected ? styles.modelCardFocused : ""].filter(Boolean).join(" ")}>
                    <header className={styles.modelCardHeader}>
                      <div>
                        <h4 className={styles.modelCardTitle}>
                          {entry.model.name}
                          {ev?.recommendedForHardware && !ev.aboveHardware && (
                            <span className={styles.recommendedBadge}>
                              <Star size={7} /> {t("modelCard.recommended")}
                            </span>
                          )}
                          {ev && gradeInfo && ev.grade !== "?" && (
                            <span
                              className={styles.gradeBadge}
                              style={{
                                borderColor: `${gradeInfo.color}66`,
                                backgroundColor: `${gradeInfo.color}1a`,
                                color: gradeInfo.color,
                              }}
                              title={t("modelCard.compat.scoreTooltip", { score: ev.score })}
                            >
                              <strong>{gradeInfo.letter}</strong> {t(gradeInfo.labelKey)}
                            </span>
                          )}
                        </h4>
                        <p className={styles.modelCardMeta}>
                          {t("modelManager.enhance.importOnnxBadge")} • {entry.model.fileSize} • {entry.model.speed}
                        </p>
                      </div>
                    </header>
                    <p className={styles.modelCardDescription}>{translateDynamic(entry.model.description)}</p>
                    <p className={styles.modelCardMeta}>{t("modelManager.enhance.statusLabel")}: {statusLabel(entry)}</p>
                    {entry.model.notes ? <p className={styles.modelCardMeta}>{entry.model.notes}</p> : null}
                    <div className={styles.modelCardFooter}>
                      <div className={styles.actionsSlot}>
                        {canUse ? (
                          <button type="button" className={styles.ghostButton} onClick={() => onSelectModel(entry.model.id)} disabled={selected}>
                            <CheckCircle2 size={14} /> {selected ? t("modelManager.actions.selected") : t("modelManager.actions.useModel")}
                          </button>
                        ) : null}
                        <button type="button" className={styles.primaryButton} onClick={() => void onImportModel(entry.model)}>
                          <FolderOpen size={14} /> {canUse ? t("modelManager.enhance.reimportOnnx") : t("modelManager.enhance.importOnnx")}
                        </button>
                        {entry.status === "installed" || entry.status === "update_available" ? (
                          <button type="button" className={styles.ghostButton} onClick={() => void onUninstallModel(entry.model.id)}>
                            <Trash2 size={14} /> {t("modelManager.actions.uninstall")}
                          </button>
                        ) : null}
                        {entry.model.docsUrl ? (
                          <button
                            type="button"
                            className={styles.ghostButton}
                            onClick={() => openModelDocs(entry.model.docsUrl ?? "")}
                          >
                            <ExternalLink size={14} /> {t("modelManager.actions.source")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </section>

          <div className={styles.emptyHint}>
            <Info size={14} style={{ marginRight: 6 }} />
            {t("modelManager.enhance.pthHint")} <code>.pth</code>, {t("modelManager.enhance.pthHintSuffix")}
          </div>
        </div>
    </KomaDialog>
  );
};

export default EnhanceImageModelManagerModal;
