import { createContext, memo, useContext, type ReactNode, type RefObject } from 'react';

import type { AioStageOption } from '@/models/aioStageCatalog';
import type { KeyboardShortcutConfigV2 } from '@/shortcuts/keyboardShortcuts';
import type { AioStageKey } from '@/types/aioModelPresets';
import type { AioManualStageStatus, AioPipelineSnapshotKey, DownloadItem, LoadedImage, ProcessableMode, SubMode, ToolMode } from '@/types/dashboard.types';
import type { CustomLlmProfile } from '@/utils/customLlm';
import { useShallowStableObject } from '@/utils/shallowStable';
import type { StageTabDef } from '@/pages/AioStageTabBar';
import type { SnapshotLabels } from '@/pages/dashboard/hooks/aio-snapshot.normalization';
import type { OnboardingState } from '@/hooks/useOnboardingFlow';
import type { useAuth } from '@/hooks/useAuth';
import type { useDashboardAccountSync } from '@/hooks/useDashboardAccountSync';
import type { useDashboardExternalActions } from '@/hooks/useDashboardExternalActions';
import type { useDashboardModelManager } from '@/hooks/useDashboardModelManager';
import type { useDashboardShellLayout } from '@/hooks/useDashboardShellLayout';
import type { useDashboardTour } from '@/hooks/useDashboardTour';
import type { useDashboardUsageAndPresence } from '@/hooks/useDashboardUsageAndPresence';
import type { useModelManager } from '@/hooks/useModelManager';
import type { useRenderFontCatalog } from '@/hooks/useRenderFontCatalog';
import type {
  useAioManualExecution,
  useAioModelSelection,
  useAioPipelineExecution,
  useAioPresetEditor,
} from '@/pages/dashboard/hooks/aio-pipeline';
import type {
  useCleanerActions,
  useCleanerManualEdits,
  useCleanerModelSelection,
  useCleanerRegionEditing,
  useCleanerWandHealing,
} from '@/pages/dashboard/hooks/cleaner';
import type {
  useDashboardEnhanceActions,
  useEnhanceInstallAction,
  useEnhanceModelSelection,
} from '@/pages/dashboard/hooks/enhance';
import type {
  useDashboardDownloadActions,
  useDashboardPsdDownload,
} from '@/pages/dashboard/hooks/export-download';
import type {
  useDashboardImageCollection,
  useDashboardUploads,
} from '@/pages/dashboard/hooks/image-collection';
import type {
  useAioManualEdits,
  useAioWandHealing,
  useManualToolToggles,
} from '@/pages/dashboard/hooks/manual-tools';
import type {
  useAioRegionEditing,
  useAioRegionSnapshotSync,
} from '@/pages/dashboard/hooks/region-editor';
import type {
  useTranslatorImports,
  useTranslatorRegionEditing,
  useTranslatorRetranslate,
  useTranslatorTextActions,
  useTranslatorVisualActions,
} from '@/pages/dashboard/hooks/translator';
import type {
  useTypographerControls,
  useTypographerWorkspace,
} from '@/pages/dashboard/hooks/typographer';
import type { useStitchWorkspace } from '@/pages/dashboard/hooks/utility-workspaces';
import type { useWorkspacePersistence } from '@/pages/dashboard/hooks/workspace-persistence';

type ShellLayout = ReturnType<typeof useDashboardShellLayout>;
type ExternalActions = ReturnType<typeof useDashboardExternalActions>;
type WorkspacePersistence = ReturnType<typeof useWorkspacePersistence>;
type Tour = ReturnType<typeof useDashboardTour>;
type Auth = ReturnType<typeof useAuth>;
type AccountSync = ReturnType<typeof useDashboardAccountSync>;
type UsageAndPresence = ReturnType<typeof useDashboardUsageAndPresence>;
type ModelManager = ReturnType<typeof useModelManager>;
type ModelManagerPanel = ReturnType<typeof useDashboardModelManager>;
type RenderFontCatalog = ReturnType<typeof useRenderFontCatalog>;
type AioSnapshotSync = ReturnType<typeof useAioRegionSnapshotSync>;
type CleanerRegionEditing = ReturnType<typeof useCleanerRegionEditing>;
type TranslatorRegionEditing = ReturnType<typeof useTranslatorRegionEditing>;
type CleanerWandHealing = ReturnType<typeof useCleanerWandHealing>;
type AioModelSelection = ReturnType<typeof useAioModelSelection>;
type AioRegionEditing = ReturnType<typeof useAioRegionEditing>;
type TypographerControls = ReturnType<typeof useTypographerControls>;
type TypographerWorkspace = ReturnType<typeof useTypographerWorkspace>;
type AioManualEdits = ReturnType<typeof useAioManualEdits>;
type CleanerManualEdits = ReturnType<typeof useCleanerManualEdits>;
type AioWandHealing = ReturnType<typeof useAioWandHealing>;
type ManualToolToggles = ReturnType<typeof useManualToolToggles>;
type AioManualExecution = ReturnType<typeof useAioManualExecution>;
type AioPipelineExecution = ReturnType<typeof useAioPipelineExecution>;
type AioPresetEditor = ReturnType<typeof useAioPresetEditor>;
type CleanerModelSelection = ReturnType<typeof useCleanerModelSelection>;
type StitchWorkspace = ReturnType<typeof useStitchWorkspace>;
type ImageCollection = ReturnType<typeof useDashboardImageCollection>;
type Uploads = ReturnType<typeof useDashboardUploads>;
type DownloadActions = ReturnType<typeof useDashboardDownloadActions>;
type PsdDownload = ReturnType<typeof useDashboardPsdDownload>;
type TranslatorTextActions = ReturnType<typeof useTranslatorTextActions>;
type TranslatorVisualActions = ReturnType<typeof useTranslatorVisualActions>;
type TranslatorRetranslate = ReturnType<typeof useTranslatorRetranslate>;
type TranslatorImports = ReturnType<typeof useTranslatorImports>;
type EnhanceSelection = ReturnType<typeof useEnhanceModelSelection>;
type EnhanceActions = ReturnType<typeof useDashboardEnhanceActions>;

export interface DashboardShellActionsContextValue {
  handleModeChange: (newMode: ToolMode) => void;
  handleKeyboardShortcutConfigChange: (nextConfig: KeyboardShortcutConfigV2) => void;
  mobileNavOpen: boolean;
  setMobileNavOpen: ShellLayout['setMobileNavOpen'];
  mobileSidebarOpen: boolean;
  setMobileSidebarOpen: ShellLayout['setMobileSidebarOpen'];
  mobileToolsOpen: boolean;
  setMobileToolsOpen: ShellLayout['setMobileToolsOpen'];
  desktopSidebarCollapsed: ShellLayout['desktopSidebarCollapsed'];
  toolsPanelCollapsed: ShellLayout['toolsPanelCollapsed'];
  setToolsPanelCollapsed: ShellLayout['setToolsPanelCollapsed'];
  leftSidebarWidth: ShellLayout['leftSidebarWidth'];
  rightSidebarWidth: ShellLayout['rightSidebarWidth'];
  rightSidebarRef?: RefObject<HTMLElement | null>;
  leftSidebarRef?: RefObject<HTMLElement | null>;
  isCompactViewport: boolean;
  toolsPanelVisible: ShellLayout['toolsPanelVisible'];
  toggleDesktopSidebar: ShellLayout['toggleDesktopSidebar'];
  toggleDesktopToolsPanel: ShellLayout['toggleDesktopToolsPanel'];
  startSidebarResize: ShellLayout['startSidebarResize'];
  resizeLeftSidebarBy: ShellLayout['resizeLeftSidebarBy'];
  resizeRightSidebarBy: ShellLayout['resizeRightSidebarBy'];
  resetLeftSidebarWidth: ShellLayout['resetLeftSidebarWidth'];
  resetRightSidebarWidth: ShellLayout['resetRightSidebarWidth'];
  handleToolsToggle: ShellLayout['handleToolsToggle'];
  getRootProps: Uploads['getRootProps'];
  getInputProps: Uploads['getInputProps'];
  isDragActive: boolean;
  removeImage: ImageCollection['removeImage'];
  activeImage: LoadedImage | null;
  modeLabel: string;
  getPreviewSrc: ImageCollection['getPreviewSrc'];
  workspaceHistory: WorkspacePersistence['workspaceHistory'];
  handleWorkspaceUndo: WorkspacePersistence['handleWorkspaceUndo'];
  handleWorkspaceRedo: WorkspacePersistence['handleWorkspaceRedo'];
  exportCurrentWorkspace: WorkspacePersistence['exportCurrentWorkspace'];
  importWorkspaceFile: WorkspacePersistence['importWorkspaceFile'];
  closeWorkspace: WorkspacePersistence['closeWorkspace'];
  hasDownloadActions: boolean;
  hasDownloads: boolean;
  activeDownloadScope: ProcessableMode | null;
  canExportAioMetadata: boolean;
  hasInpaintedOutputs: boolean;
  canExportPsd: boolean;
  hasAioRenderRegionsForPsd: boolean;
  handleDownload: DownloadActions['handleDownload'];
  handleDownloadPsd: PsdDownload;
  authUser: Auth['user'];
  logout: Auth['logout'];
  userDisplayName: UsageAndPresence['userDisplayName'];
  userDisplayEmail: UsageAndPresence['userDisplayEmail'];
  emailVerificationRequired: UsageAndPresence['emailVerificationRequired'];
  verifyEmailSending: AccountSync['verifyEmailSending'];
  handleSendVerificationEmail: AccountSync['handleSendVerificationEmail'];
  replayTour: Tour['replayTour'];
  onboarding: OnboardingState;
  openShortcutCenter: ExternalActions['openShortcutCenter'];
  shortcutCenterOpen: ExternalActions['shortcutCenterOpen'];
  closeShortcutCenter: ExternalActions['closeShortcutCenter'];
  bugReportModalOpen: ExternalActions['bugReportModalOpen'];
  setBugReportModalOpen: ExternalActions['setBugReportModalOpen'];
  openBugReportModal: ExternalActions['openBugReportModal'];
  openProjectExternalLink: ExternalActions['openProjectExternalLink'];
  projectDiscordUrl: ExternalActions['projectDiscordUrl'];
  projectWebsiteUrl: ExternalActions['projectWebsiteUrl'];
  projectGithubUrl: ExternalActions['projectGithubUrl'];
  openSettingsOnTab: ExternalActions['openSettingsOnTab'];
  openSettingsOnPresetsTab: ExternalActions['openSettingsOnPresetsTab'];
  openSettingsOnIntegrationsTab: ExternalActions['openSettingsOnIntegrationsTab'];
  openSettingsOnRuntimeTab: ExternalActions['openSettingsOnRuntimeTab'];
}

export interface DashboardRegionActionsContextValue {
  manualDockVisible: boolean;
  manualDockRightOffset: number;
  isAioManualMode: boolean;
  activeStageAllowsAreaTools: boolean;
  activeStageAllowsSegmentTools: boolean;
  activeStageAllowsManualImageTools: boolean;
  selectAioRegionForImage: AioSnapshotSync['selectAioRegionForImage'];
  updateAioRegionsForImage: AioSnapshotSync['updateAioRegionsForImage'];
  selectCleanerRegionForImage: CleanerRegionEditing['selectCleanerRegionForImage'];
  updateCleanerRegionsForImage: CleanerRegionEditing['updateCleanerRegionsForImage'];
  selectTranslatorRegionForImage: TranslatorRegionEditing['selectTranslatorRegionForImage'];
  updateTranslatorRegionsForImage: TranslatorRegionEditing['updateTranslatorRegionsForImage'];
  getAioManualImageEditState: AioManualEdits['getAioManualImageEditState'];
  patchAioManualImageEditState: AioManualEdits['patchAioManualImageEditState'];
  getCleanerManualImageEditState: CleanerManualEdits['getCleanerManualImageEditState'];
  patchCleanerManualImageEditState: CleanerManualEdits['patchCleanerManualImageEditState'];
  runAioMagicWandForImage: AioWandHealing['runAioMagicWandForImage'];
  applyAioHealingMaskForImage: AioWandHealing['applyAioHealingMaskForImage'];
  runCleanerMagicWandForImage: CleanerWandHealing['runCleanerMagicWandForImage'];
  applyCleanerHealingMaskForImage: CleanerWandHealing['applyCleanerHealingMaskForImage'];
  refineActiveTypographerShape: TypographerControls['refineActiveTypographerShape'];
  applyAutoDetectedShapeToActiveRegion: AioRegionEditing['applyAutoDetectedShapeToActiveRegion'];
  applyAutoDetectedShapeToRegionById: AioRegionEditing['applyAutoDetectedShapeToRegionById'];
  applyTypographyPresetToRegionById: AioRegionEditing['applyTypographyPresetToRegionById'];
  convertRegionShapeById: AioRegionEditing['convertRegionShapeById'];
  duplicateSelectedTypographerRegion: AioRegionEditing['duplicateSelectedTypographerRegion'];
  convertActiveTypographerShape: AioRegionEditing['convertActiveTypographerShape'];
  clearAioRegionsForActiveImage: AioRegionEditing['clearAioRegionsForActiveImage'];
  applyHealingFromActiveWandSelection: AioWandHealing['applyHealingFromActiveWandSelection'];
  clearManualWandSelection: (imageId: string) => void;
  toggleManualToolsConfig: ManualToolToggles['toggleManualToolsConfig'];
  toggleManualImageTool: ManualToolToggles['toggleManualImageTool'];
  clearCleanerManualPaintForImage: CleanerManualEdits['clearCleanerManualPaintForImage'];
  clearAioManualPaintForImage: AioManualEdits['clearAioManualPaintForImage'];
  resetCleanerManualImageEditsForImage: CleanerManualEdits['resetCleanerManualImageEditsForImage'];
  resetAioManualImageEditsForImage: AioManualEdits['resetAioManualImageEditsForImage'];
  activeHasManualWandSelection: boolean;
  activeManualHealingBusy: boolean;
  activeHasManualPaintLayer: boolean;
  activeHasManualEdits: boolean;
  typographerWorkspace: TypographerWorkspace;
  updateActiveRenderMode: AioRegionEditing['updateActiveRenderMode'];
  removeSelectedAioRegion: AioRegionEditing['removeSelectedAioRegion'];
  applyActiveRenderStyleToAllRegions: AioRegionEditing['applyActiveRenderStyleToAllRegions'];
  activeImageRenderStageActive: boolean;
  loadRenderFontCatalog: RenderFontCatalog['loadRenderFontCatalog'];
  fontCatalogLoading: boolean;
  fontCatalogImporting: boolean;
  fontCatalogError: RenderFontCatalog['fontCatalogError'];
  handleRenderFontImport: RenderFontCatalog['handleRenderFontImport'];
  renderFontRefreshToken: RenderFontCatalog['renderFontRefreshToken'];
  availableRenderFonts: RenderFontCatalog['availableRenderFonts'];
  applyActiveTypographyPresetToSelection: AioRegionEditing['applyActiveTypographyPresetToSelection'];
  applyActiveTypographyPresetToImage: AioRegionEditing['applyActiveTypographyPresetToImage'];
  handleTypographerPresetChange: TypographerControls['handleTypographerPresetChange'];
  handleTypographerSaveSnapshot: TypographerControls['handleTypographerSaveSnapshot'];
  handleTypographerRestoreSnapshot: TypographerControls['handleTypographerRestoreSnapshot'];
  handleTypographerDraftChange: TypographerControls['handleTypographerDraftChange'];
  handleTypographerBuildQueue: TypographerControls['handleTypographerBuildQueue'];
  handleTypographerClearQueue: TypographerControls['handleTypographerClearQueue'];
  applySelectedTypographerQueueItem: TypographerControls['applySelectedTypographerQueueItem'];
  applyNextTypographerQueueItem: TypographerControls['applyNextTypographerQueueItem'];
  handleTypographerToggleMultiBubble: TypographerControls['handleTypographerToggleMultiBubble'];
  handleTypographerImportQueueText: TypographerControls['handleTypographerImportQueueText'];
  handleUpdateTypographyPreset: AioRegionEditing['handleUpdateTypographyPreset'];
}

export interface DashboardPipelineActionsContextValue {
  getAioImageSnapshotMeta: (imageId: string) => {
    index: number;
    canRewind: boolean;
    canForward: boolean;
    label: string | null;
    key: AioPipelineSnapshotKey | null;
  };
  getAioFallbackStageKey: () => AioPipelineSnapshotKey;
  getAioDownloadItemForImage: (imageId: string) => DownloadItem | null;
  rewindAioPipelineForImage: (imageId: string) => void;
  forwardAioPipelineForImage: (imageId: string) => void;
  handleAioSubModeChange: (nextMode: SubMode) => void;
  rewindAioPipeline: () => void;
  forwardAioPipeline: () => void;
  setManualStageForActiveImage: AioManualExecution['setManualStageForActiveImage'];
  executeManualStageForActiveImage: AioManualExecution['executeManualStageForActiveImage'];
  skipManualStageForActiveImage: AioManualExecution['skipManualStageForActiveImage'];
  handleExecuteManualAioStage: AioManualExecution['handleExecuteManualAioStage'];
  activeManualStageStatus: AioManualStageStatus | null;
  stopAioExecution: () => void;
  processAIO: AioPipelineExecution['processAIO'];
  processAioAi: AioPipelineExecution['processAioAi'];
  activeAioStageKey: AioPipelineSnapshotKey;
  aioPipelineStageProgressLabels: SnapshotLabels;
  normalizedAioSourceLanguage: AioPresetEditor['normalizedAioSourceLanguage'];
  presetsForCurrentLanguage: AioPresetEditor['presetsForCurrentLanguage'];
  activePresetForCurrentLanguage: AioPresetEditor['activePresetForCurrentLanguage'];
  presetEditorStageOptions: AioPresetEditor['presetEditorStageOptions'];
  aioPresetEditorOpen: AioPresetEditor['aioPresetEditorOpen'];
  handlePresetSelectionChange: AioPresetEditor['handlePresetSelectionChange'];
  openCreatePresetEditor: AioPresetEditor['openCreatePresetEditor'];
  openEditPresetEditor: AioPresetEditor['openEditPresetEditor'];
  closePresetEditor: AioPresetEditor['closePresetEditor'];
  handleDeleteActivePreset: AioPresetEditor['handleDeleteActivePreset'];
  handleSaveCurrentSelectionAsPreset: AioPresetEditor['handleSaveCurrentSelectionAsPreset'];
  handleSavePresetEditor: AioPresetEditor['handleSavePresetEditor'];
  availableDetectStageOptions: AioStageOption[];
  availableOcrStageOptions: AioStageOption[];
  availableTranslationStageOptions: AioStageOption[];
  availableSegmentStageOptions: AioStageOption[];
  availableCleanStageOptions: AioStageOption[];
  selectedDetectModel: AioStageOption | null;
  selectedOcrModel: AioStageOption | null;
  selectedSegmentModel: AioStageOption | null;
  selectedCleanModel: AioStageOption | null;
  formatAioStageOptionLabel: AioModelSelection['formatAioStageOptionLabel'];
  resolveLocalModelFocusForStage: AioModelSelection['resolveLocalModelFocusForStage'];
  selectAioLocalStageModel: AioModelSelection['selectAioLocalStageModel'];
  selectAioRecognizeTextModel: AioModelSelection['selectAioRecognizeTextModel'];
  selectAioTranslationModel: AioModelSelection['selectAioTranslationModel'];
  selectedDetectStatusText: AioModelSelection['selectedDetectStatusText'];
  selectedOcrStatusText: AioModelSelection['selectedOcrStatusText'];
  selectedSegmentStatusText: AioModelSelection['selectedSegmentStatusText'];
  selectedCleanStatusText: AioModelSelection['selectedCleanStatusText'];
  selectedTranslationModelState: ModelManager['state']['entries'][string] | null;
  selectedCustomTranslationProfile: CustomLlmProfile | null;
  selectedLegacyTranslationOption: AioStageOption | null;
  aioStageLabels: Record<AioStageKey, string>;
  STAGE_TABS: StageTabDef[];
  showLlmSettingsPanel: boolean;
  llmSettingsSupportSummary: string;
  cleanerAiOptionsForSelect: AioStageOption[];
  cleanerAvailableOcrStageOptions: AioStageOption[];
  cleanerAvailableSegmentStageOptions: AioStageOption[];
  cleanerAvailableCleanStageOptions: AioStageOption[];
  selectedOcrCloudOption: AioStageOption | null;
  selectedCleanerAiDisplayOption: AioStageOption | null;
  selectCleanerAiModel: CleanerModelSelection['selectCleanerAiModel'];
  handleClean: ReturnType<typeof useCleanerActions>;
  runTranslatorText: TranslatorTextActions;
  handleTranslatorTextImport: TranslatorImports['handleTranslatorTextImport'];
  handleTranslatorImageUpload: TranslatorImports['handleTranslatorImageUpload'];
  translatorAvailableOcrStageOptions: AioStageOption[];
  selectedTranslatorOcrCloudOption: AioStageOption | null;
  translatorSelectedLocalTranslationCompatible: boolean;
  selectedTranslatorSfxCleanDisplayOption: AioStageOption | null;
  selectTranslatorSfxCleanModel: (modelKey: string) => void;
  processTranslatorVisual: TranslatorVisualActions;
  retranslateTranslatorRegions: TranslatorRetranslate;
  stitchBatchPlans: StitchWorkspace['stitchBatchPlans'];
  stitchAutoBatchIndexes: StitchWorkspace['stitchAutoBatchIndexes'];
  selectedEnhanceModel: EnhanceSelection['selectedEnhanceModel'];
  selectedEnhanceInstallState: EnhanceSelection['selectedEnhanceInstallState'];
  filteredEnhanceModels: EnhanceSelection['filteredEnhanceModels'];
  setEnhanceModelManagerOpen: ModelManagerPanel['setEnhanceModelManagerOpen'];
  importSelectedEnhanceModel: EnhanceActions['importSelectedEnhanceModel'];
  installSelectedEnhanceModel: ReturnType<typeof useEnhanceInstallAction>;
  processEnhance: EnhanceActions['processEnhance'];
}

export interface DashboardModelsActionsContextValue {
  openModelManagerForStage: ModelManagerPanel['openModelManagerForStage'];
  modelModalLanguageFilter: string;
  activeModelManagerStage: ModelManagerPanel['activeModelManagerStage'];
  ocrStageOptionsForSelect: AioStageOption[];
  translationFreeProviderManagerSection: ReactNode;
  ocrFreeProviderManagerSection: ReactNode;
  translationCustomProfilesManagerSection: ReactNode;
  ocrCustomProfilesManagerSection: ReactNode;
  cleanerAiFreeProviderManagerSection: ReactNode;
  cleanerAiCustomProfilesManagerSection: ReactNode;
  setModelModalLanguageFilter: ModelManager['setModalLanguageFilter'];
  installTranslationModel: ModelManager['installModel'];
  updateTranslationModel: ModelManager['updateModel'];
  uninstallTranslationModel: ModelManager['uninstallModel'];
  retryTranslationModel: ModelManager['retryModel'];
  cancelTranslationModel: ModelManager['cancelModel'];
  installAllTranslationModels: ModelManager['installAll'];
  cancelAllTranslationModels: ModelManager['cancelAll'];
  checkModelUpdatesNow: ModelManager['refreshRemoteModelUpdates'];
  closeModelManagerForStage: ModelManagerPanel['closeModelManagerForStage'];
  enhanceModelManagerOpen: ModelManagerPanel['enhanceModelManagerOpen'];
  refreshModelState: ModelManager['refreshModelState'];
}

const ShellActionsContext = createContext<DashboardShellActionsContextValue | null>(null);
const RegionActionsContext = createContext<DashboardRegionActionsContextValue | null>(null);
const PipelineActionsContext = createContext<DashboardPipelineActionsContextValue | null>(null);
const ModelsActionsContext = createContext<DashboardModelsActionsContextValue | null>(null);

export interface DashboardActionsProviderProps {
  shell: DashboardShellActionsContextValue;
  region: DashboardRegionActionsContextValue;
  pipeline: DashboardPipelineActionsContextValue;
  models: DashboardModelsActionsContextValue;
  children: ReactNode;
}

export const DashboardActionsProvider = memo(function DashboardActionsProvider({
  shell,
  region,
  pipeline,
  models,
  children,
}: DashboardActionsProviderProps) {
  const stableShell = useShallowStableObject(shell);
  const stableRegion = useShallowStableObject(region);
  const stablePipeline = useShallowStableObject(pipeline);
  const stableModels = useShallowStableObject(models);
  return (
    <ShellActionsContext.Provider value={stableShell}>
      <RegionActionsContext.Provider value={stableRegion}>
        <PipelineActionsContext.Provider value={stablePipeline}>
          <ModelsActionsContext.Provider value={stableModels}>
            {children}
          </ModelsActionsContext.Provider>
        </PipelineActionsContext.Provider>
      </RegionActionsContext.Provider>
    </ShellActionsContext.Provider>
  );
});

export function useDashboardShellActions(): DashboardShellActionsContextValue {
  const ctx = useContext(ShellActionsContext);
  if (!ctx) {
    throw new Error('useDashboardShellActions must be used within DashboardActionsProvider');
  }
  return ctx;
}

export function useDashboardRegionActions(): DashboardRegionActionsContextValue {
  const ctx = useContext(RegionActionsContext);
  if (!ctx) {
    throw new Error('useDashboardRegionActions must be used within DashboardActionsProvider');
  }
  return ctx;
}

export function useDashboardPipelineActions(): DashboardPipelineActionsContextValue {
  const ctx = useContext(PipelineActionsContext);
  if (!ctx) {
    throw new Error('useDashboardPipelineActions must be used within DashboardActionsProvider');
  }
  return ctx;
}

export function useDashboardModelsActions(): DashboardModelsActionsContextValue {
  const ctx = useContext(ModelsActionsContext);
  if (!ctx) {
    throw new Error('useDashboardModelsActions must be used within DashboardActionsProvider');
  }
  return ctx;
}
