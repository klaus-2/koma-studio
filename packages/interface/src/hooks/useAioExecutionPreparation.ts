import { useCallback } from 'react';

import { useI18n } from '../i18n';
import {
  ensureStageModelReadiness,
  resolveAioCleanAiReadiness,
  skipStageCatalog,
  stageCatalogOption,
  type StageReadinessReady,
} from '../aio-stages';
import {
  LOCAL_AIO_BATCH_CHUNK_SIZE,
  resolveBatchCapacity,
} from '@/pages/dashboard/lib/local-aio-batch';
import { throwIfAioAborted } from '@/pages/dashboard/lib/run-aio-batch';
import type { AioStageKey } from '../types/aioModelPresets';
import type { AioStageOption } from '../models/aioStageCatalog';
import type {
  CustomLlmProfile,
  CustomLlmRequestProfile,
} from '../utils/customLlm';

interface ModelEntryLike {
  status: string;
  model: {
    id: string;
    name: string;
  };
}

interface UseAioExecutionPreparationArgs {
  imagesCount: number;
  localApiUrl: string;
  aioSteps: Record<string, boolean>;
  aioSrcLang: string;
  aioTgtLang: string;
  detectSelectionKey: string;
  ocrSelectionKey: string;
  translationSelectionKey: string;
  segmentSelectionKey: string;
  cleanSelectionKey: string;
  cleanViaAi: boolean;
  cleanAiModelKey: string;
  cleanCustomProfiles: CustomLlmProfile[];
  effectiveBatchConcurrency: number;
  modelEntries: Record<string, ModelEntryLike | undefined>;
  selectedCustomOcrProfile: CustomLlmProfile | null;
  selectedCustomTranslationProfile: CustomLlmProfile | null;
  getAioStageOption: (stageKey: 'recognizeText' | 'getTranslations', key: string) => AioStageOption | null;
  openModelManagerForStage: (stage: AioStageKey, options?: Record<string, unknown>) => void;
  refreshSession: () => Promise<string | null>;
  getAuthToken: () => string | null;
  getAbortSignal?: () => AbortSignal | null;
  invalidateAioPipelineHistory: () => void;
  setAioManualImageEditsByImage: (value: Record<string, never>) => void;
  setAioManualHealingBusyByImage: (value: Record<string, never>) => void;
  setProcessing: (value: boolean) => void;
  setProgress: (value: number) => void;
  setStatusMessage: (value: string) => void;
  emitProcessStartWebhook: (processName: string, pages: number, context?: Record<string, unknown>) => void;
}

export function useAioExecutionPreparation({
  imagesCount,
  localApiUrl,
  aioSteps,
  aioSrcLang,
  aioTgtLang,
  detectSelectionKey,
  ocrSelectionKey,
  translationSelectionKey,
  segmentSelectionKey,
  cleanSelectionKey,
  cleanViaAi,
  cleanAiModelKey,
  cleanCustomProfiles,
  effectiveBatchConcurrency,
  modelEntries,
  selectedCustomOcrProfile,
  selectedCustomTranslationProfile,
  getAioStageOption,
  openModelManagerForStage,
  refreshSession,
  getAuthToken,
  getAbortSignal,
  invalidateAioPipelineHistory,
  setAioManualImageEditsByImage,
  setAioManualHealingBusyByImage,
  setProcessing,
  setProgress,
  setStatusMessage,
  emitProcessStartWebhook,
}: UseAioExecutionPreparationArgs) {
  const { t } = useI18n();

  return useCallback(async (beforeStart?: () => Promise<boolean>) => {
    if (imagesCount === 0) return null;
    if (!aioSteps.detectText) {
      setStatusMessage('Enable the "Detect Text" stage to run the AIO pipeline.');
      return null;
    }

    const selectedDetectorKey = detectSelectionKey;
    const selectedOcrKey = ocrSelectionKey;
    const selectedTranslationKey = translationSelectionKey;
    const selectedSegmentKey = segmentSelectionKey;
    const selectedCleanKey = cleanSelectionKey;

    const selectedOcrOption = getAioStageOption('recognizeText', selectedOcrKey);
    const selectedTranslationOption = getAioStageOption('getTranslations', selectedTranslationKey);

    const readinessSink = { setStatusMessage, openModelManagerForStage };
    const ensureReady = (
      args: Parameters<typeof ensureStageModelReadiness>[0],
    ): StageReadinessReady | null => ensureStageModelReadiness(args, readinessSink);

    const detectReadiness = ensureReady({
      stage: 'detectText',
      stageLabel: 'Detectar Texto',
      modelKey: selectedDetectorKey,
      catalog: skipStageCatalog(),
      modelEntries,
      t,
    });
    if (!detectReadiness) {
      return null;
    }

    let useCloudOcr = false;
    let useLlmSettingsForOcr = false;
    if (aioSteps.recognizeText) {
      const ocrReadiness = ensureReady({
        stage: 'recognizeText',
        stageLabel: 'Reconhecer Texto',
        modelKey: selectedOcrKey,
        catalog: stageCatalogOption(selectedOcrOption),
        modelEntries,
        customProfile: selectedCustomOcrProfile,
        languages: { source: aioSrcLang, target: aioTgtLang },
        t,
      });
      if (!ocrReadiness) {
        return null;
      }
      useCloudOcr = ocrReadiness.useCloud;
      useLlmSettingsForOcr = ocrReadiness.useLlmSettings;
    }

    if (aioSteps.segmentText && !cleanViaAi) {
      const segmentReadiness = ensureReady({
        stage: 'segmentText',
        stageLabel: 'Segmentar Texto',
        modelKey: selectedSegmentKey,
        catalog: skipStageCatalog(),
        modelEntries,
        t,
      });
      if (!segmentReadiness) {
        return null;
      }
    }
    let cleanAiCustomProfile: CustomLlmRequestProfile | null = null;
    if (aioSteps.cleanImage) {
      if (cleanViaAi) {
        const cleanAiReadiness = resolveAioCleanAiReadiness({
          modelKey: cleanAiModelKey,
          profiles: cleanCustomProfiles,
          modelEntries,
          t,
        });
        if (!cleanAiReadiness.ok) {
          setStatusMessage(cleanAiReadiness.message);
          return null;
        }
        cleanAiCustomProfile = cleanAiReadiness.customProfile;
      } else {
        const cleanReadiness = ensureReady({
          stage: 'cleanImage',
          stageLabel: 'Clean Image',
          modelKey: selectedCleanKey,
          catalog: skipStageCatalog(),
          modelEntries,
          t,
        });
        if (!cleanReadiness) {
          return null;
        }
      }
    }

    let useCloudTranslation = false;
    let useLlmSettingsForTranslation = false;
    if (aioSteps.getTranslations) {
      const translationReadiness = ensureReady({
        stage: 'getTranslations',
        stageLabel: 'Obter Traduções',
        modelKey: selectedTranslationKey,
        catalog: stageCatalogOption(selectedTranslationOption),
        modelEntries,
        customProfile: selectedCustomTranslationProfile,
        languages: { source: aioSrcLang, target: aioTgtLang },
        t,
      });
      if (!translationReadiness) {
        return null;
      }
      useCloudTranslation = translationReadiness.useCloud;
      useLlmSettingsForTranslation = translationReadiness.useLlmSettings;
    }

    const useLocalBatchPipeline = !(useCloudOcr || useCloudTranslation || cleanViaAi);

    const checkAborted = (): void => {
      const signal = getAbortSignal?.();
      if (signal) {
        throwIfAioAborted(signal);
      }
    };

    checkAborted();

    if (useCloudOcr || useCloudTranslation) {
      const sessionToken = (await refreshSession()) ?? getAuthToken();
      checkAborted();
      if (!sessionToken) {
        setStatusMessage(t('aioExec.sessionUnavailable'));
        return null;
      }
    }

    const capacityOutcome = useLocalBatchPipeline
      ? await resolveBatchCapacity({
          localApiUrl,
          concurrency: effectiveBatchConcurrency,
          signal: getAbortSignal?.() ?? undefined,
        })
      : null;
    checkAborted();
    const runConcurrency = capacityOutcome
      ? capacityOutcome.capacity.effectiveConcurrency
      : effectiveBatchConcurrency;
    const requestedConcurrency = capacityOutcome
      ? capacityOutcome.capacity.requestedConcurrency
      : effectiveBatchConcurrency;
    const threadNote =
      runConcurrency < requestedConcurrency
        ? t(
            runConcurrency === 1
              ? 'aio.status.threadsEffective_one'
              : 'aio.status.threadsEffective_other',
            { count: runConcurrency },
          )
        : runConcurrency > 1
          ? t('aio.status.threads_other', { count: runConcurrency })
          : '';
    const chunkNote =
      useLocalBatchPipeline && imagesCount > LOCAL_AIO_BATCH_CHUNK_SIZE
        ? t('aio.status.chunkContextNote', { chunkSize: LOCAL_AIO_BATCH_CHUNK_SIZE })
        : '';

    if (beforeStart && !(await beforeStart())) return null;
    checkAborted();
    invalidateAioPipelineHistory();
    setAioManualImageEditsByImage({});
    setAioManualHealingBusyByImage({});
    setProcessing(true);
    setProgress(0);
    const runningStages = [t('aio.status.stage.detect')];
    if (aioSteps.recognizeText) runningStages.push(t('aio.status.stage.ocr'));
    if (aioSteps.getTranslations) runningStages.push(t('aio.status.stage.translate'));
    if (aioSteps.segmentText && !cleanViaAi) runningStages.push(t('aio.status.stage.segment'));
    if (aioSteps.cleanImage) {
      runningStages.push(
        t(cleanViaAi ? 'aio.status.stage.cleanAi' : 'aio.status.stage.clean'),
      );
    }
    if (aioSteps.render) runningStages.push(t('aio.status.stage.render'));
    const stages = runningStages.join(', ');
    setStatusMessage(
      threadNote
        ? t('aio.status.runningStagesWithThreads', { stages, threadNote, chunkNote })
        : t('aio.status.runningStages', { stages, chunkNote }),
    );
    emitProcessStartWebhook('AIO', imagesCount, {
      etapas: runningStages.join(', '),
      threads: effectiveBatchConcurrency,
      estrategia: useLocalBatchPipeline ? 'local-batch' : 'cloud-fallback',
    });

    const prepared = {
      selectedDetectorKey,
      selectedOcrKey,
      selectedTranslationKey,
      selectedSegmentKey,
      selectedCleanKey,
      selectedOcrOption,
      selectedTranslationOption,
      useCloudOcr,
      useCloudTranslation,
      useLlmSettingsForOcr,
      useLlmSettingsForTranslation,
      cleanViaAi,
      cleanAiCustomProfile,
      runningStages,
    };

    return capacityOutcome
      ? {
          ...prepared,
          useLocalBatchPipeline: true as const,
          batchCapacity: capacityOutcome.capacity,
          capacityFallback: capacityOutcome.fallback,
        }
      : {
          ...prepared,
          useLocalBatchPipeline: false as const,
          batchCapacity: null,
          capacityFallback: false,
        };
  }, [
    aioSrcLang,
    aioTgtLang,
    aioSteps,
    cleanAiModelKey,
    cleanCustomProfiles,
    cleanSelectionKey,
    cleanViaAi,
    detectSelectionKey,
    effectiveBatchConcurrency,
    emitProcessStartWebhook,
    getAioStageOption,
    getAbortSignal,
    getAuthToken,
    imagesCount,
    invalidateAioPipelineHistory,
    localApiUrl,
    modelEntries,
    ocrSelectionKey,
    openModelManagerForStage,
    refreshSession,
    segmentSelectionKey,
    selectedCustomOcrProfile,
    selectedCustomTranslationProfile,
    setAioManualHealingBusyByImage,
    setAioManualImageEditsByImage,
    setProcessing,
    setProgress,
    setStatusMessage,
    t,
    translationSelectionKey,
  ]);
}
