import { QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';
import {
  registerManagedBlobUrl,
  releaseManagedBlobUrls,
  releaseManualEditBlobUrls,
} from '../../../utils/managedBlobUrl';
import { useLlmProvidersStore } from '../stores/llm-providers-store';
import { getAioStageLabels } from '../../../constants/dashboard.constants';
import {
  isHibiGlobalOcrModelKey,
  ocrStageOptionSupportsLanguage,
} from '../../../models/aioStageCatalog';
import {
  ensureStageModelReadiness,
  resolveUpstreamRegions,
  runCleanImageStage,
  runDetectTextStage,
  runRecognizeTextStage,
  runSegmentTextStage,
  skipStageCatalog,
  stageCatalogOption,
  stageTransportNoticeDetail,
  type StageReadinessReady,
  type StageRegions,
} from '../../../aio-stages';
import {
  buildAioSelectionMapFromDetections,
  cloneAioRegions,
  cloneRenderStyle,
} from '../../../utils/dashboard.utils';
import { runConcurrentBatch } from '../../../utils/concurrentBatch';
import {
  releaseBackendExecutionResources,
  type BackendCleanupReason,
} from '../../../utils/backendExecutionGuard';
import {
  materializePageForProcessing,
  releasePage,
} from '../../../utils/page-source';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';
import { useCleanerStore } from '../stores/cleaner-store';
import type {
  AioTextRegion,
  CleanerRunMeta,
  LoadedImage,
} from '../../../types/dashboard.types';
import type { CleanerRunContext } from './cleaner.types';
import { scheduleNoticeClear } from './cleaner.runtime';
import { createAioStageRunSession } from './aio-stage-runner';


export async function runAssistedCleanerWorkflow(ctx: CleanerRunContext): Promise<void> {
  const stageLabels = getAioStageLabels(ctx.t);
  const {
    images,
    localApiUrl,
    detectSelectionKey,
    ocrSelectionKey,
    segmentSelectionKey,
    cleanSelectionKey,
    sourceLanguage,
    maskDilation,
    hdStrategy,
    hdResizeLimit,
    hdCropMargin,
    hdCropTriggerSize,
    effectiveBatchConcurrency: requestedConcurrency,
    minRegionSize,
    modelEntries,
    selectedCustomOcrProfile,
    discord,
    openModelManagerForStage,
    getAioStageOption,
    parseApiError,
    registerDownloads,
    recordProcessedPages,
    emitProcessStartWebhook,
    emitProcessCompleteWebhook,
    emitProcessErrorWebhook,
    syncDiscordForTab,
    setCleanerDetectionsByImage,
    setCleanerSelectedRegionByImage,
    setCleanerProcessedBaseByImage,
    setCleanerRunMetaByImage,
    setCleanerManualImageEditsByImage,
    setCleanerHealingBusyByImage,
    setProcessing,
    setProgress,
    setStatusMessage,
    setRuntimeExecutionNotice,
    onRunComplete,
    t,
  } = ctx;

  const selectedDetectorKey = detectSelectionKey;
  const selectedOcrKey = ocrSelectionKey;
  const selectedSegmentKey = segmentSelectionKey;
  const selectedCleanKey = cleanSelectionKey;
  const effectiveBatchConcurrency = selectedCleanKey === QWEN_TURBO_ID ? 1 : requestedConcurrency;
  const readinessSink = { setStatusMessage, openModelManagerForStage };
  const ensureReady = (
    args: Parameters<typeof ensureStageModelReadiness>[0],
  ): StageReadinessReady | null => ensureStageModelReadiness(args, readinessSink);

  const detectReadiness = ensureReady({
    stage: 'detectText',
    stageLabel: stageLabels.detectText,
    modelKey: selectedDetectorKey,
    catalog: skipStageCatalog(),
    modelEntries,
    t,
  });
  if (!detectReadiness) {
    return;
  }

  const ocrOption = getAioStageOption('recognizeText', selectedOcrKey);
  const ocrReadiness = ensureReady({
    stage: 'recognizeText',
    stageLabel: stageLabels.recognizeText,
    modelKey: selectedOcrKey,
    catalog: stageCatalogOption(
      ocrOption && ocrStageOptionSupportsLanguage(ocrOption, sourceLanguage) ? ocrOption : null,
    ),
    modelEntries,
    customProfile: selectedCustomOcrProfile,
    languages: { source: sourceLanguage },
    t,
  });
  if (!ocrReadiness) {
    return;
  }
  const useLlmSettingsForOcr = ocrReadiness.useLlmSettings;

  const segmentReadiness = ensureReady({
    stage: 'segmentText',
    stageLabel: stageLabels.segmentText,
    modelKey: selectedSegmentKey,
    catalog: skipStageCatalog(),
    modelEntries,
    t,
  });
  if (!segmentReadiness) {
    return;
  }
  const cleanReadiness = ensureReady({
    stage: 'cleanImage',
    stageLabel: stageLabels.cleanImage,
    modelKey: selectedCleanKey,
    catalog: skipStageCatalog(),
    modelEntries,
    t,
  });
  if (!cleanReadiness) {
    return;
  }

  setCleanerManualImageEditsByImage((prev) => {
    Object.values(prev).forEach(releaseManualEditBlobUrls);
    return {};
  });
  setCleanerHealingBusyByImage({});
  setProcessing(true);
  setProgress(0);
  setStatusMessage(
    effectiveBatchConcurrency > 1
      ? `Executando Cleaner Assistido em lote com ${effectiveBatchConcurrency} threads...`
      : 'Executando Cleaner Assistido em lote...',
  );
  emitProcessStartWebhook('Cleaner Assistido', images.length, {
    threads: effectiveBatchConcurrency,
    modelo_ocr: selectedOcrKey,
    modelo_segmentacao: selectedSegmentKey,
    modelo_limpeza: selectedCleanKey,
    idioma_ocr: sourceLanguage,
  });
  await discord.setPreset('cleaner_redraw_mode', {
    details: t('discord.presence.cleaner.details'),
    state: t('discord.presence.cleaner.state.basic'),
  });

  let cleanupReason: BackendCleanupReason = 'completed';

  try {
    const results = await runConcurrentBatch({
      items: images,
      concurrency: effectiveBatchConcurrency,
      worker: async ({ item: imgData, index }: { item: LoadedImage; index: number }) => {
        await discord.setPreset('batch_mode', {
          details: t('discord.presence.batch.fileDetails', { fileName: imgData.file.name }),
          state: t('discord.presence.batch.state', { current: index + 1, total: images.length }),
        });

        const session = createAioStageRunSession({
          localApiUrl,
          signal: useAioPipelineStore.getState().getActiveAioAbortSignal(),
          collectNotices: true,
          onRuntimeNotice: setRuntimeExecutionNotice,
        });
        const { stageRuntime, executionNotices } = session;

        session.assertNotAborted();
        try {
          const stageImage = await materializePageForProcessing(imgData);
          const detectDone = await runDetectTextStage(
            {
              image: stageImage,
              modelKey: selectedDetectorKey,
              sourceLanguage,
              minRegionSize,
            },
            stageRuntime,
            {
              stageLabel: stageLabels.detectText,
              failurePrefix: `Failed to detect text in "${imgData.file.name}"`,
              parseApiError,
            },
          );
          session.pushNotice(detectDone.notice);
          const detectDetections = detectDone.value;
          let stageRegions: StageRegions = {
            detectText: detectDetections,
          };

          let enrichedDetections = cloneAioRegions(detectDetections, cloneRenderStyle);

          if (detectDetections.length > 0 || isHibiGlobalOcrModelKey(selectedOcrKey)) {
            session.assertNotAborted();
            const ocrDone = await runRecognizeTextStage(
              {
                image: stageImage,
                modelKey: selectedOcrKey,
                sourceLanguage,
                regions: detectDetections,
                minRegionSize,
                useCloudOcr: ocrReadiness.useCloud,
                llmSettings: useLlmSettingsForOcr ? useLlmProvidersStore.getState().llmSettings : null,
                customProfile: ocrReadiness.customProfile,
              },
              stageRuntime,
              {
                stageLabel: stageLabels.recognizeText,
                failurePrefix: `Failed to recognize text in "${imgData.file.name}"`,
                parseApiError,
              },
            );
            session.pushNotice(ocrDone.notice);
            enrichedDetections = ocrDone.value;
            stageRegions = { ...stageRegions, recognizeText: enrichedDetections };
          }

          const segmentInputRegions = resolveUpstreamRegions('segmentText', stageRegions);
          let segmentDetections = cloneAioRegions(segmentInputRegions, cloneRenderStyle);
          if (segmentInputRegions.length > 0) {
            session.assertNotAborted();
            const segmentDone = await runSegmentTextStage(
              {
                image: stageImage,
                modelKey: selectedSegmentKey,
                regions: segmentInputRegions,
                fallbackOcrModelKey: selectedOcrKey,
                fallbackTranslatorModelKey: '',
              },
              stageRuntime,
              {
                stageLabel: stageLabels.segmentText,
                failurePrefix: `Failed to segment text in "${imgData.file.name}"`,
                parseApiError,
              },
            );
            session.pushNotice(segmentDone.notice);
            segmentDetections = segmentDone.value;
            stageRegions = { ...stageRegions, segmentText: segmentDetections };
          }

          const cleanInputRegions = resolveUpstreamRegions('cleanImage', stageRegions);
          const manualEditState =
            useCleanerStore.getState().cleanerManualImageEditsByImage[imgData.id];
          session.assertNotAborted();
          const cleanDone = await runCleanImageStage(
            {
              image: stageImage,
              modelKey: selectedCleanKey,
              regions: cleanInputRegions,
              fallbackOcrModelKey: selectedOcrKey,
              fallbackSegmentModelKey: selectedSegmentKey,
              options: {
                maskDilation,
                hdStrategy,
                hdResizeLimit,
                hdCropMargin,
                hdCropTriggerSize,
                brushDataUrl: manualEditState?.segmentBrushDataUrl ?? null,
              },
            },
            stageRuntime,
            {
              stageLabel: stageLabels.cleanImage,
              failurePrefix: `Failed to clean "${imgData.file.name}"`,
              parseApiError,
            },
          );
          session.pushNotice(cleanDone.notice);
          const blob = session.ensureStageImageBlob(
            cleanDone.value,
            t('cleanerActions.invalidCleanResponseNamed', { name: imgData.file.name }),
          );

          return {
            imageId: imgData.id,
            fileName: session.buildCleanDownloadName('koma-studio-cleaner-clean', imgData.file.name),
            blob,
            baseImageDataUrl: registerManagedBlobUrl(blob),
            regions: cloneAioRegions(segmentDetections, cloneRenderStyle),
            detectCount: detectDetections.length > 0 ? detectDetections.length : enrichedDetections.length,
            ocrCount: enrichedDetections.filter((region) => (region.recognizedText ?? '').trim().length > 0).length,
            segmentedCount: segmentDetections.filter((region) => (
              (region.mergedSegmentBoxes?.length ?? region.segmentBoxes?.length ?? 0) > 0
            )).length,
            executionNotices,
          };
        } finally {
          releasePage(imgData);
        }
      },
      onProgress: ({ completed }: { completed: number }) => {
        setProgress((completed / images.length) * 100);
      },
    });

    const outputs = results.map((result) => ({
      fileName: result.fileName,
      blob: result.blob,
      sourceImageId: result.imageId,
    }));
    registerDownloads(outputs, 'cleaner');

    const nextDetections: Record<string, AioTextRegion[]> = {};
    const nextSelections: Record<string, string | null> = {};
    const nextBaseByImage: Record<string, string> = {};
    const nextMeta: Record<string, CleanerRunMeta> = {};
    let totalDetected = 0;
    let totalRecognized = 0;
    let totalSegmented = 0;
    let processedPagesCount = 0;
    const executionNotices = Array.from(new Set(results.flatMap((result) => result.executionNotices ?? [])));

    results.forEach((result) => {
      nextDetections[result.imageId] = cloneAioRegions(result.regions, cloneRenderStyle);
      nextSelections[result.imageId] = buildAioSelectionMapFromDetections({ [result.imageId]: result.regions })[result.imageId] ?? null;
      nextBaseByImage[result.imageId] = result.baseImageDataUrl;
      nextMeta[result.imageId] = {
        detected: result.detectCount > 0,
        ocrCount: result.ocrCount,
        segmentedCount: result.segmentedCount,
        cleaned: true,
        detectModelKey: selectedDetectorKey,
        ocrModelKey: selectedOcrKey,
        segmentModelKey: selectedSegmentKey,
        cleanModelKey: selectedCleanKey,
        sourceLanguage,
      };
      totalDetected += result.detectCount;
      totalRecognized += result.ocrCount;
      totalSegmented += result.segmentedCount;
      processedPagesCount += 1;
    });

    setCleanerDetectionsByImage(nextDetections);
    setCleanerSelectedRegionByImage(nextSelections);
    setCleanerProcessedBaseByImage((prev) => {
      releaseManagedBlobUrls(Object.values(prev));
      return nextBaseByImage;
    });
    setCleanerRunMetaByImage(nextMeta);

    if (processedPagesCount > 0) {
      recordProcessedPages(processedPagesCount);
    }
    emitProcessCompleteWebhook('Cleaner Assistido', images.length, {
      imagens_limpas: outputs.length,
      regioes_detectadas: totalDetected,
      textos_reconhecidos: totalRecognized,
      regioes_segmentadas: totalSegmented,
      threads: effectiveBatchConcurrency,
    });
    const doneMessage = t('cleanerActions.assistedDone', { images: outputs.length, detected: totalDetected, recognized: totalRecognized, segmented: totalSegmented });
    setStatusMessage(executionNotices.length > 0 ? `${doneMessage} ${executionNotices.join(' ')}` : doneMessage);
    onRunComplete?.();
    if (executionNotices.length > 0) {
      scheduleNoticeClear(() => setRuntimeExecutionNotice(null));
    }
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
    emitProcessErrorWebhook('Cleaner Assistido', images.length, error, {
      threads: effectiveBatchConcurrency,
    });
    const noticeDetail = stageTransportNoticeDetail(error);
    if (
      (error instanceof DOMException && error.name === 'TimeoutError')
      || (error instanceof Error && error.name === 'TimeoutError')
    ) {
      setStatusMessage('Tempo limite excedido durante o Cleaner Assistido. O backend local demorou demais para responder.');
    } else {
      setStatusMessage(error instanceof Error ? `${error.message}${noticeDetail}` : 'Failed to clean the images.');
    }
  } finally {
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
}


