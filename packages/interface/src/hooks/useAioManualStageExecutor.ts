import { useCallback, useMemo, useEffect, useRef } from 'react';
import { resolveWorkGlossarySettings } from '../pages/dashboard/hooks/translator.execution';
import { useLlmProvidersStore } from '../pages/dashboard/stores/llm-providers-store';

import { useI18n } from '../i18n';
import {
  AIO_CLEAN_AI_STAGE_LABEL_KEY,
  AIO_MANUAL_STAGE_ORDER,
  AIO_STAGE_LABEL_KEYS,
  getAioPipelineStageLabels,
} from '../constants/dashboard.constants';
import {
  DEFAULT_DETECT_MAX_AREA_RATIO,
  ensureStageModelReadiness,
  getAioStageReadiness,
  resolveAioCleanAiReadiness,
  resolveUpstreamRegions,
  runCleanImageAiStage,
  runCleanImageStage,
  runDetectTextStage,
  runGetTranslationsStage,
  runRecognizeTextStage,
  runSegmentTextStage,
  stageCatalogOption,
  stageKeyForRefusalStage,
  stageTransportNoticeDetail,
  StageModelRefusalError,
  type StageRegions,
  type StageReadinessReady,
} from '../aio-stages';
import { clamp } from '../utils/dashboard.utils';
import {
  releaseBackendExecutionResources,
  type BackendCleanupReason,
} from '../utils/backendExecutionGuard';
import { applyModePresetBindingsToRegions } from '../typography/autoModeApply';
import { normalizeManualRegions } from '../utils/detectTextRegions';
import {
  materializePageForProcessing,
  releasePage,
  type MaterializedPage,
} from '../utils/page-source';
import {
  type CustomLlmProfile,
} from '../utils/customLlm';
import type { RenderTextStyle } from '../utils/renderText';
import type {
  AioDownloadEntry,
  AioManualImageEditState,
  AioPipelineSnapshotKey,
  AioTextRegion,
  LoadedImage,
  RuntimeExecutionNotice,
} from '../types/dashboard.types';
import type { AioStageOption } from '../models/aioStageCatalog';
import { isHibiGlobalOcrModelKey } from '../models/aioStageCatalog.data';
import { TRANSLATION_MODELS_REGISTRY } from '../models/translation-models-registry';
import { resolveTranslationStageExecutionKey } from '../utils/translationAutoResolution';
import { useAioPipelineStore } from '../pages/dashboard/stores/aio-pipeline-store';
import { useManualToolsStore } from '../pages/dashboard/stores/manual-tools-store';
import { useRegionEditorStore } from '../pages/dashboard/stores/region-editor-store';
import { patchAioSnapshotStageForImage } from '../pages/dashboard/hooks/aio-snapshot.commands';
import { isPreviousManualStageFinished } from '../pages/dashboard/lib/manual-stage-gate';

interface ModelManagerEntryLike {
  status: string;
  model: {
    id: string;
    name: string;
  };
}

interface UseAioManualStageExecutorArgs {
  activeId: string | null;
  processing: boolean;
  images: LoadedImage[];
  aioAutoProcessedImageById: Record<string, boolean>;
  aioStageOptions: {
    detectText: AioStageOption[];
    recognizeText: AioStageOption[];
    segmentText: AioStageOption[];
    cleanImage: AioStageOption[];
  };
  aioStageSelection: {
    detectText: string;
    recognizeText: string;
    getTranslations: string;
    segmentText: string;
    cleanImage: string;
  };
  aioSrcLang: string;
  aioTgtLang: string;
  aioMaskDilation: number;
  aioHdStrategy: string;
  aioHdResizeLimit: number;
  aioHdCropMargin: number;
  aioHdCropTriggerSize: number;
  gpuStages?: { detectText: boolean; recognizeText: boolean; segmentText: boolean; cleanImage: boolean };
  minRegionSize: number;
  renderDefaultStyle: RenderTextStyle;
  localApiUrl: string;
  modelEntries: Record<string, ModelManagerEntryLike | undefined>;
  selectedCustomOcrProfile: CustomLlmProfile | null;
  selectedCustomTranslationProfile: CustomLlmProfile | null;
  cleanViaAi: boolean;
  cleanAiModelKey: string;
  cleanAiInstructions: string;
  openModelManagerForStage: (stage: string, options?: Record<string, unknown>) => void;
  getAioStageOption: (stageKey: 'recognizeText' | 'getTranslations', key: string) => AioStageOption | null;
  parseApiError: (response: Response) => Promise<string>;
  getAioRegionsFromSnapshot: (stageKey: AioPipelineSnapshotKey, imageId: string) => AioTextRegion[];
  getAioManualImageEditState: (imageId: string) => AioManualImageEditState;
  completeManualStageForImage: (imageId: string, stageIndex: number, status: 'done' | 'skipped') => void;
  recordProcessedPages: (pages: number) => void;
  syncDiscordForTab: () => Promise<void> | void;
  setProcessing: (value: boolean) => void;
  setProgress: (value: number) => void;
  setStatusMessage: (value: string) => void;
  applyDetectedGradientToStyle: (region: AioTextRegion, style: RenderTextStyle) => RenderTextStyle;
  getAbortSignal: () => AbortSignal | null;
  onStageStart: (stageKey: AioPipelineSnapshotKey, image: LoadedImage, index: number) => void;
  setRuntimeExecutionNotice: (notice: RuntimeExecutionNotice | null) => void;
}

function recordStageModelRefusal(error: unknown): void {
  if (!(error instanceof StageModelRefusalError)) {
    return;
  }
  const stageKey = stageKeyForRefusalStage(error.refusal.stage);
  if (stageKey !== null) {
    useAioPipelineStore
      .getState()
      .setAioStageModelRefusal(stageKey, error.refusal);
  }
}

export function useAioManualStageExecutor({
  activeId,
  processing,
  images,
  aioAutoProcessedImageById,
  aioStageOptions,
  aioStageSelection,
  aioSrcLang,
  aioTgtLang,
  aioMaskDilation,
  aioHdStrategy,
  aioHdResizeLimit,
  aioHdCropMargin,
  aioHdCropTriggerSize,
  gpuStages,
  minRegionSize,
  renderDefaultStyle,
  localApiUrl,
  modelEntries,
  selectedCustomOcrProfile,
  selectedCustomTranslationProfile,
  cleanViaAi,
  cleanAiModelKey,
  cleanAiInstructions,
  openModelManagerForStage,
  getAioStageOption,
  parseApiError,
  getAioRegionsFromSnapshot,
  getAioManualImageEditState,
  completeManualStageForImage,
  recordProcessedPages,
  syncDiscordForTab,
  setProcessing,
  setProgress,
  setStatusMessage,
  applyDetectedGradientToStyle,
  getAbortSignal,
  onStageStart,
  setRuntimeExecutionNotice,
}: UseAioManualStageExecutorArgs) {
  const customLlmProfiles = useLlmProvidersStore((s) => s.customLlmProfiles);
  const cleanCustomProfiles = useMemo(
    () => customLlmProfiles.filter((profile) => profile.stage === 'clean'),
    [customLlmProfiles],
  );
  const { t } = useI18n();
  const noticeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimeoutRef.current) {
        clearTimeout(noticeTimeoutRef.current);
      }
    };
  }, []);

  return useCallback(async () => {
    if (!activeId) {
      setStatusMessage(t('aioManual.selectImage'));
      return;
    }
    if (processing) return;

    const activeImageData = images.find((image) => image.id === activeId);
    if (!activeImageData) {
      setStatusMessage(t('aioManual.imageNotFound'));
      return;
    }
    const progress =
      useAioPipelineStore.getState().aioManualProgressByImage[activeId];
    if (!progress) {
      setStatusMessage(t('aioManual.progressNotInitialized'));
      return;
    }
    const stageIndex = clamp(progress.currentIndex, 0, AIO_MANUAL_STAGE_ORDER.length - 1);
    const stageKey = AIO_MANUAL_STAGE_ORDER[stageIndex];
    if (!stageKey) return;
    const stageLabel = getAioPipelineStageLabels(t)[stageKey];
    const stageRegionsFromSnapshot = (): StageRegions => ({
      detectText: getAioRegionsFromSnapshot('detectText', activeId),
      recognizeText: getAioRegionsFromSnapshot('recognizeText', activeId),
      getTranslations: getAioRegionsFromSnapshot('getTranslations', activeId),
      segmentText: getAioRegionsFromSnapshot('segmentText', activeId),
      cleanImage: getAioRegionsFromSnapshot('cleanImage', activeId),
    });
    const selectedOcrKey = aioStageSelection.recognizeText;
    const readiness = getAioStageReadiness(
      stageKey,
      stageRegionsFromSnapshot(),
      { ocrModelKey: selectedOcrKey },
    );
    if (!readiness.runnable) {
      if (isPreviousManualStageFinished(stageIndex, progress.statusByStage)) {
        patchAioSnapshotStageForImage(activeId, stageIndex, []);
        completeManualStageForImage(activeId, stageIndex, 'skipped');
        setStatusMessage(t('aioManual.stageSkippedNoRegions', { stage: stageLabel }));
        return;
      }
      setStatusMessage(t(`aioManual.prereqMissing.${stageKey}`));
      return;
    }
    const signal = getAbortSignal();
    const stageRuntime = { localApiUrl, signal };
    const assertNotAborted = (): void => {
      if (!signal?.aborted) {
        return;
      }

      throw (
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError')
      );
    };
    const selectedDetectorKey = aioStageSelection.detectText;
    const selectedTranslationKey = resolveTranslationStageExecutionKey(
      aioStageSelection.getTranslations,
      {
        registryModels: TRANSLATION_MODELS_REGISTRY,
        installEntries: modelEntries,
        sourceLanguage: aioSrcLang,
        targetLanguage: aioTgtLang,
        deviceInfo: useAioPipelineStore.getState().aioDeviceInfo,
      },
    );
    const selectedSegmentKey = aioStageSelection.segmentText;
    const selectedCleanKey = aioStageSelection.cleanImage;

    const readinessSink = { setStatusMessage, openModelManagerForStage };
    const ensureReady = (
      args: Parameters<typeof ensureStageModelReadiness>[0],
    ): StageReadinessReady | null => ensureStageModelReadiness(args, readinessSink);

    setProcessing(true);
    setProgress(0);
    onStageStart(stageKey, activeImageData, 0);
    setStatusMessage(
      t('aioManual.status.runningStage', {
        stageLabel,
        fileName: activeImageData.file.name,
      }),
    );

    type ManualStageBodyResult =
      | { refused: true }
      | { refused: false; notice: RuntimeExecutionNotice | null }
      | { skipped: true };
    const isRerun =
      progress.statusByStage[stageKey] === 'done'
      || progress.statusByStage[stageKey] === 'skipped';
    const clearStaleManualCleanBase = (): void => {
      const existingEdit =
        useManualToolsStore.getState().aioManualImageEditsByImage[activeId];
      if (!existingEdit?.baseImageDataUrl) return;
      useManualToolsStore.getState().setAioManualImageEditsByImage((prev) => {
        const current = prev[activeId];
        if (!current?.baseImageDataUrl) return prev;
        return {
          ...prev,
          [activeId]: {
            ...current,
            baseImageDataUrl: null,
          },
        };
      });
    };

    const runStageBody = async (
      stageImage: MaterializedPage,
    ): Promise<ManualStageBodyResult> => {
      let executionNotice: RuntimeExecutionNotice | null = null;
      if (stageKey === 'detectText') {
        assertNotAborted();
        const currentDetectRegions =
          useRegionEditorStore.getState().aioDetectionsByImage[activeId] ?? [];
        const normalizedSelectedRegions = normalizeManualRegions(
          currentDetectRegions,
          stageImage,
          { minRegionSize },
        );

        const detectorModelChanged = normalizedSelectedRegions.some(
          (r) => r.detectorModelKey && r.detectorModelKey !== selectedDetectorKey,
        );
        if (!isRerun && !detectorModelChanged && normalizedSelectedRegions.length > 0) {
          patchAioSnapshotStageForImage(activeId, stageIndex, normalizedSelectedRegions);
        } else {
          const detectReadiness = ensureReady({
            stage: 'detectText',
            stageLabel: t(AIO_STAGE_LABEL_KEYS.detectText),
            modelKey: selectedDetectorKey,
            catalog: stageCatalogOption(
              aioStageOptions.detectText.find((item) => item.key === selectedDetectorKey) ?? null,
            ),
            modelEntries,
            t,
          });
          if (!detectReadiness) {
            return { refused: true };
          }

          const detectDone = await runDetectTextStage(
            {
              image: stageImage,
              modelKey: selectedDetectorKey,
              sourceLanguage: aioSrcLang,
              useGpu: gpuStages?.detectText,
              minRegionSize,
              maxAreaRatio: DEFAULT_DETECT_MAX_AREA_RATIO,
            },
            stageRuntime,
            { stageLabel, failurePrefix: 'Failed to detect text', parseApiError },
          );
          executionNotice = detectDone.notice;
          if (executionNotice) setRuntimeExecutionNotice(executionNotice);

          patchAioSnapshotStageForImage(activeId, stageIndex, detectDone.value);
        }
      } else if (stageKey === 'recognizeText') {
        assertNotAborted();
        const ocrReadiness = ensureReady({
          stage: 'recognizeText',
          stageLabel: t(AIO_STAGE_LABEL_KEYS.recognizeText),
          modelKey: selectedOcrKey,
          catalog: stageCatalogOption(
            aioStageOptions.recognizeText.find((item) => item.key === selectedOcrKey)
            ?? getAioStageOption('recognizeText', selectedOcrKey)
            ?? null,
          ),
          modelEntries,
          customProfile: selectedCustomOcrProfile,
          languages: { source: aioSrcLang, target: aioTgtLang },
          t,
        });
        if (!ocrReadiness) {
          return { refused: true };
        }

        const detectRegions = getAioRegionsFromSnapshot('detectText', activeId);
        if (detectRegions.length === 0 && !isHibiGlobalOcrModelKey(selectedOcrKey)) {
          patchAioSnapshotStageForImage(activeId, stageIndex, []);
        } else {
          const ocrDone = await runRecognizeTextStage(
            {
              image: stageImage,
              modelKey: selectedOcrKey,
              sourceLanguage: aioSrcLang,
              regions: detectRegions,
              minRegionSize,
              useGpu: gpuStages?.recognizeText,
              useCloudOcr: ocrReadiness.useCloud,
              llmSettings: ocrReadiness.useLlmSettings ? useLlmProvidersStore.getState().llmSettings : null,
              customProfile: ocrReadiness.customProfile,
              bypassCache: isRerun || detectRegions.some((r) => r.ocrModelKey && r.ocrModelKey !== selectedOcrKey),
            },
            stageRuntime,
            { stageLabel, failurePrefix: 'Failed to recognize text', parseApiError },
          );
          executionNotice = ocrDone.notice;
          if (executionNotice) setRuntimeExecutionNotice(executionNotice);
          patchAioSnapshotStageForImage(activeId, stageIndex, ocrDone.value);
        }
      } else if (stageKey === 'getTranslations') {
        assertNotAborted();
        const translationReadiness = ensureReady({
          stage: 'getTranslations',
          stageLabel: t(AIO_STAGE_LABEL_KEYS.getTranslations),
          modelKey: selectedTranslationKey,
          catalog: stageCatalogOption(
            getAioStageOption('getTranslations', selectedTranslationKey),
          ),
          modelEntries,
          customProfile: selectedCustomTranslationProfile,
          languages: { source: aioSrcLang, target: aioTgtLang },
          t,
        });
        if (!translationReadiness) {
          return { refused: true };
        }

        const ocrRegions = resolveUpstreamRegions('getTranslations', stageRegionsFromSnapshot());
        const hasTextForTranslation = ocrRegions.some((region) => (region.recognizedText ?? '').trim().length > 0);
        if (!hasTextForTranslation) {
          patchAioSnapshotStageForImage(activeId, stageIndex, ocrRegions);
        } else {
          const settings = resolveWorkGlossarySettings(
            activeImageData,
            useLlmProvidersStore.getState().llmSettings,
          );
          const translateDone = await runGetTranslationsStage(
            {
              image: stageImage,
              modelKey: selectedTranslationKey,
              sourceLanguage: aioSrcLang,
              targetLanguage: aioTgtLang,
              regions: ocrRegions,
              fallbackOcrModelKey: selectedOcrKey,
              glossary: settings.glossary,
              llmSettings: translationReadiness.useLlmSettings ? settings : null,
              customProfile: translationReadiness.useLlmSettings
                ? translationReadiness.customProfile
                : null,
              bypassCache: isRerun || ocrRegions.some((r) => r.translatorModelKey && r.translatorModelKey !== selectedTranslationKey),
            },
            stageRuntime,
            { stageLabel, failurePrefix: 'Failed to translate text', parseApiError },
          );
          executionNotice = translateDone.notice;
          if (executionNotice) setRuntimeExecutionNotice(executionNotice);
          patchAioSnapshotStageForImage(activeId, stageIndex, translateDone.value);
        }
      } else if (stageKey === 'segmentText') {
        assertNotAborted();
        if (cleanViaAi) {
          completeManualStageForImage(activeId, stageIndex, 'skipped');
          setProgress(100);
          return { skipped: true };
        }
        const segmentReadiness = ensureReady({
          stage: 'segmentText',
          stageLabel: t(AIO_STAGE_LABEL_KEYS.segmentText),
          modelKey: selectedSegmentKey,
          catalog: stageCatalogOption(
            aioStageOptions.segmentText.find((item) => item.key === selectedSegmentKey) ?? null,
          ),
          modelEntries,
          t,
        });
        if (!segmentReadiness) {
          return { refused: true };
        }

        const sourceRegions = resolveUpstreamRegions('segmentText', stageRegionsFromSnapshot());
        if (sourceRegions.length === 0) {
          patchAioSnapshotStageForImage(activeId, stageIndex, []);
        } else {
          const segmentDone = await runSegmentTextStage(
            {
              image: stageImage,
              modelKey: selectedSegmentKey,
              regions: sourceRegions,
              fallbackOcrModelKey: selectedOcrKey,
              fallbackTranslatorModelKey: selectedTranslationKey,
              useGpu: gpuStages?.segmentText,
            },
            stageRuntime,
            { stageLabel, failurePrefix: 'Failed to segment text', parseApiError },
          );
          executionNotice = segmentDone.notice;
          if (executionNotice) setRuntimeExecutionNotice(executionNotice);
          patchAioSnapshotStageForImage(activeId, stageIndex, segmentDone.value);
        }
      } else if (stageKey === 'cleanImage') {
        assertNotAborted();
        const sourceRegions = resolveUpstreamRegions('cleanImage', stageRegionsFromSnapshot());

        if (cleanViaAi) {
          const cleanAiReadiness = resolveAioCleanAiReadiness({
            modelKey: cleanAiModelKey,
            profiles: cleanCustomProfiles,
            modelEntries,
            t,
          });
          if (!cleanAiReadiness.ok) {
            setStatusMessage(cleanAiReadiness.message);
            return { refused: true };
          }

          const cleanAiDone = await runCleanImageAiStage(
            {
              image: stageImage,
              modelKey: cleanAiModelKey,
              regions: sourceRegions,
              additionalInstructions: cleanAiInstructions.trim(),
              customProfile: cleanAiReadiness.customProfile,
              modelConfig: useAioPipelineStore.getState().aioCleanAiModelConfig,
            },
            stageRuntime,
            {
              stageLabel: t(AIO_CLEAN_AI_STAGE_LABEL_KEY),
              failurePrefix: 'Automatic AI Clean failed',
              parseApiError,
            },
          );
          executionNotice = cleanAiDone.notice;
          if (executionNotice) setRuntimeExecutionNotice(executionNotice);

          const aiCleanBlob = cleanAiDone.value;
          if (!aiCleanBlob.type.startsWith('image/')) {
            throw new Error(t('aioManual.invalidCleanResponse'));
          }

          const aiCleanEntry: AioDownloadEntry = {
            fileName: `koma-studio-aio-clean-${activeImageData.file.name.replace(/\s+/g, '-')}.png`,
            blob: aiCleanBlob,
            sourceImageId: activeId,
          };
          clearStaleManualCleanBase();
          patchAioSnapshotStageForImage(activeId, stageIndex, sourceRegions, aiCleanEntry);
        } else {
          const cleanReadiness = ensureReady({
            stage: 'cleanImage',
            stageLabel: t(AIO_STAGE_LABEL_KEYS.cleanImage),
            modelKey: selectedCleanKey,
            catalog: stageCatalogOption(
              aioStageOptions.cleanImage.find((item) => item.key === selectedCleanKey) ?? null,
            ),
            modelEntries,
            t,
          });
          if (!cleanReadiness) {
            return { refused: true };
          }

          const manualEditState = getAioManualImageEditState(activeId);
          const cleanDone = await runCleanImageStage(
            {
              image: stageImage,
              modelKey: selectedCleanKey,
              regions: sourceRegions,
              fallbackOcrModelKey: selectedOcrKey,
              fallbackSegmentModelKey: selectedSegmentKey,
              options: {
                maskDilation: aioMaskDilation,
                hdStrategy: aioHdStrategy,
                hdResizeLimit: aioHdResizeLimit,
                hdCropMargin: aioHdCropMargin,
                hdCropTriggerSize: aioHdCropTriggerSize,
                brushDataUrl: manualEditState.segmentBrushDataUrl,
              },
              useGpu: gpuStages?.cleanImage,
            },
            stageRuntime,
            { stageLabel, failurePrefix: 'Failed to clean the image', parseApiError },
          );
          executionNotice = cleanDone.notice;
          if (executionNotice) setRuntimeExecutionNotice(executionNotice);

          const cleanBlob = cleanDone.value;
          if (!cleanBlob.type.startsWith('image/')) {
            throw new Error(t('aioManual.invalidCleanResponse'));
          }

          const cleanEntry: AioDownloadEntry = {
            fileName: `koma-studio-aio-clean-${activeImageData.file.name.replace(/\s+/g, '-')}.png`,
            blob: cleanBlob,
            sourceImageId: activeId,
          };
          clearStaleManualCleanBase();
          patchAioSnapshotStageForImage(activeId, stageIndex, sourceRegions, cleanEntry);
        }
      } else {
        const sourceRegions = resolveUpstreamRegions('render', stageRegionsFromSnapshot());
        const renderRegions = applyModePresetBindingsToRegions({
          regions: sourceRegions,
          renderDefaultStyle,
          typographyPresetState:
            useRegionEditorStore.getState().typographyPresetState,
          applyDetectedGradientToStyle,
          targetLanguage: aioTgtLang,
        });
        patchAioSnapshotStageForImage(activeId, stageIndex, renderRegions);
      }

      if (!aioAutoProcessedImageById[activeId]) {
        recordProcessedPages(1);
      }

      completeManualStageForImage(activeId, stageIndex, 'done');
      setProgress(100);
      return { refused: false, notice: executionNotice };
    };

    let cleanupReason: BackendCleanupReason = 'completed';

    try {
      const stageImage = await materializePageForProcessing(activeImageData);
      const stageBodyResult = await runStageBody(stageImage);
      if ('skipped' in stageBodyResult) {
        setStatusMessage(t('dashboard.aio.clean.aiClean.segmentSkippedNotice'));
        return;
      }
      if (stageBodyResult.refused) {
        return;
      }
      const executionNotice = stageBodyResult.notice;
      const doneMessage = t('aioManual.stageDone', { stageLabel, fileName: activeImageData.file.name });
      setStatusMessage(executionNotice ? `${doneMessage} ${executionNotice.detail}` : doneMessage);
      if (executionNotice) {
        if (noticeTimeoutRef.current) clearTimeout(noticeTimeoutRef.current);
        noticeTimeoutRef.current = setTimeout(() => {
          setRuntimeExecutionNotice(null);
          noticeTimeoutRef.current = null;
        }, 4500);
      }
    } catch (error) {
      if (
        (error instanceof DOMException && error.name === 'AbortError')
        || (error instanceof Error && error.name === 'AbortError')
      ) {
        cleanupReason = 'abort';
        setStatusMessage(t('aioManual.executionAborted'));
      } else if (
        (error instanceof DOMException && error.name === 'TimeoutError')
        || (error instanceof Error && error.name === 'TimeoutError')
      ) {
        cleanupReason = 'timeout';
        setStatusMessage(t('aioManual.status.stageTimedOut', { stageLabel }));
      } else {
        cleanupReason = 'error';
        recordStageModelRefusal(error);
        setStatusMessage(error instanceof Error ? `${error.message}${stageTransportNoticeDetail(error)}` : t('aioManual.stageFailed', { stageLabel }));
      }
    } finally {
      releasePage(activeImageData);
      setProcessing(false);
      setProgress(0);
      void syncDiscordForTab();
      void releaseBackendExecutionResources({
        localApiUrl,
        reason: cleanupReason,
        onBackendRestarted: () => {
          setStatusMessage(t('dashboard.status.backendRestartedGpuReleased'));
        },
      });
    }
  }, [
    activeId,
    aioAutoProcessedImageById,
    aioHdCropMargin,
    aioHdCropTriggerSize,
    aioHdResizeLimit,
    aioHdStrategy,
    aioMaskDilation,
    aioSrcLang,
    aioStageOptions,
    aioStageSelection,
    aioTgtLang,
    applyDetectedGradientToStyle,
    completeManualStageForImage,
    getAbortSignal,
    getAioRegionsFromSnapshot,
    getAioStageOption,
    gpuStages,
    images,
    localApiUrl,
    minRegionSize,
    modelEntries,
    parseApiError,
    patchAioSnapshotStageForImage,
    processing,
    renderDefaultStyle,
    selectedCustomOcrProfile,
    selectedCustomTranslationProfile,
    cleanViaAi,
    cleanAiModelKey,
    cleanAiInstructions,
    cleanCustomProfiles,
    setRuntimeExecutionNotice,
    onStageStart,
    setProcessing,
    setProgress,
    setStatusMessage,
    syncDiscordForTab,
    recordProcessedPages,
    t,
    openModelManagerForStage,
  ]);
}
