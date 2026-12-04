import { useMemo, useState, type ReactNode } from 'react';
import { Layers, X, CheckCircle2, AlertTriangle, Sparkles, Plus } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useMiniBackendRuntimeStatus } from '../../hooks/useMiniBackendRuntimeStatus';
import { isMiniBackendRuntimeServing, isMiniBackendRuntimeStarting } from '../../utils/miniBackendRuntime';
import { KomaDialog } from '@koma/ui/components/dialog';

import {
  computeRequiredBytesWithSlack,
  estimateModelRequiredDiskBytes,
  formatBytes,
} from '../../models/model-storage';
import { listRegistryLanguages, modelStageLabel } from '../../models/translation-models-registry';
import { isLocalModelOptionKey } from '../../models/aioStageCatalog.data';
import type {
  AioLocalModelStage,
  DiskSpaceInfo,
  ModelFilterState,
  ModelInstallState,
} from '../../models/types';
import { useEffectiveHardware } from '../../hooks/useEffectiveHardware';
import {
  evaluateAndRankStageModels,
  type CompatibilityFilter,
  type ModelEvaluation,
  type ModelSortOrder,
} from '../../models/hardware-compatibility';
import { DiskSpaceIndicator } from './DiskSpaceIndicator';
import { HardwareProfileBar } from './HardwareProfileBar';
import { InstallAllConfirmation } from './InstallAllConfirmation';
import { ModelCard } from './ModelCard';
import { ModelFilters } from './ModelFilters';
import { ALL_AIO_LOCAL_STAGES, buildMultiStageInstallSummary } from './recommendedInstall';
import StageModelGuideCard, { isGuideStage } from '../dashboard/StageModelGuideCard';
import styles from './styles.module.css';

export interface ModelManagerModalProps {
  open: boolean;
  entries: Record<string, ModelInstallState>;
  diskSpace: DiskSpaceInfo | null;
  installedCount: number;
  totalCount: number;
  updatesCount: number;
  installedSizeBytes: number;
  checkingRemoteUpdates: boolean;
  lastRemoteCheckAt: number | null;
  defaultLanguageFilter: string;
  defaultTargetLanguage?: string;
  focusedModelId: string | null;
  selectedModelId: string;
  selectionStage: AioLocalModelStage;
  selectionStageLabel?: string;
  localStageFilter?: AioLocalModelStage | null;
  enableCloudCatalog?: boolean;
  initialSourceFilter?: ModelFilterState['source'];
  hideSourceToggle?: boolean;
  hideLanguageFilter?: boolean;
  hideStatusFilter?: boolean;
  hideFooter?: boolean;
  hideHeaderMeta?: boolean;
  freeProviderSection?: ReactNode;
  customProfilesSection?: ReactNode;
  batch: {
    active: boolean;
    total: number;
    completed: number;
    cancelled: boolean;
  };
  onClose: () => void;
  onSetLanguageFilter: (language: string) => void;
  onInstallModel: (modelId: string) => Promise<void>;
  onUpdateModel: (modelId: string) => Promise<void>;
  onUninstallModel: (modelId: string) => Promise<void>;
  onRetryModel: (modelId: string) => Promise<void>;
  onCancelModel: (modelId: string) => Promise<void>;
  onSelectModel: (modelKey: string) => void;
  onInstallAll: (modelIds?: string[]) => Promise<unknown>;
  onCancelAll: () => Promise<void>;
  onCheckUpdatesNow: () => Promise<void>;
}

const statusMatchesFilter = (
  entry: ModelInstallState,
  status: ModelFilterState['status'],
) => {
  if (status === 'all') return true;
  if (status === 'installed')
    return entry.status === 'installed' || entry.status === 'update_available';
  if (status === 'update_available') return entry.status === 'update_available';
  return (
    entry.status === 'not_installed' ||
    entry.status === 'failed' ||
    entry.status === 'incomplete'
  );
};

const languageMatchesFilter = (entry: ModelInstallState, lang: string) => {
  if (lang === 'all') return true;
  return (
    entry.model.sourceLanguages.includes('*') ||
    entry.model.sourceLanguages
      .map((l) => l.toLowerCase())
      .includes(lang.toLowerCase())
  );
};

const compatibilityMatchesFilter = (
  ev: ModelEvaluation | undefined,
  filter: CompatibilityFilter,
): boolean => {
  if (filter === 'all' || !ev) return true;
  if (filter === 'recommended') return ev.recommendedForHardware && !ev.aboveHardware;
  return (
    ev.status === 'can-run' ||
    ev.status === 'tight' ||
    ev.status === 'can-run-slow' ||
    ev.status === 'unknown'
  );
};

const sortEntriesByOrder = (
  list: ModelInstallState[],
  evaluations: Map<string, ModelEvaluation>,
  order: ModelSortOrder,
): ModelInstallState[] => {
  return [...list].sort((a, b) => {
    const evA = evaluations.get(a.model.id);
    const evB = evaluations.get(b.model.id);
    if (order === 'name') return a.model.name.localeCompare(b.model.name);
    if (order === 'vram_asc') {
      const diff = (evA?.vramNeededGB ?? 0) - (evB?.vramNeededGB ?? 0);
      return diff !== 0 ? diff : a.model.name.localeCompare(b.model.name);
    }
    if (order === 'grade') {
      const diff = (evB?.score ?? 0) - (evA?.score ?? 0);
      return diff !== 0 ? diff : (evB?.rank ?? 0) - (evA?.rank ?? 0);
    }
    const recDiff =
      Number(Boolean(evB?.recommendedForHardware && !evB.aboveHardware)) -
      Number(Boolean(evA?.recommendedForHardware && !evA.aboveHardware));
    if (recDiff !== 0) return recDiff;
    const rankDiff = (evB?.rank ?? 0) - (evA?.rank ?? 0);
    return rankDiff !== 0 ? rankDiff : a.model.name.localeCompare(b.model.name);
  });
};

export const ModelManagerModalClassic = ({
  open,
  entries,
  diskSpace,
  installedCount,
  totalCount,
  updatesCount,
  installedSizeBytes,
  checkingRemoteUpdates,
  lastRemoteCheckAt,
  defaultLanguageFilter,
  defaultTargetLanguage,
  focusedModelId,
  selectedModelId,
  selectionStage,
  selectionStageLabel,
  localStageFilter = null,
  enableCloudCatalog = true,
  initialSourceFilter,
  hideSourceToggle = false,
  hideLanguageFilter = false,
  hideStatusFilter = false,
  hideFooter = false,
  hideHeaderMeta = false,
  freeProviderSection,
  customProfilesSection,
  batch,
  onClose,
  onSetLanguageFilter,
  onInstallModel,
  onUpdateModel,
  onUninstallModel,
  onRetryModel,
  onCancelModel,
  onSelectModel,
  onInstallAll,
  onCancelAll,
  onCheckUpdatesNow,
}: ModelManagerModalProps) => {
  const { t, localeTag } = useI18n();
  const { effectiveHardware } = useEffectiveHardware();
  const runtimeState = useMiniBackendRuntimeStatus();
  const runtimeOffline =
    runtimeState !== null && !isMiniBackendRuntimeServing(runtimeState.status);
  const runtimeStarting =
    runtimeState !== null && isMiniBackendRuntimeStarting(runtimeState.status);
  const [showConfirm, setShowConfirm] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<ModelFilterState['source']>(
    initialSourceFilter ?? (enableCloudCatalog ? 'all' : 'local'),
  );
  const [statusFilter, setStatusFilter] =
    useState<ModelFilterState['status']>('all');
  const [compatibilityFilter, setCompatibilityFilter] =
    useState<CompatibilityFilter>('all');
  const [sortOrder, setSortOrder] = useState<ModelSortOrder>('recommended');
  const [showCustom, setShowCustom] = useState(false);

  const languageFilter = defaultLanguageFilter || 'all';
  const effectiveSource = enableCloudCatalog ? sourceFilter : 'local';
  const languageOptions = useMemo(() => listRegistryLanguages(), []);
  const filters = useMemo(
    () => ({ source: effectiveSource, language: languageFilter, status: statusFilter }),
    [effectiveSource, languageFilter, statusFilter],
  );

  const [prevOpen, setPrevOpen] = useState(open);
  const [prevCustomProfiles, setPrevCustomProfiles] =
    useState(customProfilesSection);
  if (prevOpen !== open || prevCustomProfiles !== customProfilesSection) {
    setPrevOpen(open);
    setPrevCustomProfiles(customProfilesSection);
    if (!open || !customProfilesSection) setShowCustom(false);
  }

  const stageLocalEntries = useMemo(() => {
    if (effectiveSource === 'cloud') return [];
    return Object.values(entries).filter((e) => {
      if (localStageFilter && e.model.stage !== localStageFilter) return false;
      if (!languageMatchesFilter(e, languageFilter)) return false;
      return true;
    });
  }, [effectiveSource, entries, languageFilter, localStageFilter]);

  const stageEvaluations = useMemo(
    () =>
      evaluateAndRankStageModels(
        stageLocalEntries.map((e) => e.model),
        effectiveHardware,
      ),
    [effectiveHardware, stageLocalEntries],
  );

  const filteredLocal = useMemo(() => {
    const matched = stageLocalEntries.filter(
      (e) =>
        statusMatchesFilter(e, statusFilter) &&
        compatibilityMatchesFilter(stageEvaluations.get(e.model.id), compatibilityFilter),
    );
    return sortEntriesByOrder(matched, stageEvaluations, sortOrder);
  }, [
    compatibilityFilter,
    sortOrder,
    stageEvaluations,
    stageLocalEntries,
    statusFilter,
  ]);

  const hasLocal = filteredLocal.length > 0;

  const multiStageSummary = useMemo(() => {
    return buildMultiStageInstallSummary(
      entries,
      ALL_AIO_LOCAL_STAGES,
      languageFilter,
      defaultTargetLanguage,
      estimateModelRequiredDiskBytes,
      effectiveHardware,
    );
  }, [defaultTargetLanguage, effectiveHardware, entries, languageFilter]);

  const eligibleStages = useMemo(
    () =>
      ALL_AIO_LOCAL_STAGES.filter((stage) =>
        multiStageSummary.eligibleModelIds.some(
          (id) => entries[id]?.model.stage === stage,
        ),
      ),
    [entries, multiStageSummary.eligibleModelIds],
  );

  const blockedReason = useMemo(() => {
    if (!multiStageSummary.eligibleModelIds.length)
      return t('modelManager.modal.noEligible');
    const requiredBytes = computeRequiredBytesWithSlack(multiStageSummary.requiredBytes);
    if (diskSpace && diskSpace.freeBytes < requiredBytes)
      return t('modelManager.modal.notEnoughSpace', { space: formatBytes(requiredBytes) });
    return null;
  }, [diskSpace, multiStageSummary, t]);

  if (!open) return null;

  return (
    <>
      <KomaDialog
        open
        onClose={onClose}
        layerClassName={styles.backdrop ?? ""}
        modalClassName={styles.modal}
        labelledBy="mm-title"
      >
        <header className={styles.header}>
          <div className={styles.headerTitle}>
            <span className={styles.headerIcon} aria-hidden="true">
              <Layers size={16} />
            </span>
            <div className={styles.headerText}>
              <h2 id="mm-title">{t('modelManager.modal.title')}</h2>
              <p>
                {selectionStageLabel ?? 'AIO'}
                {lastRemoteCheckAt && (
                  <>
                    {' '}
                    · {t('modelManager.modal.verified')}{' '}
                    {new Date(lastRemoteCheckAt).toLocaleTimeString(localeTag, {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </>
                )}
              </p>
              {!hideHeaderMeta && (
                <div className={styles.headerMeta}>
                  <span className={styles.headerChipInstalled}>
                    <CheckCircle2 size={9} /> {installedCount}/{totalCount}
                  </span>
                  {updatesCount > 0 ? (
                    <span className={styles.headerChipUpdates}>
                      <AlertTriangle size={9} /> {t('toolbar.modelSelect.updates_other', { count: updatesCount })}
                    </span>
                  ) : (
                    <span className={styles.headerChipOk}>{t('modelManager.modal.upToDate')}</span>
                  )}
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            className={styles.closeButton}
            onClick={onClose}
            aria-label={t('modelManager.modal.closeAria')}
          >
            <X size={14} />
          </button>
        </header>

        {runtimeOffline && (
          <div
            className={styles.runtimeBanner}
            role="status"
          >
            <span className={styles.runtimeBannerIcon} aria-hidden="true">⚠</span>
            <div>
              <p className={styles.runtimeBannerTitle}>
                {t(runtimeStarting ? 'modelManager.runtimeBanner.startingTitle' : 'modelManager.runtimeBanner.offlineTitle')}
              </p>
              <p className={styles.runtimeBannerBody}>
                {t(runtimeStarting ? 'modelManager.runtimeBanner.startingBody' : 'modelManager.runtimeBanner.offlineBody')}
              </p>
            </div>
          </div>
        )}

        {effectiveSource !== 'cloud' && <HardwareProfileBar />}

        <ModelFilters
          filters={filters}
          languages={languageOptions}
          allowCloud={enableCloudCatalog}
          hideSourceToggle={hideSourceToggle}
          hideLanguageFilter={hideLanguageFilter}
          hideStatusFilter={hideStatusFilter}
          compatibilityFilter={effectiveSource !== 'cloud' ? compatibilityFilter : undefined}
          sortOrder={effectiveSource !== 'cloud' ? sortOrder : undefined}
          onSourceChange={setSourceFilter}
          onLanguageChange={onSetLanguageFilter}
          onStatusChange={setStatusFilter}
          onCompatibilityFilterChange={setCompatibilityFilter}
          onSortOrderChange={setSortOrder}
        />

        <div className={styles.body}>
          {effectiveSource !== 'cloud' && (
            <section className={styles.catalogSection}>
              <header className={styles.catalogHeader}>
                <h3>{t('modelManager.modal.localModels')}</h3>
                <p>{t('modelManager.modal.localDesc')}</p>
              </header>

              {isGuideStage(localStageFilter) && (
                <StageModelGuideCard stage={localStageFilter} compact className="mb-3" />
              )}

              <div className={styles.modelGrid}>
                {filteredLocal.map((entry) => (
                  <ModelCard
                    key={entry.model.id}
                    entry={entry}
                    evaluation={stageEvaluations.get(entry.model.id)}
                    focused={
                      focusedModelId === entry.model.id ||
                      selectedModelId === entry.model.id
                    }
                    selected={selectedModelId === entry.model.id}
                    selectable={
                      entry.model.stage === selectionStage &&
                      (selectionStage === 'imageEdit' ||
                        selectionStage === 'enhanceImage' ||
                        isLocalModelOptionKey(entry.model.id))
                    }
                    onInstall={onInstallModel}
                    onUpdate={onUpdateModel}
                    onUninstall={onUninstallModel}
                    onRetry={onRetryModel}
                    onCancel={onCancelModel}
                    onSelect={onSelectModel}
                  />
                ))}
              </div>

              {!hasLocal && (
                <div className={styles.emptyHint}>
                  {t('modelManager.modal.noLocal')}
                </div>
              )}
            </section>
          )}

          {enableCloudCatalog && effectiveSource !== 'local' && (
            <section className={styles.catalogSection}>
              <header className={styles.catalogHeader}>
                <div className={styles.catalogHeaderActions}>
                  <div>
                    <h3>{t('modelManager.modal.cloudModels')}</h3>
                    <p>{t('modelManager.modal.cloudDesc')}</p>
                  </div>
                  <div className={styles.cloudCatalogActions}>
                    {customProfilesSection && (
                      <button
                        type="button"
                        className={styles.addCustomButton}
                        onClick={() => setShowCustom((p) => !p)}
                      >
                        <Plus size={12} />
                        {showCustom ? t('modelManager.modal.hideCustom') : t('modelManager.modal.addCustom')}
                      </button>
                    )}
                  </div>
                </div>
              </header>

              {showCustom && customProfilesSection && (
                <div className={styles.customProfilesWrap}>
                  {customProfilesSection}
                </div>
              )}

              {freeProviderSection && (
                <div className={styles.freeProviderSectionWrap}>
                  <div className={styles.freeProviderSectionTitle}>
                    <Sparkles size={12} />
                    <span>Cloud Providers / BYOK</span>
                  </div>
                  {freeProviderSection}
                </div>
              )}

              {!freeProviderSection && (
                <div className={styles.emptyHint}>
                  {t('modelManager.modal.noCloud')}
                </div>
              )}
            </section>
          )}
        </div>

        {!hideFooter && (
          <footer className={styles.footer}>
            <DiskSpaceIndicator
              diskSpace={diskSpace}
              installedCount={installedCount}
              totalCount={totalCount}
              installedSizeBytes={installedSizeBytes}
            />

            <div className={styles.footerActions}>
              <button
                type="button"
                className={styles.ghostButton}
                onClick={() => void onCheckUpdatesNow()}
                disabled={checkingRemoteUpdates}
              >
                {checkingRemoteUpdates ? t('modelManager.modal.checking') : t('modelManager.modal.checkUpdates')}
              </button>

              <button
                type="button"
                className={styles.warningButton}
                onClick={() => setShowConfirm(true)}
                disabled={batch.active || multiStageSummary.eligibleModelIds.length === 0}
              >
                {eligibleStages.length > 1
                  ? t('modelManager.installAll.multiStage.label')
                  : t('modelManager.modal.installAll')}
              </button>

              {batch.active && (
                <div className={styles.batchProgressWrap}>
                  <span className={styles.batchProgressText}>
                    {batch.completed}/{batch.total}
                  </span>
                  <div className={styles.batchProgressBar}>
                    <div
                      className={styles.batchProgressFill}
                      style={{
                        width: `${batch.total > 0 ? (batch.completed / batch.total) * 100 : 0}%`,
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className={styles.ghostButton}
                    onClick={() => void onCancelAll()}
                  >
                    {t('modelManager.modal.cancel')}
                  </button>
                </div>
              )}
            </div>
          </footer>
        )}
      </KomaDialog>

      {!hideFooter && (
        <InstallAllConfirmation
          open={showConfirm}
          totalBytes={multiStageSummary.totalBytes}
          diskSpace={diskSpace}
          blockedReason={blockedReason}
          stageLabels={eligibleStages.map(modelStageLabel)}
          onCancel={() => setShowConfirm(false)}
          onConfirm={() => {
            setShowConfirm(false);
            void onInstallAll(multiStageSummary.eligibleModelIds);
          }}
        />
      )}
    </>
  );
};

export default ModelManagerModalClassic;
