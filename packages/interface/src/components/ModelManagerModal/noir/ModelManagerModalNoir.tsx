import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { AnimatePresence, m } from 'framer-motion';
import { Layers, X, CheckCircle2, AlertTriangle, Sparkles, Plus } from 'lucide-react';
import { useI18n } from '../../../i18n';
import { useMiniBackendRuntimeStatus } from '../../../hooks/useMiniBackendRuntimeStatus';
import { isMiniBackendRuntimeServing, isMiniBackendRuntimeStarting } from '../../../utils/miniBackendRuntime';

import {
  computeRequiredBytesWithSlack,
  estimateModelRequiredDiskBytes,
  formatBytes,
} from '../../../models/model-storage';
import {
  listRegistryLanguages,
  modelStageLabel,
} from '../../../models/translation-models-registry';
import { isLocalModelOptionKey } from '../../../models/aioStageCatalog.data';
import type { ModelFilterState } from '../../../models/types';
import { useEffectiveHardware } from '../../../hooks/useEffectiveHardware';
import {
  evaluateAndRankStageModels,
  type CompatibilityFilter,
  type ModelSortOrder,
} from '../../../models/hardware-compatibility';
import { DiskSpaceIndicator } from '../DiskSpaceIndicator';
import { HardwareProfileBar } from '../HardwareProfileBar';
import { InstallAllConfirmation } from '../InstallAllConfirmation';
import { ModelCard } from '../ModelCard';
import { ModelFilters } from '../ModelFilters';
import { ALL_AIO_LOCAL_STAGES, buildMultiStageInstallSummary } from '../recommendedInstall';
import StageModelGuideCard, { isGuideStage } from '../../dashboard/StageModelGuideCard';
import type { ModelManagerModalProps } from '../ModelManagerModal.types';
import {
  compatibilityMatchesFilter,
  languageMatchesFilter,
  sortEntriesByOrder,
  statusMatchesFilter,
} from '../modelFilterHelpers';

export type { ModelManagerModalProps };

const EASE = [0.22, 1, 0.36, 1] as const;

const CatalogHeader = ({ index, title, desc, children }: {
  index: string; title: ReactNode; desc: string; children?: ReactNode;
}) => (
  <header className="relative mb-4 flex items-end justify-between gap-3">
    <span aria-hidden className="text-outline pointer-events-none absolute -top-3 right-0 select-none font-display text-5xl font-black leading-none">
      {index}
    </span>
    <div>
      <h3 className="font-display text-base font-black uppercase tracking-tight text-paper">{title}</h3>
      <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wider text-paper/40">{desc}</p>
    </div>
    {children && <div className="relative z-10">{children}</div>}
  </header>
);

const stagger = {
  hidden: {},
  show: { transition: { staggerChildren: 0.05 } },
};

export const ModelManagerModalNoir = ({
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

  useEffect(() => {
    if (!enableCloudCatalog && sourceFilter !== 'local') setSourceFilter('local');
  }, [enableCloudCatalog, sourceFilter]);
  useEffect(() => {
    if (!open || !customProfilesSection) setShowCustom(false);
  }, [customProfilesSection, open]);

  const stageLocalEntries = useMemo(() => {
    if (effectiveSource === 'cloud') return [];
    const targetFilter =
      localStageFilter === 'translation' && defaultTargetLanguage
        ? defaultTargetLanguage
        : 'all';
    return Object.values(entries).filter((e) => {
      if (localStageFilter && e.model.stage !== localStageFilter) return false;
      if (!languageMatchesFilter(e, languageFilter, targetFilter)) return false;
      return true;
    });
  }, [defaultTargetLanguage, effectiveSource, entries, languageFilter, localStageFilter]);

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

  const extensionEntries = useMemo(
    () => filteredLocal.filter((e) => e.model.modelRole === 'extension'),
    [filteredLocal],
  );
  const primaryEntries = useMemo(
    () => filteredLocal.filter((e) => e.model.modelRole !== 'extension'),
    [filteredLocal],
  );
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

  const cardProps = {
    onInstall: onInstallModel,
    onUpdate: onUpdateModel,
    onUninstall: onUninstallModel,
    onRetry: onRetryModel,
    onCancel: onCancelModel,
    onSelect: onSelectModel,
  };

  const runtimeState = useMiniBackendRuntimeStatus();
  const runtimeOffline =
    runtimeState !== null && !isMiniBackendRuntimeServing(runtimeState.status);
  const runtimeStarting =
    runtimeState !== null && isMiniBackendRuntimeStarting(runtimeState.status);

  const ghostBtn =
    'panel-cut-sm hard-hover border border-paper/20 px-3.5 py-2 font-mono text-[10px] uppercase tracking-[0.16em] text-paper/70 hover:text-paper disabled:opacity-40 disabled:cursor-not-allowed';

  return (
    <>
      <KomaDialog
        open={open}
        onClose={onClose}
        layerClassName="fixed inset-0 z-[120] flex items-center justify-center bg-ink/85 p-3 backdrop-blur-md sm:p-6"
        modalClassName="glass panel-cut halftone relative flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden"
        labelledBy="mm-title"
      >
            <span aria-hidden className="absolute left-0 top-0 z-10 h-[3px] w-full bg-gradient-to-r from-crimson via-crimson/50 to-transparent" />
            <span aria-hidden className="v-text pointer-events-none absolute bottom-6 right-2 z-0 select-none font-display text-xl font-black tracking-widest text-paper/[0.06]">
              モデル管理 — KŌMA
            </span>

            <header className="relative flex items-start justify-between gap-4 px-5 pb-4 pt-5 sm:px-6">
              <div className="flex items-start gap-3.5">
                <m.span
                  aria-hidden
                  initial={{ rotate: -8, scale: 0.8, opacity: 0 }}
                  animate={{ rotate: 0, scale: 1, opacity: 1 }}
                  transition={{ type: 'spring', stiffness: 320, damping: 18, delay: 0.15 }}
                  className="panel-cut-sm flex h-11 w-11 items-center justify-center border-2 border-crimson bg-crimson/10 text-crimson"
                >
                  <Layers size={18} strokeWidth={2.5} />
                </m.span>

                <div>
                  <p className="kicker">// MODEL VAULT</p>
                  <h2 id="mm-title" className="font-display text-xl font-black uppercase leading-tight tracking-tight text-paper sm:text-2xl">
                    {(() => {
                      const title = t('modelManager.modal.title').trim();
                      const words = title.split(/\s+/);
                      if (words.length <= 1) {
                        return title;
                      }
                      const lead = words.slice(0, -1).join(' ');
                      const accent = words[words.length - 1];
                      return (
                        <>
                          <span>{lead}</span>
                          <em className="font-accent font-normal normal-case italic text-crimson"> {accent}</em>
                        </>
                      );
                    })()}
                  </h2>
                  <p className="mt-0.5 font-mono text-[10px] uppercase tracking-wider text-paper/40">
                    {selectionStageLabel ?? 'AIO'}
                    {lastRemoteCheckAt && (
                      <> <span aria-hidden className="text-crimson/60">/</span> {t('modelManager.modal.verified')}{' '}
                        {new Date(lastRemoteCheckAt).toLocaleTimeString(localeTag, { hour: '2-digit', minute: '2-digit' })}
                      </>
                    )}
                  </p>

                  {!hideHeaderMeta && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 border border-mint/40 bg-mint/10 px-2 py-0.5 font-mono text-[9px] tracking-wider text-mint">
                        <CheckCircle2 size={9} /> {installedCount}/{totalCount}
                      </span>
                      {updatesCount > 0 ? (
                        <span className="blink inline-flex items-center gap-1 border border-gold/50 bg-gold/10 px-2 py-0.5 font-mono text-[9px] tracking-wider text-gold">
                          <AlertTriangle size={9} /> {tPlural('toolbar.modelSelect.updates', updatesCount)}
                        </span>
                      ) : (
                        <span className="border border-paper/15 px-2 py-0.5 font-mono text-[9px] tracking-wider text-paper/40">
                          {t('modelManager.modal.upToDate')}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <button type="button" onClick={onClose} aria-label={t('modelManager.modal.closeAria')}
                className="panel-cut-sm hard-hover me-3 border border-paper/15 p-2 text-paper/50 hover:border-crimson/50 hover:text-crimson focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson">
                <X size={15} />
              </button>
            </header>

            {runtimeOffline && (
              <div
                className="mx-5 mb-3 flex items-start gap-2.5 border border-gold/50 bg-gold/10 p-3 sm:mx-6"
                role="status"
              >
                <AlertTriangle size={13} className="mt-0.5 shrink-0 text-gold" />
                <div className="font-mono text-[10px] leading-relaxed text-paper/80">
                  <p className="font-bold uppercase tracking-[0.16em] text-gold">
                    {t(runtimeStarting ? 'modelManager.runtimeBanner.startingTitle' : 'modelManager.runtimeBanner.offlineTitle')}
                  </p>
                  <p className="mt-1 text-paper/60">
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

            <div className="koma-noir-scrollbar relative flex-1 space-y-8 overflow-y-auto px-5 py-5 sm:px-6">
              {effectiveSource !== 'cloud' && (
                <section>
                  <CatalogHeader index="01"
                    title={<>{t('modelManager.modal.localModels')}</>}
                    desc={t('modelManager.modal.localDesc')} />

                  {isGuideStage(localStageFilter) && (
                    <StageModelGuideCard stage={localStageFilter} noir compact className="mb-3" />
                  )}

                  {extensionEntries.length > 0 && (
                    <div className="panel-cut-sm mb-5 border border-azure/30 bg-azure/[0.04] p-3.5">
                      <div className="mb-3">
                        <p className="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-azure">
                          // {t('modelManager.sections.extensionsTitle')}
                        </p>
                        <p className="mt-1 text-[11px] leading-relaxed text-paper/65">
                          {t('modelManager.sections.extensionsSubtitle')}
                        </p>
                      </div>
                      <m.div variants={stagger} initial="hidden" animate="show"
                        className="grid gap-3 md:grid-cols-2">
                        {extensionEntries.map((entry) => (
                          <ModelCard key={entry.model.id} entry={entry}
                            evaluation={stageEvaluations.get(entry.model.id)}
                            focused={focusedModelId === entry.model.id || selectedModelId === entry.model.id}
                            selected={false}
                            selectable={false}
                            {...cardProps} />
                        ))}
                      </m.div>
                    </div>
                  )}

                  {extensionEntries.length > 0 && primaryEntries.length > 0 && (
                    <p className="mb-2.5 font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-paper/45">
                      // {t('modelManager.sections.primaryModelsTitle')}
                    </p>
                  )}

                  <m.div variants={stagger} initial="hidden" animate="show"
                    className="grid gap-3 md:grid-cols-2">
                    {primaryEntries.map((entry) => (
                      <ModelCard key={entry.model.id} entry={entry}
                        evaluation={stageEvaluations.get(entry.model.id)}
                        focused={focusedModelId === entry.model.id || selectedModelId === entry.model.id}
                        selected={selectedModelId === entry.model.id}
                        selectable={
                          entry.model.stage === selectionStage &&
                          (selectionStage === 'imageEdit' ||
                            selectionStage === 'enhanceImage' ||
                            isLocalModelOptionKey(entry.model.id))
                        }
                        {...cardProps} />
                    ))}
                  </m.div>

                  {!hasLocal && (
                    <div className="panel-cut-sm border border-dashed border-paper/15 p-8 text-center font-mono text-[11px] uppercase tracking-wider text-paper/35">
                      {t('modelManager.modal.noLocal')}
                    </div>
                  )}
                </section>
              )}

              {enableCloudCatalog && effectiveSource !== 'local' && (
                <section>
                  <CatalogHeader index="02"
                    title={<>{t('modelManager.modal.cloudModels')}</>}
                    desc={t('modelManager.modal.cloudDesc')}>
                    {customProfilesSection && (
                      <button type="button" onClick={() => setShowCustom((p) => !p)}
                        className="panel-cut-sm hard-hover inline-flex items-center gap-1.5 border border-azure/40 bg-azure/10 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-azure">
                        <Plus size={11} />
                        {showCustom ? t('modelManager.modal.hideCustom') : t('modelManager.modal.addCustom')}
                      </button>
                    )}
                  </CatalogHeader>

                  <AnimatePresence>
                    {showCustom && customProfilesSection && (
                      <m.div
                        initial={{ opacity: 0, scaleY: 0.96 }}
                        animate={{ opacity: 1, scaleY: 1 }}
                        exit={{ opacity: 0, scaleY: 0.96 }}
                        transition={{ duration: 0.35, ease: EASE }}
                        style={{ transformOrigin: 'top' }}
                        className="mb-4 overflow-hidden">
                        {customProfilesSection}
                      </m.div>
                    )}
                  </AnimatePresence>

                  {freeProviderSection && (
                    <div className="mb-5">
                      <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.22em] text-mint">
                        <Sparkles size={11} />
                        <span>Cloud Providers / BYOK</span>
                        <span aria-hidden className="h-px flex-1 bg-gradient-to-r from-mint/25 to-transparent" />
                      </div>
                      {freeProviderSection}
                    </div>
                  )}

                  {!freeProviderSection && (
                    <div className="panel-cut-sm border border-dashed border-paper/15 p-8 text-center font-mono text-[11px] uppercase tracking-wider text-paper/35">
                      {t('modelManager.modal.noCloud')}
                    </div>
                  )}
                </section>
              )}
            </div>

            {!hideFooter && (
              <footer className="relative flex flex-wrap items-center gap-4 border-t border-paper/10 bg-ink/70 px-5 py-4 sm:px-6">
                <DiskSpaceIndicator diskSpace={diskSpace} installedCount={installedCount}
                  totalCount={totalCount} installedSizeBytes={installedSizeBytes} />

                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className={ghostBtn}
                    onClick={() => void onCheckUpdatesNow()} disabled={checkingRemoteUpdates}>
                    {checkingRemoteUpdates
                      ? <span className="blink">{t('modelManager.modal.checking')}</span>
                      : t('modelManager.modal.checkUpdates')}
                  </button>

                  <button
                    type="button"
                    disabled={batch.active || multiStageSummary.eligibleModelIds.length === 0}
                    onClick={() => setShowConfirm(true)}
                    className="panel-cut-sm hard-hover bg-crimson px-4 py-2 font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-ink disabled:cursor-not-allowed disabled:opacity-40">
                    {eligibleStages.length > 1
                      ? t('modelManager.installAll.multiStage.label')
                      : t('modelManager.modal.installAll')}
                  </button>

                  {batch.active && (
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-[10px] font-bold text-crimson">
                        {batch.completed}<span className="text-paper/40">/{batch.total}</span>
                      </span>
                      <div className="panel-cut-sm h-1.5 w-24 overflow-hidden border border-paper/10 bg-ink" aria-hidden>
                        <m.div
                          className="stripes-anim h-full w-full origin-left bg-crimson bg-[repeating-linear-gradient(-45deg,rgba(7,7,12,0.3)_0_6px,transparent_6px_12px)] bg-[length:17px_17px]"
                          animate={{
                            scaleX:
                              batch.total > 0
                                ? Math.max(0, Math.min(1, batch.completed / batch.total))
                                : 0,
                          }}
                          transition={{ type: 'spring', stiffness: 90, damping: 22 }} />
                      </div>
                      <button type="button" className={ghostBtn} onClick={() => void onCancelAll()}>
                        {t('modelManager.modal.cancel')}
                      </button>
                    </div>
                  )}
                </div>
              </footer>
            )}
      </KomaDialog>

      {open && !hideFooter && (
        <InstallAllConfirmation
          open={showConfirm}
          totalBytes={multiStageSummary.totalBytes}
          diskSpace={diskSpace}
          blockedReason={blockedReason}
          stageLabels={eligibleStages.map(modelStageLabel)}
          onCancel={() => setShowConfirm(false)}
          onConfirm={() => { setShowConfirm(false); void onInstallAll(multiStageSummary.eligibleModelIds); }}
        />
      )}
    </>
  );
};

export default ModelManagerModalNoir;
