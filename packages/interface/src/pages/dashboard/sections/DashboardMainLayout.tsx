import { memo, useCallback } from 'react';

import { AlertTriangle } from 'lucide-react';

import KomaTopbar from '../../KomaTopbar.tsx';
import DashboardBackdrop from '../../../components/dashboard/DashboardBackdrop';
import DashboardMobileBackdrop from '../../../components/dashboard/DashboardMobileBackdrop';
import DashboardRightSidebar from '../../../components/dashboard/DashboardRightSidebar';
import InfoModesToolsPanel from '../../../components/dashboard/InfoModesToolsPanel';
import ReviewRawToolsPanel from '../../../components/dashboard/ReviewRawToolsPanel';
import DashboardOverlays from '../../../components/dashboard/DashboardOverlays';
import DashboardModelManagers from '../../../components/dashboard/DashboardModelManagers';
import DashboardFooter from '../../../components/dashboard/DashboardFooter';
import { KomaStudioCompanion } from '../../../components/koma-mascot/KomaStudioCompanion';
import ImageCollectionSidebar from './ImageCollectionSidebar';
import ManualToolsDockSection from './ManualToolsDock';
import WorkflowSidebarPanelsSection from './WorkflowSidebarPanels';
import DashboardStageSection from './StageGrid';
import CleanerAiRecognizeTextModelManagerModal from './CleanerAiRecognizeTextModelManagerModal';
import AioRightPanel from './AioRightPanel';
import CleanerToolsPanel from './CleanerToolsPanel';
import TypographerToolsPanel from './TypographerToolsPanel';
import TranslatorToolsPanel from './TranslatorToolsPanel';
import EnhanceToolsPanelSection from './EnhanceToolsPanel';

import type { useSpecialModeStageProps } from '../hooks/utility-workspaces';

type SpecialModeStageProps = ReturnType<typeof useSpecialModeStageProps>['specialModeStageProps'];

import { useI18n } from '../../../i18n';
import { getApiConfig } from '../../../config/api';
import { importOnnxModelFromStorage } from '../../../models/model-storage';
import {
  SIDEBAR_RESIZE_STEP,
} from '../../../constants/dashboard.constants';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';
import { useTranslatorStore } from '../stores/translator-store';
import { useExportStore } from '../stores/export-store';
import { useStatusStore } from '../stores/status-store';
import { useWorkspacePersistenceStore } from '../stores/workspace-persistence-store';
import { useAuthAccountStore } from '../stores/auth-account-store';
import { useEnhanceStore } from '../stores/enhance-store';
import {
  useDashboardModelsActions,
  useDashboardPipelineActions,
  useDashboardRegionActions,
  useDashboardShellActions,
} from '../context/DashboardActionsContext';
import type {
  DashboardPageProps,
  ToolMode,
} from '../../../types/dashboard.types';

export interface DashboardMainLayoutProps {
  resolvedActiveId: string | null;
  translationNotesEnabled: boolean;
  handleStageWheelZoom: (event: WheelEvent) => void;
  specialModeStageProps: SpecialModeStageProps;
  deferredStageMode: ToolMode;
  onOpenSettings: DashboardPageProps['onOpenSettings'];
  onOpenModelRankings: DashboardPageProps['onOpenModelRankings'];
  onOpenScanlationFeed: DashboardPageProps['onOpenScanlationFeed'];
  translatorTextImportRef: React.RefObject<HTMLInputElement | null>;
  translatorImageImportRef: React.RefObject<HTMLInputElement | null>;
  fontCatalogInputRef: React.RefObject<HTMLInputElement | null>;
  desktopSidebarToggleRef: React.RefObject<HTMLButtonElement | null>;
  topbarSidebarRevealRef: React.RefObject<HTMLButtonElement | null>;
  desktopToolsToggleRef: React.RefObject<HTMLButtonElement | null>;
  topbarToolsRevealRef: React.RefObject<HTMLButtonElement | null>;
  isDesktopRuntime: boolean;
}

export default memo(function DashboardMainLayout({
  resolvedActiveId,
  translationNotesEnabled,
  handleStageWheelZoom,
  specialModeStageProps,
  deferredStageMode,
  onOpenSettings,
  onOpenModelRankings,
  onOpenScanlationFeed,
  translatorTextImportRef,
  translatorImageImportRef,
  fontCatalogInputRef,
  desktopSidebarToggleRef,
  topbarSidebarRevealRef,
  desktopToolsToggleRef,
  topbarToolsRevealRef,
  isDesktopRuntime,
}: DashboardMainLayoutProps) {
  const {
    handleModeChange,
    handleKeyboardShortcutConfigChange,
    mobileNavOpen,
    setMobileNavOpen,
    mobileSidebarOpen,
    setMobileSidebarOpen,
    mobileToolsOpen,
    setMobileToolsOpen,
    desktopSidebarCollapsed,
    toolsPanelCollapsed,
    setToolsPanelCollapsed,
    leftSidebarWidth,
    rightSidebarWidth,
    rightSidebarRef,
    leftSidebarRef,
    isCompactViewport,
    toolsPanelVisible,
    toggleDesktopSidebar,
    toggleDesktopToolsPanel,
    startSidebarResize,
    resizeLeftSidebarBy,
    resizeRightSidebarBy,
    resetLeftSidebarWidth,
    resetRightSidebarWidth,
    handleToolsToggle,
    getRootProps,
    getInputProps,
    isDragActive,
    removeImage,
    activeImage,
    modeLabel,
    getPreviewSrc,
    workspaceHistory,
    handleWorkspaceUndo,
    handleWorkspaceRedo,
    exportCurrentWorkspace,
    importWorkspaceFile,
    closeWorkspace,
    hasDownloadActions,
    hasDownloads,
    activeDownloadScope,
    canExportAioMetadata,
    hasInpaintedOutputs,
    canExportPsd,
    hasAioRenderRegionsForPsd,
    handleDownload,
    handleDownloadPsd,
    authUser,
    logout,
    userDisplayName,
    userDisplayEmail,
    emailVerificationRequired,
    verifyEmailSending,
    handleSendVerificationEmail,
    replayTour,
    onboarding,
    openShortcutCenter,
    shortcutCenterOpen,
    closeShortcutCenter,
    bugReportModalOpen,
    setBugReportModalOpen,
    openBugReportModal,
    openProjectExternalLink,
    projectDiscordUrl,
    projectWebsiteUrl,
    projectGithubUrl,
    openSettingsOnTab,
    openSettingsOnPresetsTab,
    openSettingsOnIntegrationsTab,
    openSettingsOnRuntimeTab,
  } = useDashboardShellActions();

  const {
    manualDockVisible,
    manualDockRightOffset,
    isAioManualMode,
    activeStageAllowsAreaTools,
    activeStageAllowsSegmentTools,
    activeStageAllowsManualImageTools,
    selectAioRegionForImage,
    updateAioRegionsForImage,
    selectCleanerRegionForImage,
    updateCleanerRegionsForImage,
    selectTranslatorRegionForImage,
    updateTranslatorRegionsForImage,
    getAioManualImageEditState,
    patchAioManualImageEditState,
    getCleanerManualImageEditState,
    patchCleanerManualImageEditState,
    runAioMagicWandForImage,
    applyAioHealingMaskForImage,
    runCleanerMagicWandForImage,
    applyCleanerHealingMaskForImage,
    refineActiveTypographerShape,
    applyAutoDetectedShapeToActiveRegion,
    applyAutoDetectedShapeToRegionById,
    applyTypographyPresetToRegionById,
    convertRegionShapeById,
    duplicateSelectedTypographerRegion,
    convertActiveTypographerShape,
    clearAioRegionsForActiveImage,
    applyHealingFromActiveWandSelection,
    clearManualWandSelection,
    toggleManualToolsConfig,
    toggleManualImageTool,
    clearCleanerManualPaintForImage,
    clearAioManualPaintForImage,
    resetCleanerManualImageEditsForImage,
    resetAioManualImageEditsForImage,
    activeHasManualWandSelection,
    activeManualHealingBusy,
    activeHasManualPaintLayer,
    activeHasManualEdits,
    typographerWorkspace,
    updateActiveRenderMode,
    removeSelectedAioRegion,
    applyActiveRenderStyleToAllRegions,
    activeImageRenderStageActive,
    loadRenderFontCatalog,
    fontCatalogLoading,
    fontCatalogImporting,
    fontCatalogError,
    handleRenderFontImport,
    renderFontRefreshToken,
    availableRenderFonts,
    applyActiveTypographyPresetToSelection,
    applyActiveTypographyPresetToImage,
    handleTypographerPresetChange,
    handleTypographerSaveSnapshot,
    handleTypographerRestoreSnapshot,
    handleTypographerDraftChange,
    handleTypographerBuildQueue,
    handleTypographerClearQueue,
    applySelectedTypographerQueueItem,
    applyNextTypographerQueueItem,
    handleTypographerToggleMultiBubble,
    handleTypographerImportQueueText,
    handleUpdateTypographyPreset,
  } = useDashboardRegionActions();

  const {
    getAioImageSnapshotMeta,
    getAioFallbackStageKey,
    getAioDownloadItemForImage,
    rewindAioPipelineForImage,
    forwardAioPipelineForImage,
    handleAioSubModeChange,
    rewindAioPipeline,
    forwardAioPipeline,
    setManualStageForActiveImage,
    executeManualStageForActiveImage,
    skipManualStageForActiveImage,
    handleExecuteManualAioStage,
    activeManualStageStatus,
    stopAioExecution,
    processAIO,
    processAioAi,
    activeAioStageKey,
    aioPipelineStageProgressLabels,
    normalizedAioSourceLanguage,
    presetsForCurrentLanguage,
    activePresetForCurrentLanguage,
    presetEditorStageOptions,
    aioPresetEditorOpen,
    handlePresetSelectionChange,
    openCreatePresetEditor,
    openEditPresetEditor,
    closePresetEditor,
    handleDeleteActivePreset,
    handleSaveCurrentSelectionAsPreset,
    handleSavePresetEditor,
    availableDetectStageOptions,
    availableOcrStageOptions,
    availableTranslationStageOptions,
    availableSegmentStageOptions,
    availableCleanStageOptions,
    selectedDetectModel,
    selectedOcrModel,
    selectedSegmentModel,
    selectedCleanModel,
    formatAioStageOptionLabel,
    resolveLocalModelFocusForStage,
    selectAioLocalStageModel,
    selectAioRecognizeTextModel,
    selectAioTranslationModel,
    selectedDetectStatusText,
    selectedOcrStatusText,
    selectedSegmentStatusText,
    selectedCleanStatusText,
    selectedTranslationModelState,
    selectedCustomTranslationProfile,
    selectedLegacyTranslationOption,
    aioStageLabels,
    STAGE_TABS,
    showLlmSettingsPanel,
    llmSettingsSupportSummary,
    cleanerAiOptionsForSelect,
    cleanerAvailableOcrStageOptions,
    cleanerAvailableSegmentStageOptions,
    cleanerAvailableCleanStageOptions,
    selectedOcrCloudOption,
    selectedCleanerAiDisplayOption,
    selectCleanerAiModel,
    handleClean,
    runTranslatorText,
    handleTranslatorTextImport,
    handleTranslatorImageUpload,
    translatorAvailableOcrStageOptions,
    selectedTranslatorOcrCloudOption,
    translatorSelectedLocalTranslationCompatible,
    selectedTranslatorSfxCleanDisplayOption,
    selectTranslatorSfxCleanModel,
    processTranslatorVisual,
    retranslateTranslatorRegions,
    stitchBatchPlans,
    stitchAutoBatchIndexes,
    selectedEnhanceModel,
    selectedEnhanceInstallState,
    filteredEnhanceModels,
    setEnhanceModelManagerOpen,
    importSelectedEnhanceModel,
    installSelectedEnhanceModel,
    processEnhance,
  } = useDashboardPipelineActions();

  const {
    openModelManagerForStage,
    modelModalLanguageFilter,
    activeModelManagerStage,
    ocrStageOptionsForSelect,
    translationFreeProviderManagerSection,
    ocrFreeProviderManagerSection,
    translationCustomProfilesManagerSection,
    ocrCustomProfilesManagerSection,
    cleanerAiFreeProviderManagerSection,
    cleanerAiCustomProfilesManagerSection,
    setModelModalLanguageFilter,
    installTranslationModel,
    updateTranslationModel,
    uninstallTranslationModel,
    retryTranslationModel,
    cancelTranslationModel,
    installAllTranslationModels,
    cancelAllTranslationModels,
    checkModelUpdatesNow,
    closeModelManagerForStage,
    enhanceModelManagerOpen,
    refreshModelState,
  } = useDashboardModelsActions();
  const { t } = useI18n();
  const apiConfig = getApiConfig();

  const mode = useUiShellStore((s) => s.mode);
  const subMode = useUiShellStore((s) => s.subMode);
  const processing = useUiShellStore((s) => s.processing);
  const viewMode = useUiShellStore((s) => s.viewMode);
  const setViewMode = useUiShellStore((s) => s.setViewMode);
  const keyboardShortcutConfig = useUiShellStore(
    (s) => s.keyboardShortcutConfig,
  );
  const forcedTourDropdown = useUiShellStore((s) => s.forcedTourDropdown);
  const inlineEditorShortcutRequestKey = useUiShellStore(
    (s) => s.inlineEditorShortcutRequestKey,
  );
  const images = useImageCollectionStore((s) => s.images);
  const setActiveId = useImageCollectionStore((s) => s.setActiveId);
  const rotateImage = useImageCollectionStore((s) => s.rotateImage);

  const handleUndoWorkspace = useCallback(() => {
    void handleWorkspaceUndo();
  }, [handleWorkspaceUndo]);
  const handleRedoWorkspace = useCallback(() => {
    void handleWorkspaceRedo();
  }, [handleWorkspaceRedo]);
  const handleExportWorkspace = useCallback(() => {
    void exportCurrentWorkspace();
  }, [exportCurrentWorkspace]);
  const handleImportWorkspaceFile = useCallback(() => {
    void importWorkspaceFile();
  }, [importWorkspaceFile]);
  const handleCloseWorkspace = useCallback(() => {
    void closeWorkspace();
  }, [closeWorkspace]);
  const handleTopbarDownload = useCallback(
    (scope: string | null) => {
      const normalizedScope =
        scope === 'aio' ||
          scope === 'cleaner' ||
          scope === 'typesetter' ||
          scope === 'translator' ||
          scope === 'proofreader' ||
          scope === 'enhance' ||
          scope === 'split' ||
          scope === 'raw' ||
          scope === 'optimizer'
          ? scope
          : null;
      void handleDownload(normalizedScope);
    },
    [handleDownload],
  );
  const setToolsRevealNode = useCallback(
    (node: HTMLButtonElement | null) => {
      topbarToolsRevealRef.current = node;
    },
    [topbarToolsRevealRef],
  );
  const setSidebarRevealNode = useCallback(
    (node: HTMLButtonElement | null) => {
      topbarSidebarRevealRef.current = node;
    },
    [topbarSidebarRevealRef],
  );
  const handleSidebarToggle = useCallback(() => {
    toggleDesktopSidebar(false);
  }, [toggleDesktopSidebar]);

  const batchThreads = useAioPipelineStore((s) => s.batchThreads);
  const setBatchThreads = useAioPipelineStore((s) => s.setBatchThreads);
  const batchThreadsEnabled = useAioPipelineStore((s) => s.batchThreadsEnabled);
  const setBatchThreadsEnabled = useAioPipelineStore((s) => s.setBatchThreadsEnabled);
  const aioDeviceInfo = useAioPipelineStore((s) => s.aioDeviceInfo);
  const aioMiniBackendRuntimeState = useAioPipelineStore((s) => s.aioMiniBackendRuntimeState);
  const aioSrcLang = useAioPipelineStore((s) => s.aioSrcLang);
  const aioStageSelection = useAioPipelineStore((s) => s.aioStageSelection);
  const setAioStageSelection = useAioPipelineStore(
    (s) => s.setAioStageSelection,
  );
  const aioStageOptions = useAioPipelineStore((s) => s.aioStageOptions);
  const invalidateAioPipelineHistory = useAioPipelineStore((s) => s.invalidateAioPipelineHistory);
  const translatorWorkspaceMode = useTranslatorStore(
    (s) => s.translatorWorkspaceMode,
  );
  const outFormat = useExportStore((s) => s.outFormat);
  const setOutFormat = useExportStore((s) => s.setOutFormat);
  const outQuality = useExportStore((s) => s.outQuality);
  const setOutQuality = useExportStore((s) => s.setOutQuality);
  const downloadBundleFormat = useExportStore((s) => s.downloadBundleFormat);
  const setDownloadBundleFormat = useExportStore(
    (s) => s.setDownloadBundleFormat,
  );
  const downloadIncludeRawText = useExportStore((s) => s.downloadIncludeRawText);
  const setDownloadIncludeRawText = useExportStore(
    (s) => s.setDownloadIncludeRawText,
  );
  const downloadIncludeTranslatedText = useExportStore(
    (s) => s.downloadIncludeTranslatedText,
  );
  const setDownloadIncludeTranslatedText = useExportStore(
    (s) => s.setDownloadIncludeTranslatedText,
  );
  const downloadIncludeInpaintedImage = useExportStore(
    (s) => s.downloadIncludeInpaintedImage,
  );
  const setDownloadIncludeInpaintedImage = useExportStore(
    (s) => s.setDownloadIncludeInpaintedImage,
  );
  const downloadPsdCompression = useExportStore((s) => s.downloadPsdCompression);
  const setDownloadPsdCompression = useExportStore(
    (s) => s.setDownloadPsdCompression,
  );
  const downloadPsdDpi = useExportStore((s) => s.downloadPsdDpi);
  const setDownloadPsdDpi = useExportStore((s) => s.setDownloadPsdDpi);
  const downloadPsdIncludeOcrOverlay = useExportStore(
    (s) => s.downloadPsdIncludeOcrOverlay,
  );
  const setDownloadPsdIncludeOcrOverlay = useExportStore(
    (s) => s.setDownloadPsdIncludeOcrOverlay,
  );
  const downloadPsdIncludeIndividualCrops = useExportStore(
    (s) => s.downloadPsdIncludeIndividualCrops,
  );
  const setDownloadPsdIncludeIndividualCrops = useExportStore(
    (s) => s.setDownloadPsdIncludeIndividualCrops,
  );
  const downloadPsdIncludeRawTextLayer = useExportStore(
    (s) => s.downloadPsdIncludeRawTextLayer,
  );
  const setDownloadPsdIncludeRawTextLayer = useExportStore(
    (s) => s.setDownloadPsdIncludeRawTextLayer,
  );
  const downloadPsdIncludeTranslatedTextLayer = useExportStore(
    (s) => s.downloadPsdIncludeTranslatedTextLayer,
  );
  const setDownloadPsdIncludeTranslatedTextLayer = useExportStore(
    (s) => s.setDownloadPsdIncludeTranslatedTextLayer,
  );
  const downloadPsdUsePhotoshopTextLayers = useExportStore(
    (s) => s.downloadPsdUsePhotoshopTextLayers,
  );
  const setDownloadPsdUsePhotoshopTextLayers = useExportStore(
    (s) => s.setDownloadPsdUsePhotoshopTextLayers,
  );
  const downloadPsdIncludeMetadataJson = useExportStore(
    (s) => s.downloadPsdIncludeMetadataJson,
  );
  const setDownloadPsdIncludeMetadataJson = useExportStore(
    (s) => s.setDownloadPsdIncludeMetadataJson,
  );
  const downloadPsdLoading = useExportStore((s) => s.downloadPsdLoading);
  const runtimeExecutionNotice = useStatusStore(
    (s) => s.runtimeExecutionNotice,
  );
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);
  const workspaceStatus = useWorkspacePersistenceStore(
    (s) => s.workspaceStatus,
  );
  const workspaceStatusDetail = useWorkspacePersistenceStore(
    (s) => s.workspaceStatusDetail,
  );
  const workspaceLastSavedAt = useWorkspacePersistenceStore(
    (s) => s.workspaceLastSavedAt,
  );
  const user = useAuthAccountStore((s) => s.user);
  const enhanceModelId = useEnhanceStore((s) => s.enhanceModelId);
  const setEnhanceModelId = useEnhanceStore((s) => s.setEnhanceModelId);

  return (
    <div className="koma-dash">
      <DashboardBackdrop />

      <DashboardMobileBackdrop
        visible={mobileNavOpen || mobileSidebarOpen || mobileToolsOpen}
        onClose={() => {
          setMobileNavOpen(false);
          setMobileSidebarOpen(false);
          setMobileToolsOpen(false);
        }}
      />

      <ImageCollectionSidebar
        mobileSidebarOpen={mobileSidebarOpen}
        isCompactViewport={isCompactViewport}
        desktopSidebarCollapsed={desktopSidebarCollapsed}
        leftSidebarWidth={leftSidebarWidth}
        sidebarRef={leftSidebarRef}
        desktopSidebarToggleRef={desktopSidebarToggleRef}
        getRootProps={getRootProps}
        getInputProps={getInputProps}
        isDragActive={isDragActive}
        invalidateAioPipelineHistory={invalidateAioPipelineHistory}
        toggleDesktopSidebar={toggleDesktopSidebar}
        startSidebarResize={startSidebarResize}
        resetLeftSidebarWidth={resetLeftSidebarWidth}
        resizeLeftSidebarBy={resizeLeftSidebarBy}
        getAioImageSnapshotMeta={getAioImageSnapshotMeta}
        rewindAioPipelineForImage={rewindAioPipelineForImage}
        forwardAioPipelineForImage={forwardAioPipelineForImage}
        removeImage={removeImage}
      />

      <main className="koma-dash__main relative">
        <KomaTopbar
          mode={mode}
          onModeChange={handleModeChange}
          forcedDropdown={forcedTourDropdown}
          translatorWorkspaceMode={
            mode === 'translator' ? translatorWorkspaceMode : null
          }
          batchThreads={batchThreads}
          onBatchThreadsChange={setBatchThreads}
          batchThreadsEnabled={batchThreadsEnabled}
          onBatchThreadsToggle={setBatchThreadsEnabled}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          processing={processing}
          activeId={activeImage?.id ?? null}
          onRotateImage={rotateImage}
          canUndoWorkspace={workspaceHistory.canUndo}
          canRedoWorkspace={workspaceHistory.canRedo}
          onUndoWorkspace={handleUndoWorkspace}
          onRedoWorkspace={handleRedoWorkspace}
          onExportWorkspace={handleExportWorkspace}
          onImportWorkspace={handleImportWorkspaceFile}
          onCloseWorkspace={handleCloseWorkspace}
          hasDownloadActions={hasDownloadActions}
          hasDownloads={hasDownloads}
          activeDownloadScope={activeDownloadScope}
          outFormat={outFormat}
          onOutFormatChange={setOutFormat}
          outQuality={outQuality}
          onOutQualityChange={setOutQuality}
          downloadBundleFormat={downloadBundleFormat}
          onDownloadBundleFormatChange={setDownloadBundleFormat}
          canExportAioMetadata={canExportAioMetadata}
          downloadIncludeRawText={downloadIncludeRawText}
          onDownloadIncludeRawTextChange={setDownloadIncludeRawText}
          downloadIncludeTranslatedText={downloadIncludeTranslatedText}
          onDownloadIncludeTranslatedTextChange={
            setDownloadIncludeTranslatedText
          }
          downloadIncludeInpaintedImage={downloadIncludeInpaintedImage}
          onDownloadIncludeInpaintedImageChange={
            setDownloadIncludeInpaintedImage
          }
          hasInpaintedOutputs={hasInpaintedOutputs}
          onDownload={handleTopbarDownload}
          canExportPsd={canExportPsd}
          downloadPsdLoading={downloadPsdLoading}
          downloadPsdCompression={downloadPsdCompression}
          onDownloadPsdCompressionChange={setDownloadPsdCompression}
          downloadPsdDpi={downloadPsdDpi}
          onDownloadPsdDpiChange={setDownloadPsdDpi}
          downloadPsdIncludeOcrOverlay={downloadPsdIncludeOcrOverlay}
          onDownloadPsdIncludeOcrOverlayChange={setDownloadPsdIncludeOcrOverlay}
          downloadPsdIncludeIndividualCrops={downloadPsdIncludeIndividualCrops}
          onDownloadPsdIncludeIndividualCropsChange={
            setDownloadPsdIncludeIndividualCrops
          }
          downloadPsdIncludeRawTextLayer={downloadPsdIncludeRawTextLayer}
          onDownloadPsdIncludeRawTextLayerChange={
            setDownloadPsdIncludeRawTextLayer
          }
          downloadPsdIncludeTranslatedTextLayer={
            downloadPsdIncludeTranslatedTextLayer
          }
          onDownloadPsdIncludeTranslatedTextLayerChange={
            setDownloadPsdIncludeTranslatedTextLayer
          }
          downloadPsdUsePhotoshopTextLayers={downloadPsdUsePhotoshopTextLayers}
          onDownloadPsdUsePhotoshopTextLayersChange={
            setDownloadPsdUsePhotoshopTextLayers
          }
          downloadPsdIncludeMetadataJson={downloadPsdIncludeMetadataJson}
          onDownloadPsdIncludeMetadataJsonChange={
            setDownloadPsdIncludeMetadataJson
          }
          hasAioRenderRegionsForPsd={hasAioRenderRegionsForPsd}
          onDownloadPsd={handleDownloadPsd}
          toolsPanelVisible={toolsPanelVisible}
          onToolsPanelToggle={handleToolsToggle}
          isCompactViewport={isCompactViewport}
          toolsRevealButtonRef={setToolsRevealNode}
          sidebarCollapsed={desktopSidebarCollapsed}
          onSidebarToggle={handleSidebarToggle}
          sidebarRevealButtonRef={setSidebarRevealNode}
          userDisplayName={userDisplayName ?? ''}
          userDisplayEmail={userDisplayEmail}
          onLogout={logout}
          onOpenSettings={onOpenSettings}
          onOpenModelRankings={onOpenModelRankings}
          onOpenScanlationFeed={onOpenScanlationFeed}
          onReplayTour={replayTour}
          onOpenOnboarding={() => onboarding.open(true)}
          onOpenShortcuts={openShortcutCenter}
          shortcutModalOpen={shortcutCenterOpen}
        />

        {emailVerificationRequired && (
          <div className="koma-alert koma-alert--amber">
            <AlertTriangle size={16} />
            <div>
              <div className="koma-alert__title">
                {t('dashboard.alert.emailPendingTitle')}
              </div>
              <div className="koma-alert__text">
                {t('dashboard.alert.emailPendingText')}
              </div>
              <button
                type="button"
                className="koma-btn koma-btn--amber koma-btn--sm"
                disabled={verifyEmailSending}
                onClick={() => void handleSendVerificationEmail()}
              >
                {verifyEmailSending ? (
                  <>
                    <span
                      className="auth-spinner"
                      style={{ width: 12, height: 12 }}
                    />{' '}
                    {t('dashboard.alert.emailSending')}
                  </>
                ) : (
                  t('dashboard.alert.resendEmail')
                )}
              </button>
            </div>
          </div>
        )}

        <DashboardStageSection
          mode={deferredStageMode}
          subMode={subMode}
          viewMode={viewMode}
          images={images}
          setActiveId={setActiveId}
          inlineEditorShortcutRequestKey={inlineEditorShortcutRequestKey}
          selectAioRegionForImage={selectAioRegionForImage}
          updateAioRegionsForImage={updateAioRegionsForImage}
          selectCleanerRegionForImage={selectCleanerRegionForImage}
          updateCleanerRegionsForImage={updateCleanerRegionsForImage}
          selectTranslatorRegionForImage={selectTranslatorRegionForImage}
          updateTranslatorRegionsForImage={updateTranslatorRegionsForImage}
          getAioManualImageEditState={getAioManualImageEditState}
          patchAioManualImageEditState={patchAioManualImageEditState}
          getCleanerManualImageEditState={getCleanerManualImageEditState}
          patchCleanerManualImageEditState={patchCleanerManualImageEditState}
          runAioMagicWandForImage={runAioMagicWandForImage}
          applyAioHealingMaskForImage={applyAioHealingMaskForImage}
          runCleanerMagicWandForImage={runCleanerMagicWandForImage}
          applyCleanerHealingMaskForImage={applyCleanerHealingMaskForImage}
          refineActiveTypographerShape={refineActiveTypographerShape}
          rewindAioPipelineForImage={rewindAioPipelineForImage}
          forwardAioPipelineForImage={forwardAioPipelineForImage}
          getAioImageSnapshotMeta={getAioImageSnapshotMeta}
          getAioFallbackStageKey={getAioFallbackStageKey}
          getAioDownloadItemForImage={getAioDownloadItemForImage}
          resolvedActiveId={resolvedActiveId}
          applyAutoDetectedShapeToActiveRegion={applyAutoDetectedShapeToActiveRegion}
          applyAutoDetectedShapeToRegionById={applyAutoDetectedShapeToRegionById}
          applyTypographyPresetToRegionById={applyTypographyPresetToRegionById}
          convertRegionShapeById={convertRegionShapeById}
          translationNotesEnabled={translationNotesEnabled}
          isCompactViewport={isCompactViewport}
          renderFontRefreshToken={renderFontRefreshToken}
          availableRenderFonts={availableRenderFonts}
          handleStageWheelZoom={handleStageWheelZoom}
          specialModeStageProps={specialModeStageProps}
          openSettingsOnIntegrationsTab={openSettingsOnIntegrationsTab}
          translatorTextImportRef={translatorTextImportRef}
          runTranslatorText={runTranslatorText}
          handleDownload={handleDownload}
          handleTranslatorTextImport={handleTranslatorTextImport}
          getPreviewSrc={getPreviewSrc}
          typographerWorkspace={typographerWorkspace}
        />

        {!onboarding.isOpen && <KomaStudioCompanion />}

        <DashboardFooter
          workspaceStatus={workspaceStatus}
          workspaceStatusDetail={workspaceStatusDetail}
          workspaceLastSavedAt={workspaceLastSavedAt}
          miniBackendRuntimeState={aioMiniBackendRuntimeState}
          aioDeviceInfo={aioDeviceInfo}
          processing={processing}
          openBugReportModal={openBugReportModal}
          openProjectExternalLink={openProjectExternalLink}
          projectDiscordUrl={projectDiscordUrl}
          projectWebsiteUrl={projectWebsiteUrl}
          runtimeExecutionNotice={runtimeExecutionNotice} openSettingsOnRuntimeTab={openSettingsOnRuntimeTab}
        />
      </main>

      <ManualToolsDockSection
        manualDockVisible={manualDockVisible}
        manualDockRightOffset={manualDockRightOffset}
        isAioManualMode={isAioManualMode}
        activeStageAllowsAreaTools={activeStageAllowsAreaTools}
        activeStageAllowsSegmentTools={activeStageAllowsSegmentTools}
        activeStageAllowsManualImageTools={activeStageAllowsManualImageTools}
        duplicateSelectedTypographerRegion={
          duplicateSelectedTypographerRegion
        }
        applyAutoDetectedShapeToActiveRegion={
          applyAutoDetectedShapeToActiveRegion
        }
        convertActiveTypographerShape={convertActiveTypographerShape}
        clearAioRegionsForActiveImage={clearAioRegionsForActiveImage}
        applyHealingFromActiveWandSelection={
          applyHealingFromActiveWandSelection
        }
        activeId={resolvedActiveId}
        clearManualWandSelection={clearManualWandSelection}
        toggleManualToolsConfig={toggleManualToolsConfig}
        toggleManualImageTool={toggleManualImageTool}
        clearCleanerManualPaintForImage={clearCleanerManualPaintForImage}
        clearAioManualPaintForImage={clearAioManualPaintForImage}
        resetCleanerManualImageEditsForImage={
          resetCleanerManualImageEditsForImage
        }
        resetAioManualImageEditsForImage={resetAioManualImageEditsForImage}
        activeHasManualWandSelection={activeHasManualWandSelection}
        activeManualHealingBusy={activeManualHealingBusy}
        activeHasManualPaintLayer={activeHasManualPaintLayer}
        activeHasManualEdits={activeHasManualEdits}
      />

      <DashboardRightSidebar
        mobileToolsOpen={mobileToolsOpen}
        isCompactViewport={isCompactViewport}
        toolsPanelCollapsed={toolsPanelCollapsed}
        rightSidebarWidth={rightSidebarWidth}
        sidebarRef={rightSidebarRef}
        modeLabel={modeLabel}
        desktopToolsToggleRef={desktopToolsToggleRef}
        setMobileToolsOpen={setMobileToolsOpen}
        setToolsPanelCollapsed={setToolsPanelCollapsed}
        toggleDesktopToolsPanel={toggleDesktopToolsPanel}
        startSidebarResize={startSidebarResize}
        resetRightSidebarWidth={resetRightSidebarWidth}
        resizeRightSidebarBy={resizeRightSidebarBy}
        sidebarResizeStep={SIDEBAR_RESIZE_STEP}
      >
        {deferredStageMode === 'aio' && (
            <AioRightPanel
              handleAioSubModeChange={handleAioSubModeChange}
              rewindAioPipeline={rewindAioPipeline}
              forwardAioPipeline={forwardAioPipeline}
              setManualStageForActiveImage={setManualStageForActiveImage}
              executeManualStageForActiveImage={executeManualStageForActiveImage}
              skipManualStageForActiveImage={skipManualStageForActiveImage}
              handleExecuteManualAioStage={handleExecuteManualAioStage}
              activeManualStageStatus={activeManualStageStatus}
              stopAioExecution={stopAioExecution}
              processAIO={processAIO}
              processAioAi={processAioAi}
              activeAioStageKey={activeAioStageKey}
              aioPipelineStageProgressLabels={aioPipelineStageProgressLabels}
              normalizedAioSourceLanguage={normalizedAioSourceLanguage}
              presetsForCurrentLanguage={presetsForCurrentLanguage}
              activePresetForCurrentLanguage={activePresetForCurrentLanguage}
              presetEditorStageOptions={presetEditorStageOptions}
              aioPresetEditorOpen={aioPresetEditorOpen}
              handlePresetSelectionChange={handlePresetSelectionChange}
              openCreatePresetEditor={openCreatePresetEditor}
              openEditPresetEditor={openEditPresetEditor}
              closePresetEditor={closePresetEditor}
              handleDeleteActivePreset={handleDeleteActivePreset}
              handleSaveCurrentSelectionAsPreset={handleSaveCurrentSelectionAsPreset}
              handleSavePresetEditor={handleSavePresetEditor}
              openSettingsOnPresetsTab={openSettingsOnPresetsTab}
              availableDetectStageOptions={availableDetectStageOptions}
              availableOcrStageOptions={availableOcrStageOptions}
              availableTranslationStageOptions={availableTranslationStageOptions}
              availableSegmentStageOptions={availableSegmentStageOptions}
              availableCleanStageOptions={availableCleanStageOptions}
              selectedDetectModel={selectedDetectModel}
              selectedOcrModel={selectedOcrModel}
              selectedSegmentModel={selectedSegmentModel}
              selectedCleanModel={selectedCleanModel}
              formatAioStageOptionLabel={formatAioStageOptionLabel}
              resolveLocalModelFocusForStage={resolveLocalModelFocusForStage}
              selectAioLocalStageModel={selectAioLocalStageModel}
              selectAioRecognizeTextModel={selectAioRecognizeTextModel}
              selectAioTranslationModel={selectAioTranslationModel}
              selectedDetectStatusText={selectedDetectStatusText}
              selectedOcrStatusText={selectedOcrStatusText}
              selectedSegmentStatusText={selectedSegmentStatusText}
              selectedCleanStatusText={selectedCleanStatusText}
              openModelManagerForStage={openModelManagerForStage}
              selectedTranslationModelState={selectedTranslationModelState}
              selectedLegacyTranslationOption={selectedLegacyTranslationOption}
              selectedCustomTranslationProfile={selectedCustomTranslationProfile}
              aioStageLabels={aioStageLabels}
              STAGE_TABS={STAGE_TABS}
              showLlmSettingsPanel={showLlmSettingsPanel}
              llmSettingsSupportSummary={llmSettingsSupportSummary}
              updateActiveRenderMode={updateActiveRenderMode}
              applyActiveRenderStyleToAllRegions={applyActiveRenderStyleToAllRegions}
              activeImageRenderStageActive={activeImageRenderStageActive}
              loadRenderFontCatalog={loadRenderFontCatalog}
              fontCatalogLoading={fontCatalogLoading}
              fontCatalogImporting={fontCatalogImporting}
              fontCatalogError={fontCatalogError}
              fontCatalogInputRef={fontCatalogInputRef}
              handleRenderFontImport={handleRenderFontImport}
              isDesktopRuntime={isDesktopRuntime}
            />
        )}
        {deferredStageMode === 'cleaner' && (
            <CleanerToolsPanel
              cleanerAiModelOptions={cleanerAiOptionsForSelect}
              availableOcrStageOptions={cleanerAvailableOcrStageOptions}
              availableSegmentStageOptions={cleanerAvailableSegmentStageOptions}
              availableCleanStageOptions={cleanerAvailableCleanStageOptions}
              selectedOcrCloudOption={selectedOcrCloudOption}
              selectedSegmentModel={selectedSegmentModel}
              selectedCleanModel={selectedCleanModel}
              selectedCleanerAiOption={selectedCleanerAiDisplayOption}
              selectedOcrStatusText={selectedOcrStatusText}
              selectedSegmentStatusText={selectedSegmentStatusText}
              selectedCleanStatusText={selectedCleanStatusText}
              formatAioStageOptionLabel={formatAioStageOptionLabel}
              selectAioLocalStageModel={selectAioLocalStageModel}
              openModelManagerForStage={openModelManagerForStage}
              resolveLocalModelFocusForStage={resolveLocalModelFocusForStage}
              selectCleanerAiModel={selectCleanerAiModel}
              handleClean={handleClean}
              localApiUrl={apiConfig.localUrl}
            />
        )}
        {deferredStageMode === 'typesetter' && (
            <TypographerToolsPanel
              availableRenderFonts={availableRenderFonts}
              handleTypographerPresetChange={handleTypographerPresetChange}
              refineActiveTypographerShape={refineActiveTypographerShape}
              convertActiveTypographerShape={convertActiveTypographerShape}
              duplicateSelectedTypographerRegion={duplicateSelectedTypographerRegion}
              removeSelectedAioRegion={removeSelectedAioRegion}
              applyActiveTypographyPresetToSelection={applyActiveTypographyPresetToSelection}
              applyActiveTypographyPresetToImage={applyActiveTypographyPresetToImage}
              handleTypographerSaveSnapshot={handleTypographerSaveSnapshot}
              handleTypographerRestoreSnapshot={handleTypographerRestoreSnapshot}
              handleTypographerDraftChange={handleTypographerDraftChange}
              handleTypographerBuildQueue={handleTypographerBuildQueue}
              handleTypographerClearQueue={handleTypographerClearQueue}
              applySelectedTypographerQueueItem={applySelectedTypographerQueueItem}
              applyNextTypographerQueueItem={applyNextTypographerQueueItem}
              handleTypographerToggleMultiBubble={handleTypographerToggleMultiBubble}
              handleTypographerImportQueueText={handleTypographerImportQueueText}
              handleUpdateTypographyPreset={handleUpdateTypographyPreset}
              retranslateTranslatorRegions={retranslateTranslatorRegions}
              updateAioRegionsForImage={updateAioRegionsForImage}
            />
        )}
        {deferredStageMode === 'translator' && (
            <TranslatorToolsPanel
              translatorAvailableOcrStageOptions={
                translatorAvailableOcrStageOptions
              }
              selectedTranslatorOcrCloudOption={selectedTranslatorOcrCloudOption}
              selectedOcrStatusText={selectedOcrStatusText}
              availableTranslationStageOptions={availableTranslationStageOptions}
              selectedTranslationModelState={selectedTranslationModelState}
              selectedCustomTranslationProfile={selectedCustomTranslationProfile}
              selectedLegacyTranslationOption={selectedLegacyTranslationOption}
              translatorSelectedLocalTranslationCompatible={
                translatorSelectedLocalTranslationCompatible
              }
              selectedTranslatorSfxCleanOption={
                selectedTranslatorSfxCleanDisplayOption
              }
              formatAioStageOptionLabel={formatAioStageOptionLabel}
              resolveLocalModelFocusForStage={resolveLocalModelFocusForStage}
              openModelManagerForStage={openModelManagerForStage}
              cleanerAiOptionsForSelect={cleanerAiOptionsForSelect}
              selectTranslatorSfxCleanModel={selectTranslatorSfxCleanModel}
              showLlmSettingsPanel={showLlmSettingsPanel}
              translatorTextImportRef={translatorTextImportRef}
              translatorImageImportRef={translatorImageImportRef}
              runTranslatorText={runTranslatorText}
              processTranslatorVisual={processTranslatorVisual}
              handleTranslatorTextImport={handleTranslatorTextImport}
              handleTranslatorImageUpload={handleTranslatorImageUpload}
              activeId={resolvedActiveId}
              retranslateTranslatorRegions={retranslateTranslatorRegions}
            />
        )}
        <WorkflowSidebarPanelsSection
          stitchBatchPlans={stitchBatchPlans}
          stitchAutoBatchIndexes={stitchAutoBatchIndexes}
        />
        <InfoModesToolsPanel mode={mode} />
        {deferredStageMode === 'enhance' && (
            <EnhanceToolsPanelSection
              isDesktopRuntime={isDesktopRuntime}
              selectedEnhanceModel={selectedEnhanceModel}
              selectedEnhanceInstallState={selectedEnhanceInstallState}
              filteredEnhanceModels={filteredEnhanceModels}
              setEnhanceModelManagerOpen={setEnhanceModelManagerOpen}
              importSelectedEnhanceModel={importSelectedEnhanceModel}
              installSelectedEnhanceModel={installSelectedEnhanceModel}
              processEnhance={processEnhance}
            />
        )}
        <ReviewRawToolsPanel
          mode={mode}
          subMode={subMode}
          imagesCount={images.length}
          processing={processing}
          setStatusMessage={setStatusMessage}
        />
      </DashboardRightSidebar>

      <DashboardOverlays
        shortcutCenterOpen={shortcutCenterOpen}
        keyboardShortcutConfig={keyboardShortcutConfig}
        handleKeyboardShortcutConfigChange={handleKeyboardShortcutConfigChange}
        closeShortcutCenter={closeShortcutCenter}
        bugReportModalOpen={bugReportModalOpen}
        setBugReportModalOpen={setBugReportModalOpen}
        mode={mode}
        userEmail={authUser?.email ?? user.email}
        onboardingOpen={onboarding.isOpen}
        onboardingIsReviewing={onboarding.isReviewing}
        userId={authUser?.id ?? null}
        githubUrl={projectGithubUrl}
        onCloseOnboarding={onboarding.close}
        onStartTour={replayTour}
        onOpenSettingsTab={openSettingsOnTab}
        onOpenExternalUrl={openProjectExternalLink}
        onOpenModelManager={() => openModelManagerForStage('detectText')}
        onInstallModels={installAllTranslationModels}
        onRetryModel={retryTranslationModel}
        onCancelModel={cancelTranslationModel}
        onCancelAllModels={cancelAllTranslationModels}
      />
      <DashboardModelManagers
        activeModelManagerStage={activeModelManagerStage}
        aioSrcLang={aioSrcLang}
        aioStageSelection={aioStageSelection}
        aioStageOptions={aioStageOptions}
        aioOcrStageOptions={ocrStageOptionsForSelect}
        translationFreeProviderManagerSection={
          translationFreeProviderManagerSection
        }
        ocrFreeProviderManagerSection={ocrFreeProviderManagerSection}
        translationCustomProfilesManagerSection={
          translationCustomProfilesManagerSection
        }
        ocrCustomProfilesManagerSection={ocrCustomProfilesManagerSection}
        closeModelManagerForStage={closeModelManagerForStage}
        setModelModalLanguageFilter={setModelModalLanguageFilter}
        installTranslationModel={installTranslationModel}
        updateTranslationModel={updateTranslationModel}
        uninstallTranslationModel={uninstallTranslationModel}
        retryTranslationModel={retryTranslationModel}
        cancelTranslationModel={cancelTranslationModel}
        installAllTranslationModels={installAllTranslationModels}
        cancelAllTranslationModels={cancelAllTranslationModels}
        checkModelUpdatesNow={checkModelUpdatesNow}
        setAioStageSelection={setAioStageSelection}
        selectAioRecognizeTextModel={selectAioRecognizeTextModel}
        setStatusMessage={setStatusMessage}
        enhanceModelManagerOpen={enhanceModelManagerOpen}
        setEnhanceModelManagerOpen={setEnhanceModelManagerOpen}
        enhanceModelId={enhanceModelId}
        setEnhanceModelId={setEnhanceModelId}
        importOnnxModelFromStorage={importOnnxModelFromStorage}
        refreshModelState={refreshModelState}
      />
      <CleanerAiRecognizeTextModelManagerModal
        freeProviderSection={cleanerAiFreeProviderManagerSection}
        customProfilesSection={cleanerAiCustomProfilesManagerSection}
        defaultLanguageFilter={modelModalLanguageFilter || aioSrcLang}
        selectCleanerAiModel={selectCleanerAiModel}
        onSetLanguageFilter={setModelModalLanguageFilter}
        onInstallModel={installTranslationModel}
        onUpdateModel={updateTranslationModel}
        onUninstallModel={uninstallTranslationModel}
        onRetryModel={retryTranslationModel}
        onCancelModel={cancelTranslationModel}
        onInstallAll={installAllTranslationModels}
        onCancelAll={cancelAllTranslationModels}
        onCheckUpdatesNow={checkModelUpdatesNow}
      />
    </div>
  );
});
