import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Layers,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { useI18n } from '../../i18n';
import { useMiniBackendRuntimeStatus } from '../../hooks/useMiniBackendRuntimeStatus';
import {
  isMiniBackendRuntimeServing,
  isMiniBackendRuntimeStarting,
} from '../../utils/miniBackendRuntime';
import { modelStageLabel } from '../../models/translation-models-registry';
import { isLocalModelOptionKey } from '../../models/aioStageCatalog.data';
import type { ModelFilterState } from '../../models/types';
import { useEffectiveHardware } from '../../hooks/useEffectiveHardware';
import type {
  CompatibilityFilter,
  ModelSortOrder,
} from '../../models/hardware-compatibility';
import { BenchmarkExplorerModal } from './benchmark/BenchmarkExplorerModal';
import { DiskSpaceIndicator } from './DiskSpaceIndicator';
import { HardwareProfileBar } from './HardwareProfileBar';
import { InstallAllConfirmation } from './InstallAllConfirmation';
import { ModelCard } from './ModelCard';
import { ModelFilters } from './ModelFilters';
import { useModelManagerCatalogState } from './useModelManagerCatalogState';
import StageModelGuideCard, { isGuideStage } from '../dashboard/StageModelGuideCard';
import styles from './styles.module.css';
import type { ModelManagerModalProps } from './ModelManagerModal.types';

export type { ModelManagerModalProps };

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
  const { t, tPlural, localeTag } = useI18n();
  const { effectiveHardware } = useEffectiveHardware();
  const runtimeState = useMiniBackendRuntimeStatus();
  const runtimeOffline =
    runtimeState !== null && !isMiniBackendRuntimeServing(runtimeState.status);
  const runtimeStarting =
    runtimeState !== null && isMiniBackendRuntimeStarting(runtimeState.status);
  const [showConfirm, setShowConfirm] = useState(false);
  const [showBenchmarks, setShowBenchmarks] = useState(false);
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
    if (!open) setShowBenchmarks(false);
  }

  const {
    languageOptions,
    stageEvaluations,
    extensionEntries,
    primaryEntries,
    hasLocal,
    multiStageSummary,
    eligibleStages,
    blockedReason,
  } = useModelManagerCatalogState({
    entries,
    diskSpace,
    effectiveSource,
    languageFilter,
    defaultTargetLanguage,
    localStageFilter,
    statusFilter,
    compatibilityFilter,
    sortOrder,
    effectiveHardware,
  });

  if (!open) return null;

  return (
    <>
      <KomaDialog
        open
        onClose={onClose}
        layerClassName={styles.backdrop ?? ''}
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
                    <CheckCircle2 size={9} aria-hidden="true" /> {installedCount}/{totalCount}
                  </span>
                  {updatesCount > 0 ? (
                    <span className={styles.headerChipUpdates}>
                      <AlertTriangle size={9} aria-hidden="true" />{' '}
                      {tPlural('toolbar.modelSelect.updates', updatesCount)}
                    </span>
                  ) : (
                    <span className={styles.headerChipOk}>
                      {t('modelManager.modal.upToDate')}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className={styles.headerRightActions}>
            <button
              type="button"
              className={styles.benchmarkActionButton}
              onClick={() => setShowBenchmarks(true)}
            >
              <BarChart3 size={13} aria-hidden="true" />
              {t('benchmark.openButton')}
            </button>
            <button
              type="button"
              className={styles.closeButton}
              onClick={onClose}
              aria-label={t('modelManager.modal.closeAria')}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </header>

        {runtimeOffline && (
          <div className={styles.runtimeBanner} role="status">
            <span className={styles.runtimeBannerIcon} aria-hidden="true">⚠</span>
            <div>
              <p className={styles.runtimeBannerTitle}>
                {t(
                  runtimeStarting
                    ? 'modelManager.runtimeBanner.startingTitle'
                    : 'modelManager.runtimeBanner.offlineTitle',
                )}
              </p>
              <p className={styles.runtimeBannerBody}>
                {t(
                  runtimeStarting
                    ? 'modelManager.runtimeBanner.startingBody'
                    : 'modelManager.runtimeBanner.offlineBody',
                )}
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

              {extensionEntries.length > 0 && (
                <div className="mb-4 rounded-lg border border-sky-500/30 bg-sky-500/5 p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <div>
                      <h4 className="text-xs font-semibold uppercase tracking-wide text-sky-400">
                        {t('modelManager.sections.extensionsTitle')}
                      </h4>
                      <p className="mt-0.5 text-[11px] opacity-75">
                        {t('modelManager.sections.extensionsSubtitle')}
                      </p>
                    </div>
                  </div>
                  <div className={styles.modelGrid}>
                    {extensionEntries.map((entry) => (
                      <ModelCard
                        key={entry.model.id}
                        entry={entry}
                        evaluation={stageEvaluations.get(entry.model.id)}
                        sourceLanguage={languageFilter}
                        targetLanguage={defaultTargetLanguage}
                        focused={
                          focusedModelId === entry.model.id ||
                          selectedModelId === entry.model.id
                        }
                        selected={false}
                        selectable={false}
                        onInstall={onInstallModel}
                        onUpdate={onUpdateModel}
                        onUninstall={onUninstallModel}
                        onRetry={onRetryModel}
                        onCancel={onCancelModel}
                        onSelect={onSelectModel}
                      />
                    ))}
                  </div>
                </div>
              )}

              {extensionEntries.length > 0 && primaryEntries.length > 0 && (
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide opacity-70">
                  {t('modelManager.sections.primaryModelsTitle')}
                </h4>
              )}

              <div className={styles.modelGrid}>
                {primaryEntries.map((entry) => (
                  <ModelCard
                    key={entry.model.id}
                    entry={entry}
                    evaluation={stageEvaluations.get(entry.model.id)}
                    sourceLanguage={languageFilter}
                    targetLanguage={defaultTargetLanguage}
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
                <div className={styles.emptyHint}>{t('modelManager.modal.noLocal')}</div>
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
                        <Plus size={12} aria-hidden="true" />
                        {showCustom
                          ? t('modelManager.modal.hideCustom')
                          : t('modelManager.modal.addCustom')}
                      </button>
                    )}
                  </div>
                </div>
              </header>

              {showCustom && customProfilesSection && (
                <div className={styles.customProfilesWrap}>{customProfilesSection}</div>
              )}

              {freeProviderSection && (
                <div className={styles.freeProviderSectionWrap}>
                  <div className={styles.freeProviderSectionTitle}>
                    <Sparkles size={12} aria-hidden="true" />
                    <span>Cloud Providers / BYOK</span>
                  </div>
                  {freeProviderSection}
                </div>
              )}

              {!freeProviderSection && (
                <div className={styles.emptyHint}>{t('modelManager.modal.noCloud')}</div>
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
                {checkingRemoteUpdates
                  ? t('modelManager.modal.checking')
                  : t('modelManager.modal.checkUpdates')}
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

      <BenchmarkExplorerModal
        open={showBenchmarks}
        initialStage={localStageFilter ?? selectionStage}
        initialLanguage={languageFilter}
        initialTargetLanguage={defaultTargetLanguage}
        entries={entries}
        onClose={() => setShowBenchmarks(false)}
        onInstallModel={onInstallModel}
        onUpdateModel={onUpdateModel}
        onRetryModel={onRetryModel}
        onCancelModel={onCancelModel}
        onSelectModel={onSelectModel}
      />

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
