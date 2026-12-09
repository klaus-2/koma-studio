import {
  registerManagedBlobUrl,
  releaseManagedBlobUrls,
  releaseManualEditBlobUrls,
} from '../../../utils/managedBlobUrl';
import { getAioStageLabels } from '../../../constants/dashboard.constants';
import {
  ensureStageModelReadiness,
  resolveCleanerAiProfileReadiness,
  runCleanImageAiStage,
  runDetectTextStage,
  runSfxClassifyStage,
  skipStageCatalog,
  stageTransportNoticeDetail,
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
import {
  applySfxDecisionsToRegions,
  buildSfxClassifierInstructions,
  buildSfxCleanInstructions,
  isLikelySfxCandidate,
} from '../../../utils/sfx';
import type {
  AioTextRegion,
  CleanerRunMeta,
  LoadedImage,
} from '../../../types/dashboard.types';
import type { CleanerRunContext, I18nTranslate } from './cleaner.types';
import { createAioStageRunSession } from './aio-stage-runner';
import { getLocalImageEditSpec, isLocalImageEditModelKey } from '../../../utils/imageEditLocalModels';

export async function runAutomaticCleanerWorkflow(
  ctx: CleanerRunContext,
): Promise<void> {
  const stageLabels = getAioStageLabels(ctx.t);
  const {
    images,
    localApiUrl,
    detectSelectionKey,
    cleanerMode,
    cleanerAiModelKey,
    selectedCleanerCustomProfile,
    cleanerAiAdditionalInstructions,
    sourceLanguage,
    effectiveBatchConcurrency,
    minRegionSize,
    modelEntries,
    discord,
    openModelManagerForStage,
    parseApiError,
    registerDownloads,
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
    onRunComplete,
    t,
  } = ctx;
  const translate = (key: string, vars?: Record<string, unknown>) =>
    t(key as Parameters<I18nTranslate>[0], vars as Parameters<I18nTranslate>[1]);

  const isAutomaticAiMode = cleanerMode === 'automatic_ai';
  const isAiSfxMode = cleanerMode === 'ai_sfx';
  const isLocalCleanerAi = isLocalImageEditModelKey(cleanerAiModelKey);
  const localCleanerSpec = isLocalCleanerAi ? getLocalImageEditSpec(cleanerAiModelKey) : null;
  const isCustomCleanerAi = !isLocalCleanerAi && cleanerAiModelKey.startsWith('custom_clean');
  const normalizedCleanerAiInstructions = cleanerAiAdditionalInstructions.trim();

  if (isAutomaticAiMode || isAiSfxMode) {
    if (localCleanerSpec && modelEntries[localCleanerSpec.id]?.status !== 'installed') {
      setStatusMessage(
        t('dashboard.aio.clean.aiClean.readiness.localNotInstalled', {
          model: localCleanerSpec.name,
        }),
      );
      return;
    }

    const detectReadiness = ensureStageModelReadiness(
      {
        stage: 'detectText',
        stageLabel: stageLabels.detectText,
        modelKey: detectSelectionKey,
        catalog: skipStageCatalog(),
        modelEntries,
        t,
      },
      { setStatusMessage, openModelManagerForStage },
    );
    if (!detectReadiness) {
      return;
    }

    const cleanerAiReadiness = resolveCleanerAiProfileReadiness({
      isCustomCleanerAi,
      profile: selectedCleanerCustomProfile,
    });
    if (!cleanerAiReadiness.ok) {
      setStatusMessage(cleanerAiReadiness.message);
      return;
    }
    const customCleanerPayload = cleanerAiReadiness.customPayload;

    setCleanerManualImageEditsByImage((prev) => {
      Object.values(prev).forEach(releaseManualEditBlobUrls);
      return {};
    });
    setCleanerHealingBusyByImage({});
    setProcessing(true);
    setProgress(0);
    setStatusMessage(
      effectiveBatchConcurrency > 1
        ? `Executando ${isAiSfxMode ? 'AI SFX Cleaner' : 'Automatic AI Clean'} em lote com ${effectiveBatchConcurrency} threads...`
        : `Executando ${isAiSfxMode ? 'AI SFX Cleaner' : 'Automatic AI Clean'} em lote...`,
    );
    emitProcessStartWebhook(isAiSfxMode ? 'AI SFX Cleaner' : 'Automatic AI Clean', images.length, {
      threads: effectiveBatchConcurrency,
      modelo_ai: cleanerAiModelKey,
      detector_modelo: detectSelectionKey,
      custom_provider: isCustomCleanerAi,
    });
    await discord.setPreset('cleaner_redraw_mode', {
      details: translate('discord.presence.cleaner.details'),
      state: translate('discord.presence.cleaner.state.advanced'),
    });

    let cleanupReason: BackendCleanupReason = 'completed';

    try {
      const results = await runConcurrentBatch({
        items: images,
        concurrency: isLocalCleanerAi ? 1 : effectiveBatchConcurrency,
        worker: async ({
          item: imgData,
          index,
        }: {
          item: LoadedImage;
          index: number;
        }) => {
          await discord.setPreset('batch_mode', {
            details: translate('discord.presence.batch.fileDetails', { fileName: imgData.file.name }),
            state: translate('discord.presence.batch.state', { current: index + 1, total: images.length }),
          });

          const session = createAioStageRunSession({
            localApiUrl,
            signal: useAioPipelineStore.getState().getActiveAioAbortSignal(),
            collectNotices: false,
          });
          const { stageRuntime } = session;

          session.assertNotAborted();
          try {
            const stageImage = await materializePageForProcessing(imgData);
            const detectDone = await runDetectTextStage(
              {
                image: stageImage,
                modelKey: detectSelectionKey,
                sourceLanguage,
                minRegionSize,
              },
              stageRuntime,
              {
                stageLabel: stageLabels.detectText,
                failurePrefix: 'Failed to detect text',
                parseApiError,
                formatError: (message) =>
                  t('cleanerActions.detectFailed', {
                    fileName: imgData.file.name,
                    message,
                  }),
              },
            );
            const detectDetections = detectDone.value;

            let outputRegions = detectDetections;
            let candidateCount = detectDetections.length;
            let approvedCount = detectDetections.length;
            let reviewCount = 0;
            let blob: Blob;

            if (isAiSfxMode) {
              const candidateRegions = detectDetections.filter(isLikelySfxCandidate);
              candidateCount = candidateRegions.length;
              let enrichedCandidates: AioTextRegion[] = candidateRegions.map((region) => ({
                ...region,
                sfxCandidate: true,
                sfxApproved: false,
                sfxConfidence: null,
                sfxRequiresRedraw: false,
                sfxReason: null,
              }));

              if (candidateRegions.length > 0) {
                session.assertNotAborted();
                const classifyDone = await runSfxClassifyStage(
                  {
                    image: stageImage,
                    modelKey: cleanerAiModelKey,
                    regions: candidateRegions,
                    additionalInstructions: buildSfxClassifierInstructions(
                      normalizedCleanerAiInstructions,
                    ),
                    customProfile: customCleanerPayload,
                  },
                  stageRuntime,
                  {
                    stageLabel: 'AI SFX',
                    failurePrefix: `Failed to classify SFX in "${imgData.file.name}"`,
                    parseApiError,
                  },
                );
                enrichedCandidates = applySfxDecisionsToRegions(
                  candidateRegions,
                  classifyDone.value.regions,
                );
              }

              outputRegions = enrichedCandidates.filter((region) => region.sfxApproved);
              approvedCount = outputRegions.length;
              reviewCount = outputRegions.filter((region) => region.sfxRequiresRedraw).length;

              if (outputRegions.length === 0) {
                blob = await imgData.file.toBlob();
              } else {
                session.assertNotAborted();
                const cleanDone = await runCleanImageAiStage(
                  {
                    image: stageImage,
                    modelKey: cleanerAiModelKey,
                    regions: outputRegions,
                    additionalInstructions: buildSfxCleanInstructions(
                      normalizedCleanerAiInstructions,
                    ),
                    customProfile: customCleanerPayload,
                    modelConfig: useCleanerStore.getState().cleanerAiModelConfig,
                  },
                  stageRuntime,
                  {
                    stageLabel: 'AI SFX',
                    failurePrefix: `AI SFX Cleaner failed for "${imgData.file.name}"`,
                    parseApiError,
                  },
                );
                blob = session.ensureStageImageBlob(
                  cleanDone.value,
                  t('cleanerActions.invalidSfxResponse', { fileName: imgData.file.name }),
                );
              }
            } else {
              session.assertNotAborted();
              const cleanDone = await runCleanImageAiStage(
                {
                  image: stageImage,
                  modelKey: cleanerAiModelKey,
                  regions: detectDetections,
                  additionalInstructions: normalizedCleanerAiInstructions,
                  customProfile: customCleanerPayload,
                  modelConfig: useCleanerStore.getState().cleanerAiModelConfig,
                },
                stageRuntime,
                {
                  stageLabel: 'Automatic AI Clean',
                  failurePrefix: `Automatic AI Clean failed for "${imgData.file.name}"`,
                  parseApiError,
                },
              );

              blob = session.ensureStageImageBlob(
                cleanDone.value,
                t('cleanerActions.invalidAutoCleanResponse', { fileName: imgData.file.name }),
              );
            }

            return {
              imageId: imgData.id,
              fileName: session.buildCleanDownloadName(
                isAiSfxMode ? 'koma-studio-ai-sfx-clean' : 'koma-studio-automatic-ai-clean',
                imgData.file.name,
              ),
              blob,
              baseImageDataUrl: registerManagedBlobUrl(blob),
              regions: cloneAioRegions(outputRegions, cloneRenderStyle),
              detectCount: outputRegions.length,
              candidateCount,
              approvedCount,
              reviewCount,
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
      let totalCandidates = 0;
      let totalReviews = 0;

      results.forEach((result) => {
        nextDetections[result.imageId] = cloneAioRegions(
          result.regions,
          cloneRenderStyle,
        );
        nextSelections[result.imageId] =
          buildAioSelectionMapFromDetections({
            [result.imageId]: result.regions,
          })[result.imageId] ?? null;
        nextBaseByImage[result.imageId] = result.baseImageDataUrl;
        nextMeta[result.imageId] = {
          detected: result.detectCount > 0,
          ocrCount: 0,
          segmentedCount: 0,
          cleaned: true,
          detectModelKey: detectSelectionKey,
          ocrModelKey: null,
          segmentModelKey: null,
          cleanModelKey: cleanerAiModelKey,
          sourceLanguage,
          candidateCount: result.candidateCount ?? result.detectCount,
          approvedCount: result.approvedCount ?? result.detectCount,
          reviewCount: result.reviewCount ?? 0,
        };
        totalDetected += result.detectCount;
        totalCandidates += result.candidateCount ?? result.detectCount;
        totalReviews += result.reviewCount ?? 0;
      });

      setCleanerDetectionsByImage(nextDetections);
      setCleanerSelectedRegionByImage(nextSelections);
      setCleanerProcessedBaseByImage((prev) => {
        releaseManagedBlobUrls(Object.values(prev));
        return nextBaseByImage;
      });
      setCleanerRunMetaByImage(nextMeta);

      emitProcessCompleteWebhook(isAiSfxMode ? 'AI SFX Cleaner' : 'Automatic AI Clean', images.length, {
        imagens_limpas: outputs.length,
        regioes_detectadas: totalDetected,
        regioes_candidatas: totalCandidates,
        regioes_review: totalReviews,
        threads: effectiveBatchConcurrency,
        modelo_ai: cleanerAiModelKey,
      });
      setStatusMessage(
        isAiSfxMode
          ? t('cleanerActions.sfxDone', { images: outputs.length, candidates: totalCandidates, approved: totalDetected, redraw: totalReviews })
          : t('cleanerActions.autoCleanDone', { images: outputs.length, detected: totalDetected }),
      );
      onRunComplete?.();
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
      emitProcessErrorWebhook(isAiSfxMode ? 'AI SFX Cleaner' : 'Automatic AI Clean', images.length, error, {
        threads: effectiveBatchConcurrency,
        modelo_ai: cleanerAiModelKey,
      });
      const noticeDetail = stageTransportNoticeDetail(error);
      setStatusMessage(
        error instanceof Error
          ? `${error.message}${noticeDetail}`
          : `Failed to run ${isAiSfxMode ? 'AI SFX Cleaner' : 'Automatic AI Clean'}.`,
      );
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

    return;
  }
}
