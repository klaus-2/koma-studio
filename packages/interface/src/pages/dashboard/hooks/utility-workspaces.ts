import { useCallback, useDeferredValue, useEffect, useMemo } from 'react';
import type { RefObject } from 'react';

import type {
  StitchImageInput,
} from '../../../components/dashboard/stitch/types';
import {
  buildAutoBatchIndexes,
  buildBatchPlanFromIndexes,
  sanitizeFileStem,
} from '../../../components/dashboard/stitch/stitchUtils';
import type { SplitterImageInput, SplitterWorkspaceState } from '../../../components/dashboard/splitter/types';
import { createDefaultSplitterRecipe } from '../../../components/dashboard/splitter/splitterUtils';
import { useSplitterController } from '../../../components/dashboard/splitter/useSplitterController';
import type { WatermarkWorkspaceState } from '../../../components/dashboard/watermark/watermarkTypes';
import { createDefaultWatermarkDraft } from '../../../components/dashboard/watermark/watermark-core.js';
import type { ChapterOptimizerWorkspaceState } from '../../../components/dashboard/optimizer/ChapterOptimizerWorkspace';
import type { useDashboardProcessingStats } from '../../../hooks/useDashboardProcessingStats';
import type { useDashboardUsageAndPresence } from '../../../hooks/useDashboardUsageAndPresence';
import { useExportStore } from '../stores/export-store';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useStatusStore } from '../stores/status-store';
import { useTranslatorStore } from '../stores/translator-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useUtilityStore } from '../stores/utility-store';
import { useWorkspacePersistenceStore } from '../stores/workspace-persistence-store';
import { triggerBlobDownload } from './export-download';
import type { useDashboardImageCollection } from './image-collection';

type RegisterDownloadsFn = ReturnType<
  typeof useDashboardImageCollection
>['registerDownloads'];
type EnsureVerifiedEmailOrNotifyFn = ReturnType<
  typeof useDashboardUsageAndPresence
>['ensureVerifiedEmailOrNotify'];
type RecordProcessedPagesFn = ReturnType<
  typeof useDashboardProcessingStats
>['recordProcessedPages'];

/**
 * Stitch planning memos + the two [DERIVED] sync effects (batch indexes
 * follow the auto plan; selected batch is clamped to the plan length)
 * and the safe file stem memo.
 */
export function useStitchWorkspace() {
  const images = useImageCollectionStore((s) => s.images);
  const stitchLayoutMode = useUtilityStore((s) => s.stitchLayoutMode);
  const stitchBatchStrategy = useUtilityStore((s) => s.stitchBatchStrategy);
  const stitchBatchSize = useUtilityStore((s) => s.stitchBatchSize);
  const stitchTargetPrimaryAxis = useUtilityStore(
    (s) => s.stitchTargetPrimaryAxis,
  );
  const stitchGap = useUtilityStore((s) => s.stitchGap);
  const stitchBatchIndexes = useUtilityStore((s) => s.stitchBatchIndexes);
  const stitchFileBaseName = useUtilityStore((s) => s.stitchFileBaseName);
  const setStitchBatchIndexes = useUtilityStore((s) => s.setStitchBatchIndexes);
  const setStitchSelectedBatchIndex = useUtilityStore(
    (s) => s.setStitchSelectedBatchIndex,
  );

  // `url` may be '' here (offscreen-evicted direct page — the same state
  // archive pages always carry; byte materialization goes through
  // file.toBlob() at the worker-job boundary). A new reader of this field
  // must resolve it through ensureDirectPageUrl (image-collection).
  const stitchImages = useMemo<StitchImageInput[]>(
    () =>
      images.map((image) => ({
        id: image.id,
        file: image.file,
        url: image.url,
        width: image.width,
        height: image.height,
        rotation: image.rotation,
        filters: image.filters,
      })),
    [images],
  );
  const stitchAutoBatchIndexes = useMemo(
    () =>
      buildAutoBatchIndexes(
        stitchImages,
        stitchBatchStrategy,
        stitchBatchSize,
        stitchTargetPrimaryAxis,
        stitchLayoutMode,
        stitchGap,
      ),
    [
      stitchBatchSize,
      stitchBatchStrategy,
      stitchGap,
      stitchImages,
      stitchLayoutMode,
      stitchTargetPrimaryAxis,
    ],
  );
  useEffect(() => {
    const current = useUtilityStore.getState().stitchBatchIndexes;
    if (
      current.length === stitchAutoBatchIndexes.length &&
      current.every(
        (batch, index) => {
          const nextBatch = stitchAutoBatchIndexes[index];
          return (
            nextBatch !== undefined &&
            batch.length === nextBatch.length &&
            batch.every((value, position) => value === nextBatch[position])
          );
        },
      )
    ) {
      return;
    }
    setStitchBatchIndexes(stitchAutoBatchIndexes);
  }, [setStitchBatchIndexes, stitchAutoBatchIndexes]);
  const stitchBatchPlans = useMemo(
    () =>
      buildBatchPlanFromIndexes(
        stitchBatchIndexes,
        stitchImages,
        stitchLayoutMode,
        stitchGap,
      ),
    [stitchBatchIndexes, stitchGap, stitchImages, stitchLayoutMode],
  );
  useEffect(() => {
    setStitchSelectedBatchIndex((current) => {
      if (stitchBatchPlans.length === 0) return 0;
      return Math.min(current, stitchBatchPlans.length - 1);
    });
  }, [setStitchSelectedBatchIndex, stitchBatchPlans.length]);
  const stitchSafeFileStem = useMemo(
    () => sanitizeFileStem(stitchFileBaseName),
    [stitchFileBaseName],
  );

  return { stitchAutoBatchIndexes, stitchBatchPlans, stitchSafeFileStem };
}

interface UseUtilitySplitterControllerArgs {
  /** workspace-persistence restore token (persistence domain keeps it). */
  workspaceRestoreToken: number;
  isDesktopRuntime: boolean;
  localApiBase: string;
  registerDownloads: RegisterDownloadsFn;
  ensureVerifiedEmailOrNotify: EnsureVerifiedEmailOrNotifyFn;
  recordProcessedPages: RecordProcessedPagesFn;
}

/**
 * Splitter workspace controller (split API) wired to the image-collection,
 * utility and shell/status stores; cross-domain callbacks stay args.
 */
export function useUtilitySplitterController({
  workspaceRestoreToken,
  isDesktopRuntime,
  localApiBase,
  registerDownloads,
  ensureVerifiedEmailOrNotify,
  recordProcessedPages,
}: UseUtilitySplitterControllerArgs) {
  const images = useImageCollectionStore((s) => s.images);
  const activeId = useImageCollectionStore((s) => s.activeId);
  const setActiveId = useImageCollectionStore((s) => s.setActiveId);
  const splitterWorkspaceState = useUtilityStore(
    (s) => s.splitterWorkspaceState,
  );
  const setSplitterWorkspaceState = useUtilityStore(
    (s) => s.setSplitterWorkspaceState,
  );

  const syncSplitterWorkspaceState = useCallback(
    (next: SplitterWorkspaceState) => {
      const current = useUtilityStore.getState().splitterWorkspaceState;
      if (
        current !== null &&
        current.recipe === next.recipe &&
        current.activeImageId === next.activeImageId &&
        current.imageStates === next.imageStates
      ) {
        return;
      }
      if (
        current !== null &&
        current.recipe === next.recipe &&
        current.activeImageId === next.activeImageId
      ) {
        const currentKeys = Object.keys(current.imageStates);
        const nextKeys = Object.keys(next.imageStates);
        if (
          currentKeys.length === nextKeys.length &&
          nextKeys.every(
            (key) => current.imageStates[key] === next.imageStates[key],
          )
        ) {
          return;
        }
      }
      setSplitterWorkspaceState(next);
    },
    [setSplitterWorkspaceState],
  );

  // Same `url` contract as stitchImages: '' is the evicted/archive state;
  // resolve through ensureDirectPageUrl before ever consuming it.
  const splitterImages = useMemo<SplitterImageInput[]>(
    () =>
      images.map((image) => ({
        id: image.id,
        file: image.file,
        url: image.url,
        width: image.width,
        height: image.height,
        rotation: image.rotation,
        filters: image.filters,
      })),
    [images],
  );

  const splitterController = useSplitterController({
    images: splitterImages,
    activeImageId: activeId,
    setActiveImageId: setActiveId,
    initialWorkspaceState: splitterWorkspaceState,
    restoreToken: workspaceRestoreToken,
    onWorkspaceStateChange: syncSplitterWorkspaceState,
    isDesktopRuntime,
    localApiBase,
    registerDownloads,
    triggerBlobDownload,
    ensureVerifiedEmailOrNotify,
    recordProcessedPages,
  });

  return { splitterController };
}

/**
 * Current splitter/watermark/optimizer workspace states: the persisted
 * state or the same defaults the page's memos used.
 */
export function useCurrentUtilityWorkspaceStates() {
  const activeId = useImageCollectionStore((s) => s.activeId);
  const splitterWorkspaceState = useUtilityStore(
    (s) => s.splitterWorkspaceState,
  );
  const watermarkWorkspaceState = useUtilityStore(
    (s) => s.watermarkWorkspaceState,
  );
  const optimizerWorkspaceState = useUtilityStore(
    (s) => s.optimizerWorkspaceState,
  );

  const currentSplitterWorkspaceState = useMemo<SplitterWorkspaceState>(
    () =>
      splitterWorkspaceState ?? {
        recipe: createDefaultSplitterRecipe(),
        imageStates: {},
        activeImageId: activeId,
      },
    [activeId, splitterWorkspaceState],
  );
  const currentWatermarkWorkspaceState = useMemo<WatermarkWorkspaceState>(
    () =>
      watermarkWorkspaceState ?? {
        draft: createDefaultWatermarkDraft(),
        activeImageId: activeId,
        compareMode: 'split',
        compareValue: 58,
        selectedPresetId: '',
        autoSuggestion: 'Use Smart Placement para sugerir posicionamento.',
        userPresets: [],
        watermarkImageFile: null,
        results: [],
        textZoneCache: {},
      },
    [activeId, watermarkWorkspaceState],
  );
  const currentOptimizerWorkspaceState =
    useMemo<ChapterOptimizerWorkspaceState>(
      () =>
        optimizerWorkspaceState ?? {
          recipe: {
            preset: 'web-light',
            outputFormat: 'webp',
            quality: 0.78,
            resizeEnabled: true,
            maxWidth: 1600,
            maxHeight: 2400,
            trimBorders: true,
            trimTolerance: 18,
          },
          selectedPreset: 'web-light',
          activeImageId: activeId,
          results: [],
        },
      [activeId, optimizerWorkspaceState],
    );

  return {
    currentSplitterWorkspaceState,
    currentWatermarkWorkspaceState,
    currentOptimizerWorkspaceState,
  };
}


/** Default splitter workspace state (store-null fallback). */
export function defaultSplitterWorkspaceState(
  activeId: string | null,
): SplitterWorkspaceState {
  return {
    recipe: createDefaultSplitterRecipe(),
    imageStates: {},
    activeImageId: activeId,
  };
}

/** Default watermark workspace state (store-null fallback). */
export function defaultWatermarkWorkspaceState(
  activeId: string | null,
): WatermarkWorkspaceState {
  return {
    draft: createDefaultWatermarkDraft(),
    activeImageId: activeId,
    compareMode: 'split',
    compareValue: 58,
    selectedPresetId: '',
    autoSuggestion: 'Use Smart Placement para sugerir posicionamento.',
    userPresets: [],
    watermarkImageFile: null,
    results: [],
    textZoneCache: {},
  };
}

/** Default optimizer workspace state (store-null fallback). */
export function defaultOptimizerWorkspaceState(
  activeId: string | null,
): ChapterOptimizerWorkspaceState {
  return {
    recipe: {
      preset: 'web-light',
      outputFormat: 'webp',
      quality: 0.78,
      resizeEnabled: true,
      maxWidth: 1600,
      maxHeight: 2400,
      trimBorders: true,
      trimTolerance: 18,
    },
    selectedPreset: 'web-light',
    activeImageId: activeId,
    results: [],
  };
}

/**
 * Imperative snapshot for autosave/export/history — never subscribe.
 * Capture paths read via getState() so DashboardPage stays cold on
 * special-tool recipe ticks.
 */
export function resolveUtilityWorkspaceSnapshots(activeId: string | null): {
  currentSplitterWorkspaceState: SplitterWorkspaceState;
  currentWatermarkWorkspaceState: WatermarkWorkspaceState;
  currentOptimizerWorkspaceState: ChapterOptimizerWorkspaceState;
} {
  const splitterWorkspaceState =
    useUtilityStore.getState().splitterWorkspaceState;
  const watermarkWorkspaceState =
    useUtilityStore.getState().watermarkWorkspaceState;
  const optimizerWorkspaceState =
    useUtilityStore.getState().optimizerWorkspaceState;
  return {
    currentSplitterWorkspaceState:
      splitterWorkspaceState ?? defaultSplitterWorkspaceState(activeId),
    currentWatermarkWorkspaceState:
      watermarkWorkspaceState ?? defaultWatermarkWorkspaceState(activeId),
    currentOptimizerWorkspaceState:
      optimizerWorkspaceState ?? defaultOptimizerWorkspaceState(activeId),
  };
}

/* ── Special-mode stage props: the memo bundle handed to DashboardSpecialModeStage
   (multi-store by design: utility stitch config + shell + translator + export +
   persistence; page-only collaborators arrive by args). Identity cadence is
   preserved byte-identically (deps unchanged from the baseline memo).
   Outside special modes the pack identity is a frozen empty bag so
   images/processing churn cannot invalidate Center stage packs. */

const SPECIAL_MODES: ReadonlySet<string> = new Set([
  "translator",
  "stitch",
  "split",
  "watermark",
  "optimizer",
]);
const EMPTY_SPECIAL_MODE_STAGE_PROPS: Readonly<{ mode?: undefined }> = Object.freeze({});

export function useSpecialModeStageProps({
  stitchBatchPlans,
  stitchSafeFileStem,
  ensureVerifiedEmailOrNotify,
  registerDownloads,
  recordProcessedPages,
  translatorImageImportRef,
  isDesktopRuntime,
}: {
  stitchBatchPlans: ReturnType<typeof useStitchWorkspace>['stitchBatchPlans'];
  stitchSafeFileStem: ReturnType<typeof useStitchWorkspace>['stitchSafeFileStem'];
  ensureVerifiedEmailOrNotify: EnsureVerifiedEmailOrNotifyFn;
  registerDownloads: RegisterDownloadsFn;
  recordProcessedPages: RecordProcessedPagesFn;
  translatorImageImportRef: RefObject<HTMLInputElement | null>;
  isDesktopRuntime: boolean;
}) {
  const mode = useUiShellStore((s) => s.mode);
  // The stage renders the deferred mode; the props bag must gate and label
  // itself with the SAME value, or a mid-deferral render hands the still-
  // mounted special workspace the frozen empty bag.
  const deferredStageMode = useDeferredValue(mode);
  const processing = useUiShellStore((s) => s.processing);
  const setProcessing = useUiShellStore((s) => s.setProcessing);
  const setProgress = useUiShellStore((s) => s.setProgress);
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);
  const translatorWorkspaceMode = useTranslatorStore(
    (s) => s.translatorWorkspaceMode,
  );
  const images = useImageCollectionStore((s) => s.images);
  const stitchLayoutMode = useUtilityStore((s) => s.stitchLayoutMode);
  const stitchGap = useUtilityStore((s) => s.stitchGap);
  const stitchAlignMode = useUtilityStore((s) => s.stitchAlignMode);
  const stitchBackground = useUtilityStore((s) => s.stitchBackground);
  const stitchSingleExportFormat = useUtilityStore(
    (s) => s.stitchSingleExportFormat,
  );
  const stitchSelectedBatchIndex = useUtilityStore(
    (s) => s.stitchSelectedBatchIndex,
  );
  const setStitchSelectedBatchIndex = useUtilityStore(
    (s) => s.setStitchSelectedBatchIndex,
  );
  const setWatermarkWorkspaceState = useUtilityStore(
    (s) => s.setWatermarkWorkspaceState,
  );
  const setOptimizerWorkspaceState = useUtilityStore(
    (s) => s.setOptimizerWorkspaceState,
  );
  const outFormat = useExportStore((s) => s.outFormat);
  const outQuality = useExportStore((s) => s.outQuality);
  const workspaceRestoreToken = useWorkspacePersistenceStore(
    (s) => s.workspaceRestoreToken,
  );
  const specialModeStageProps = useMemo(
    () => {
      if (!SPECIAL_MODES.has(deferredStageMode)) {
        return EMPTY_SPECIAL_MODE_STAGE_PROPS;
      }
      return {
        mode: deferredStageMode,
        translatorWorkspaceMode,
        images,
        translatorImageImportRef,
        stitchBatchPlans,
        stitchSelectedBatchIndex,
        setStitchSelectedBatchIndex,
        stitchLayoutMode,
        stitchGap,
        stitchAlignMode,
        stitchBackground,
        stitchSingleExportFormat,
        stitchSafeFileStem,
        processing,
        outQuality,
        ensureVerifiedEmailOrNotify,
        isDesktopRuntime,
        registerDownloads,
        triggerBlobDownload,
        setProcessing,
        setProgress,
        setStatusMessage,
        recordProcessedPages,
        outFormat,
        workspaceRestoreToken,
        onWatermarkWorkspaceStateChange: setWatermarkWorkspaceState,
        onOptimizerWorkspaceStateChange: setOptimizerWorkspaceState,
      };
    },
    [
      ensureVerifiedEmailOrNotify,
      deferredStageMode,
      images,
      isDesktopRuntime,
      outFormat,
      outQuality,
      processing,
      registerDownloads,
      setOptimizerWorkspaceState,
      setProcessing,
      setProgress,
      setStatusMessage,
      setStitchSelectedBatchIndex,
      setWatermarkWorkspaceState,
      stitchAlignMode,
      stitchBackground,
      stitchBatchPlans,
      stitchGap,
      stitchLayoutMode,
      stitchSafeFileStem,
      stitchSelectedBatchIndex,
      stitchSingleExportFormat,
      recordProcessedPages,
      translatorImageImportRef,
      translatorWorkspaceMode,
      triggerBlobDownload,
      workspaceRestoreToken,
    ],
  );
  return { specialModeStageProps, deferredStageMode };
}
