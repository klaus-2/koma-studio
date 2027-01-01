import { useCallback } from 'react';

import { useI18n } from '../../../i18n';
import { AIO_STAGE_LABEL_KEYS } from '../../../constants/dashboard.constants';
import type { AioStageOption } from '../../../models/aioStageCatalog';
import { TRANSLATION_MODELS_REGISTRY } from '../../../models/translation-models-registry';
import {
  type CustomLlmProfile,
  type LlmRequestSettings,
  withSfxTranslationSettings,
} from '../../../utils/customLlm';
import {
  parseTranslatorStructuredTextInput,
} from '../../../utils/dashboard.utils';
import {
  GLOSSARY_MAX_TERMS,
  mergeWorkGlossary,
} from '../../../utils/glossary';
import { resolveTranslationStageExecutionKey } from '../../../utils/translationAutoResolution';
import {
  requireStageModelReadiness,
  runGetTranslationsStage,
  runTranslateTextStage,
  stageCatalogOption,
  stageTransportNoticeDetail,
  type StageRuntime,
} from '../../../aio-stages';
import { buildSfxTranslationInstructions } from '../../../utils/sfx';
import {
  materializePageForProcessing,
  releasePage,
} from '../../../utils/page-source';
import {
  releaseBackendExecutionResources,
  type BackendCleanupReason,
} from '../../../utils/backendExecutionGuard';
import type {
  AioTextRegion,
  LoadedImage,
  TranslatorTextRequestRegion,
} from '../../../types/dashboard.types';
import { parseApiError } from '../helpers';
import { DIRECT_IMAGES_CHAPTER_ID } from '../lib/aio-chapters';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';
import { useLlmProvidersStore } from '../stores/llm-providers-store';
import { useStatusStore } from '../stores/status-store';
import { useTranslatorStore } from '../stores/translator-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { resolveGlossaryWork, useWorksStore } from '../stores/works-store';

export const resolveWorkGlossaryForChapter = (
  chapterLabel: string,
  llmSettings: LlmRequestSettings,
): LlmRequestSettings => {
  const label = chapterLabel.trim() || DIRECT_IMAGES_CHAPTER_ID;
  const { works, glossarySelection } = useWorksStore.getState();
  const work = resolveGlossaryWork(works, glossarySelection, label);
  if (!work) {
    return llmSettings;
  }
  return {
    ...llmSettings,
    glossary: mergeWorkGlossary(
      llmSettings.glossary,
      work.terms,
      GLOSSARY_MAX_TERMS,
    ),
  };
};

export const resolveWorkGlossarySettings = (
  image: LoadedImage,
  llmSettings: LlmRequestSettings,
): LlmRequestSettings =>
  resolveWorkGlossaryForChapter(image.chapterLabel ?? '', llmSettings);

interface ModelManagerEntryLike {
  status: string;
  model: {
    id: string;
    name: string;
  };
}

interface UseTranslatorExecutionResolversArgs {
  modelEntries: Record<string, ModelManagerEntryLike | undefined>;
  translationStageOptionsForSelect: AioStageOption[];
  translatorOcrStageOptionsForSelect: AioStageOption[];
  selectedCustomTranslationProfile: CustomLlmProfile | null;
  selectedCustomOcrProfile: CustomLlmProfile | null;
  openModelManagerForStage: (stage: string, options?: Record<string, unknown>) => void;
}

export function useTranslatorExecutionResolvers({
  modelEntries,
  translationStageOptionsForSelect,
  translatorOcrStageOptionsForSelect,
  selectedCustomTranslationProfile,
  selectedCustomOcrProfile,
  openModelManagerForStage,
}: UseTranslatorExecutionResolversArgs) {
  const { t } = useI18n();
  const translationSelectionKey = useAioPipelineStore(
    (s) => s.aioStageSelection.getTranslations,
  );
  const ocrSelectionKey = useAioPipelineStore(
    (s) => s.aioStageSelection.recognizeText,
  );
  const srcLang = useTranslatorStore((s) => s.srcLang);
  const tgtLang = useTranslatorStore((s) => s.tgtLang);
  const aioDeviceInfo = useAioPipelineStore((s) => s.aioDeviceInfo);

  const readinessSink = { openModelManagerForStage };

  const resolveTranslatorTranslationExecution = useCallback(async () => {
    const selectedTranslationKey = resolveTranslationStageExecutionKey(
      translationSelectionKey,
      {
        registryModels: TRANSLATION_MODELS_REGISTRY,
        installEntries: modelEntries,
        sourceLanguage: srcLang,
        targetLanguage: tgtLang,
        deviceInfo: aioDeviceInfo,
      },
    );
    const selectedTranslationOption = translationStageOptionsForSelect.find(
      (option) => option.key === selectedTranslationKey,
    ) ?? null;

    const readiness = requireStageModelReadiness(
      {
        stage: 'getTranslations',
        stageLabel: 'Obter Traduções',
        modelKey: selectedTranslationKey,
        catalog: stageCatalogOption(selectedTranslationOption),
        modelEntries,
        customProfile: selectedCustomTranslationProfile,
        languages: { source: srcLang, target: tgtLang },
        t,
      },
      readinessSink,
    );

    return {
      selectedTranslationKey,
      selectedTranslationOption,
      useCloudTranslation: readiness.useCloud,
      useLlmSettingsForTranslation: readiness.useLlmSettings,
    };
  }, [
    aioDeviceInfo,
    modelEntries,
    openModelManagerForStage,
    selectedCustomTranslationProfile,
    srcLang,
    t,
    tgtLang,
    translationSelectionKey,
    translationStageOptionsForSelect,
  ]);

  const resolveTranslatorOcrExecution = useCallback(async () => {
    const selectedOcrKey = ocrSelectionKey;
    const selectedOcrOption = translatorOcrStageOptionsForSelect.find(
      (option) => option.key === selectedOcrKey,
    ) ?? null;

    const readiness = requireStageModelReadiness(
      {
        stage: 'recognizeText',
        stageLabel: t(AIO_STAGE_LABEL_KEYS.recognizeText),
        modelKey: selectedOcrKey,
        catalog: stageCatalogOption(selectedOcrOption),
        modelEntries,
        customProfile: selectedCustomOcrProfile,
        languages: { source: srcLang, target: tgtLang },
        t,
      },
      readinessSink,
    );

    return {
      selectedOcrKey,
      selectedOcrOption,
      useCloudOcr: readiness.useCloud,
      useLlmSettingsForOcr: readiness.useLlmSettings,
    };
  }, [
    modelEntries,
    ocrSelectionKey,
    openModelManagerForStage,
    selectedCustomOcrProfile,
    srcLang,
    t,
    tgtLang,
    translatorOcrStageOptionsForSelect,
  ]);

  return {
    resolveTranslatorTranslationExecution,
    resolveTranslatorOcrExecution,
  };
}

export interface TranslationExecutionResult {
  selectedTranslationKey: string;
  useCloudTranslation: boolean;
  useLlmSettingsForTranslation: boolean;
}

interface UseTranslatorTextActionsArgs {
  localApiUrl: string;
  selectedCustomTranslationProfile: CustomLlmProfile | null;
  ensureVerifiedEmailOrNotify: () => boolean;
  resolveTranslatorTranslationExecution: () => Promise<TranslationExecutionResult>;
  emitProcessStartWebhook: (processName: string, pages: number, context?: Record<string, unknown>) => void;
  emitProcessCompleteWebhook: (processName: string, pages: number, context?: Record<string, unknown>) => void;
  emitProcessErrorWebhook: (processName: string, pages: number, error: unknown, context?: Record<string, unknown>) => void;
  setDiscordTranslating: (targetLabel: string, sourceLanguage: string, targetLanguage: string) => Promise<void>;
  syncDiscordForTab: () => Promise<void> | void;
  recordProcessedPages: (pages: number) => void;
  setLastActionScope: (value: 'translator') => void;
}

export function useTranslatorTextActions({
  localApiUrl,
  selectedCustomTranslationProfile,
  ensureVerifiedEmailOrNotify,
  resolveTranslatorTranslationExecution,
  emitProcessStartWebhook,
  emitProcessCompleteWebhook,
  emitProcessErrorWebhook,
  setDiscordTranslating,
  syncDiscordForTab,
  recordProcessedPages,
  setLastActionScope,
}: UseTranslatorTextActionsArgs) {
  const { t } = useI18n();
  const srcLang = useTranslatorStore((s) => s.srcLang);
  const tgtLang = useTranslatorStore((s) => s.tgtLang);
  const setTranslatorTextRunning = useTranslatorStore(
    (s) => s.setTranslatorTextRunning,
  );
  const setTranslatorTranslatedText = useTranslatorStore(
    (s) => s.setTranslatorTranslatedText,
  );
  const setTranslatorLastTextModelUsed = useTranslatorStore(
    (s) => s.setTranslatorLastTextModelUsed,
  );
  const setTranslatorTextDirty = useTranslatorStore(
    (s) => s.setTranslatorTextDirty,
  );
  const setProcessing = useUiShellStore((s) => s.setProcessing);
  const setProgress = useUiShellStore((s) => s.setProgress);
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);

  return useCallback(async () => {
    if (!ensureVerifiedEmailOrNotify()) return;
    const translatorDraftText = useTranslatorStore.getState().translatorDraftText;
    const sourceText = translatorDraftText.trim();
    if (!sourceText) {
      setStatusMessage('Paste or import some text before translating.');
      return;
    }
    const globalSettings = useLlmProvidersStore.getState().llmSettings;
    const llmSettings = useWorksStore.getState().glossarySelection === 'auto'
      ? globalSettings : resolveWorkGlossaryForChapter('', globalSettings);

    setProcessing(true);
    setTranslatorTextRunning(true);
    setProgress(10);
    emitProcessStartWebhook('Tradutor Texto', 1, {
      idioma_origem: srcLang,
      idioma_destino: tgtLang,
    });

    let cleanupReason: BackendCleanupReason = 'completed';

    try {
      const {
        selectedTranslationKey,
        useLlmSettingsForTranslation,
      } = await resolveTranslatorTranslationExecution();

      await setDiscordTranslating('texto-livre', srcLang, tgtLang);
      setStatusMessage('Tradutor texto: traduzindo documento...');

      const structuredInput = parseTranslatorStructuredTextInput(translatorDraftText);
      const requestRegions: TranslatorTextRequestRegion[] = structuredInput?.regions ?? [
        {
          id: 'doc-1',
          text: translatorDraftText,
          source: 'manual',
          detector_model_key: 'translator_text',
          ocr_model_key: 'translator_text',
        },
      ];

      const translationDone = await runTranslateTextStage(
        {
          modelKey: selectedTranslationKey,
          sourceLanguage: srcLang,
          targetLanguage: tgtLang,
          requestRegions,
          glossary: llmSettings.glossary,
          llmSettings: useLlmSettingsForTranslation ? llmSettings : null,
          customProfile: useLlmSettingsForTranslation
            ? selectedCustomTranslationProfile
            : null,
        },
        { localApiUrl } satisfies StageRuntime,
        {
          stageLabel: 'Tradutor Texto',
          failurePrefix: 'Failed to translate free text',
          parseApiError,
        },
      );

      const translationPayload = translationDone.value;
      const translatedById = new Map(
        translationPayload.regions.map((region) => [region.id, region.translated_text]),
      );
      const translatedRegion = translationPayload.regions.find((region) => region.id === 'doc-1')
        ?? translationPayload.regions[0]
        ?? null;
      const translatedText = structuredInput
        ? structuredInput.reconstruct(translatedById)
        : (translatedRegion?.translated_text ?? '');

      setTranslatorTranslatedText(translatedText);
      setTranslatorLastTextModelUsed(translationPayload.model_used || selectedTranslationKey);
      setTranslatorTextDirty(false);
      setLastActionScope('translator');
      setProgress(100);

      recordProcessedPages(1);

      emitProcessCompleteWebhook('Tradutor Texto', 1, {
        idioma_origem: srcLang,
        idioma_destino: tgtLang,
        modelo: translationPayload.model_used || selectedTranslationKey,
        caracteres_entrada: translatorDraftText.length,
        caracteres_saida: translatedText.length,
      });
      setStatusMessage(t('translatorText.done'));
    } catch (error) {
      if (
        (error instanceof DOMException && error.name === 'AbortError')
        || (error instanceof Error && error.name === 'AbortError')
      ) {
        cleanupReason = 'abort';
      } else if (
        (error instanceof DOMException && error.name === 'TimeoutError')
        || (error instanceof Error && error.name === 'TimeoutError')
      ) {
        cleanupReason = 'timeout';
      } else {
        cleanupReason = 'error';
      }
      emitProcessErrorWebhook('Tradutor Texto', 1, error, {
        idioma_origem: srcLang,
        idioma_destino: tgtLang,
      });
      const noticeDetail = stageTransportNoticeDetail(error);
      setStatusMessage(error instanceof Error ? `${error.message}${noticeDetail}` : 'Failed to translate free text.');
    } finally {
      setTranslatorTextRunning(false);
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
    emitProcessCompleteWebhook,
    emitProcessErrorWebhook,
    emitProcessStartWebhook,
    ensureVerifiedEmailOrNotify,
    localApiUrl,
    parseApiError,
    resolveTranslatorTranslationExecution,
    selectedCustomTranslationProfile,
    setDiscordTranslating,
    setLastActionScope,
    setProcessing,
    setProgress,
    setStatusMessage,
    setTranslatorLastTextModelUsed,
    setTranslatorTextDirty,
    setTranslatorTextRunning,
    setTranslatorTranslatedText,
    srcLang,
    syncDiscordForTab,
    recordProcessedPages,
    t,
    tgtLang,
  ]);
}

interface CustomProfileLike {
  apiBase: string;
  apiKey: string;
  model?: string;
}

interface UseTranslatorRetranslateArgs {
  images: LoadedImage[];
  localApiUrl: string;
  selectedCustomTranslationProfile: CustomProfileLike | null;
  ensureVerifiedEmailOrNotify: () => boolean;
  resolveTranslatorTranslationExecution: () => Promise<TranslationExecutionResult>;
  setDiscordTranslating: (targetLabel: string, sourceLanguage: string, targetLanguage: string) => Promise<void>;
  syncDiscordForTab: () => Promise<void> | void;
  recordProcessedPages: (pages: number) => void;
  updateTranslatorRegionsForImage: (imageId: string, nextRegions: AioTextRegion[], nextSelectedRegionId?: string | null) => void;
  setLastActionScope: (value: 'translator') => void;
}

export function useTranslatorRetranslate({
  images,
  localApiUrl,
  selectedCustomTranslationProfile,
  ensureVerifiedEmailOrNotify,
  resolveTranslatorTranslationExecution,
  setDiscordTranslating,
  syncDiscordForTab,
  recordProcessedPages,
  updateTranslatorRegionsForImage,
  setLastActionScope,
}: UseTranslatorRetranslateArgs) {
  const { t } = useI18n();
  const translatorDetectionsByImage = useTranslatorStore(
    (s) => s.translatorDetectionsByImage,
  );
  const translatorVisualProcessingMode = useTranslatorStore(
    (s) => s.translatorVisualProcessingMode,
  );
  const translatorSfxAdditionalInstructions = useTranslatorStore(
    (s) => s.translatorSfxAdditionalInstructions,
  );
  const detectSelectionKey = useAioPipelineStore(
    (s) => s.aioStageSelection.detectText,
  );
  const ocrSelectionKey = useAioPipelineStore(
    (s) => s.aioStageSelection.recognizeText,
  );
  const srcLang = useTranslatorStore((s) => s.srcLang);
  const tgtLang = useTranslatorStore((s) => s.tgtLang);
  const setTranslatorRunMetaByImage = useTranslatorStore(
    (s) => s.setTranslatorRunMetaByImage,
  );
  const setTranslatorVisualRunning = useTranslatorStore(
    (s) => s.setTranslatorVisualRunning,
  );
  const setProcessing = useUiShellStore((s) => s.setProcessing);
  const setProgress = useUiShellStore((s) => s.setProgress);
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);

  return useCallback(async (
    imageId: string,
    regionIds?: string[],
  ) => {
    if (!ensureVerifiedEmailOrNotify()) return;
    const imgData = images.find((image) => image.id === imageId);
    if (!imgData) {
      setStatusMessage(t('translatorRetranslate.targetNotFound'));
      return;
    }
    const regions = translatorDetectionsByImage[imageId] ?? [];
    const targetRegions = (regionIds && regionIds.length > 0
      ? regions.filter((region) => regionIds.includes(region.id))
      : regions
    ).filter((region) => (region.recognizedText ?? '').trim().length > 0);
    if (targetRegions.length === 0) {
      setStatusMessage(t('translatorRetranslate.noTextAvailable'));
      return;
    }
    const llmSettings = resolveWorkGlossarySettings(
      imgData,
      useLlmProvidersStore.getState().llmSettings,
    );

    setProcessing(true);
    setTranslatorVisualRunning(true);
    setProgress(15);
    let cleanupReason: BackendCleanupReason = 'completed';

    try {
      const {
        selectedTranslationKey,
        useLlmSettingsForTranslation,
      } = await resolveTranslatorTranslationExecution();
      await setDiscordTranslating(imgData.file.name, srcLang, tgtLang);
      setStatusMessage(
        t(regionIds?.length ? 'translatorRetranslate.retranslatingRegion' : 'translatorRetranslate.retranslatingActive'),
      );

      const isSfxRetranslate = translatorVisualProcessingMode === 'ai_sfx';
      const sfxExtraContext = isSfxRetranslate
        ? buildSfxTranslationInstructions(
            llmSettings.extra_context ?? '',
            translatorSfxAdditionalInstructions,
        )
      : undefined;

    const stageImage = await materializePageForProcessing(imgData);
    const translateDone = await runGetTranslationsStage(
      {
        image: stageImage,
        modelKey: selectedTranslationKey,
        sourceLanguage: srcLang,
        targetLanguage: tgtLang,
        regions: targetRegions,
        fallbackOcrModelKey: ocrSelectionKey,
        sfx: sfxExtraContext != null ? { extraContext: sfxExtraContext } : undefined,
        glossary: llmSettings.glossary,
        llmSettings: useLlmSettingsForTranslation
          ? (isSfxRetranslate && sfxExtraContext != null
              ? withSfxTranslationSettings(llmSettings, sfxExtraContext)
              : llmSettings)
          : null,
        customProfile: useLlmSettingsForTranslation
          ? selectedCustomTranslationProfile
          : null,
      },
      { localApiUrl } satisfies StageRuntime,
      {
        stageLabel: 'Tradutor Visual',
        failurePrefix: `Failed to retranslate "${imgData.file.name}"`,
        parseApiError,
      },
      );

      const nextRegions = regions.map((region) => {
        const updated = translateDone.value.find((item) => item.id === region.id);
        return updated ?? region;
      });
      updateTranslatorRegionsForImage(
        imageId,
        nextRegions,
        useTranslatorStore.getState().translatorSelectedRegionByImage[imageId] ?? null,
      );
      setTranslatorRunMetaByImage((prev) => ({
        ...prev,
        [imageId]: {
          detected: prev[imageId]?.detected ?? nextRegions.length > 0,
          ocr: prev[imageId]?.ocr ?? nextRegions.some((region) => Boolean(region.recognizedText?.trim())),
          translated: nextRegions.some((region) => Boolean(region.translatedText?.trim())),
          detectModelKey: prev[imageId]?.detectModelKey ?? detectSelectionKey,
          ocrModelKey: prev[imageId]?.ocrModelKey ?? ocrSelectionKey,
          translatorModelKey: selectedTranslationKey,
          sourceLanguage: srcLang,
          targetLanguage: tgtLang,
          visualMode: prev[imageId]?.visualMode ?? translatorVisualProcessingMode,
        },
      }));
      setLastActionScope('translator');
      setProgress(100);

      recordProcessedPages(1);

      setStatusMessage(regionIds?.length
        ? t('translatorRetranslate.regionRetranslated')
        : 'Active image retranslated successfully.');
    } catch (error) {
      if (
        (error instanceof DOMException && error.name === 'AbortError')
        || (error instanceof Error && error.name === 'AbortError')
      ) {
        cleanupReason = 'abort';
      } else if (
        (error instanceof DOMException && error.name === 'TimeoutError')
        || (error instanceof Error && error.name === 'TimeoutError')
      ) {
        cleanupReason = 'timeout';
      } else {
        cleanupReason = 'error';
      }
      const noticeDetail = stageTransportNoticeDetail(error);
      setStatusMessage(error instanceof Error ? `${error.message}${noticeDetail}` : 'Failed to retranslate in the visual Translator.');
    } finally {
      releasePage(imgData);
      setTranslatorVisualRunning(false);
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
    detectSelectionKey,
    ensureVerifiedEmailOrNotify,
    images,
    localApiUrl,
    ocrSelectionKey,
    parseApiError,
    resolveTranslatorTranslationExecution,
    selectedCustomTranslationProfile,
    setDiscordTranslating,
    setLastActionScope,
    setProcessing,
    setProgress,
    setStatusMessage,
    setTranslatorRunMetaByImage,
    setTranslatorVisualRunning,
    srcLang,
    syncDiscordForTab,
    recordProcessedPages,
    t,
    tgtLang,
    translatorSfxAdditionalInstructions,
    translatorDetectionsByImage,
    translatorVisualProcessingMode,
    updateTranslatorRegionsForImage,
  ]);
}
