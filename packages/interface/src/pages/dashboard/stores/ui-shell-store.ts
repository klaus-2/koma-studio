import { create } from 'zustand';
import { devtools } from 'zustand/middleware';

import type { StageTabKey } from '../../AioStageTabBar.types';
import type { DashboardTourForcedDropdown } from '../../../hooks/useDashboardTour';
import {
  loadKeyboardShortcutConfig,
  type KeyboardShortcutConfigV2,
} from '../../../shortcuts/keyboardShortcuts';
import type {
  ComparePanOffset,
  CompareReviewView,
  ErgonomicWorkflowMode,
  SubMode,
  ToolMode,
  ViewMode,
} from '../../../types/dashboard.types';

export type WatermarkSubMode = 'apply' | 'remove';

export interface AioReview {
  layer: 'original' | 'cleaned' | 'translated';
  labels: boolean;
  chapter: boolean;
}

const defaultReview: AioReview = { layer: 'translated', labels: false, chapter: false };

interface UiShellStore {
  aioReview: AioReview;
  setAioReview: (patch: Partial<AioReview>) => void;
  mode: ToolMode;
  subMode: SubMode;

  watermarkSubMode: WatermarkSubMode;
  dewatermarkReturnMode: ToolMode | null;
  dewatermarkBeforeAio: boolean;

  processing: boolean;
  progress: number;

  zoom: number;
  viewMode: ViewMode;
  activeStageTab: StageTabKey;

  forcedTourDropdown: DashboardTourForcedDropdown;

  keyboardShortcutConfig: KeyboardShortcutConfigV2;

  commandPaletteOpen: boolean;

  compareReviewOpen: boolean;
  compareReviewView: CompareReviewView;
  comparePanOffset: ComparePanOffset;
  compareOnionOpacity: number;
  ergonomicMode: ErgonomicWorkflowMode;
  hideRegionBoxesActive: boolean;

  emptyPreviewTipIndex: number;
  inlineEditorShortcutRequestKey: string | null;

  holdOriginalActive: boolean;

  setMode: (mode: ToolMode) => void;
  setSubMode: (subMode: SubMode) => void;
  setWatermarkSubMode: (watermarkSubMode: WatermarkSubMode) => void;
  setDewatermarkReturnMode: (dewatermarkReturnMode: ToolMode | null) => void;
  setDewatermarkBeforeAio: (enabled: boolean) => void;
  setProcessing: (
    processing: boolean | ((prev: boolean) => boolean),
  ) => void;
  setProgress: (progress: number | ((prev: number) => number)) => void;
  setZoom: (zoom: number | ((prev: number) => number)) => void;
  setViewMode: (viewMode: ViewMode) => void;
  setActiveStageTab: (activeStageTab: StageTabKey) => void;
  setForcedTourDropdown: (
    forcedTourDropdown: DashboardTourForcedDropdown,
  ) => void;
  setKeyboardShortcutConfig: (config: KeyboardShortcutConfigV2) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setCompareReviewOpen: (open: boolean) => void;
  setCompareReviewView: (view: CompareReviewView) => void;
  setComparePanOffset: (
    pan: ComparePanOffset | ((prev: ComparePanOffset) => ComparePanOffset),
  ) => void;
  setCompareOnionOpacity: (opacity: number) => void;
  setErgonomicMode: (mode: ErgonomicWorkflowMode) => void;
  setHideRegionBoxesActive: (active: boolean) => void;
  setEmptyPreviewTipIndex: (
    index: number | ((prev: number) => number),
  ) => void;
  setInlineEditorShortcutRequestKey: (key: string | null) => void;
  setHoldOriginalActive: (active: boolean) => void;
}

export const useUiShellStore = create<UiShellStore>()(
  devtools(
    (set) => ({
      mode: 'aio',
      subMode: 'auto',
      watermarkSubMode: 'apply',
      dewatermarkReturnMode: null,
      dewatermarkBeforeAio: false,
      processing: false,
      progress: 0,
      zoom: 1,
      viewMode: 'long_strip',
      activeStageTab: 'detectText',
      forcedTourDropdown: null,
      keyboardShortcutConfig: loadKeyboardShortcutConfig(),
      commandPaletteOpen: false,
      compareReviewOpen: false,
      compareReviewView: 'original',
      comparePanOffset: { x: 0, y: 0 },
      compareOnionOpacity: 0.5,
      ergonomicMode: 'translate',
      hideRegionBoxesActive: false,
      emptyPreviewTipIndex: 0,
      inlineEditorShortcutRequestKey: null,
      holdOriginalActive: false,
      aioReview: defaultReview,
      setAioReview: (patch) => set((state) => ({ aioReview: { ...state.aioReview, ...patch } })),

      setMode: (mode) => set((state) =>
        state.mode === 'watermark' && mode !== 'watermark'
          ? { mode, dewatermarkReturnMode: null }
          : { mode, aioReview: mode === 'aio' ? state.aioReview : defaultReview },
      ),
      setSubMode: (subMode) => set({ subMode }),
      setWatermarkSubMode: (watermarkSubMode) => set({ watermarkSubMode }),
      setDewatermarkReturnMode: (dewatermarkReturnMode) =>
        set({ dewatermarkReturnMode }),
      setDewatermarkBeforeAio: (dewatermarkBeforeAio) => set({ dewatermarkBeforeAio }),
      setProcessing: (processing) =>
        set((state) => ({
          processing:
            typeof processing === 'function'
              ? processing(state.processing)
              : processing,
        })),
      setProgress: (progress) =>
        set((state) => ({
          progress:
            typeof progress === 'function' ? progress(state.progress) : progress,
        })),
      setZoom: (zoom) =>
        set((state) => ({
          zoom: typeof zoom === 'function' ? zoom(state.zoom) : zoom,
        })),
      setViewMode: (viewMode) => set({ viewMode }),
      setActiveStageTab: (activeStageTab) =>
        set((state) =>
          state.activeStageTab === activeStageTab
            ? state
            : { activeStageTab },
        ),
      setForcedTourDropdown: (forcedTourDropdown) =>
        set({ forcedTourDropdown }),
      setKeyboardShortcutConfig: (keyboardShortcutConfig) =>
        set({ keyboardShortcutConfig }),
      setCommandPaletteOpen: (commandPaletteOpen) =>
        set({ commandPaletteOpen }),
      setCompareReviewOpen: (compareReviewOpen) => set({ compareReviewOpen }),
      setCompareReviewView: (compareReviewView) => set({ compareReviewView }),
      setComparePanOffset: (pan) =>
        set((state) => ({
          comparePanOffset:
            typeof pan === 'function' ? pan(state.comparePanOffset) : pan,
        })),
      setCompareOnionOpacity: (compareOnionOpacity) =>
        set({
          compareOnionOpacity: Math.max(0, Math.min(1, compareOnionOpacity)),
        }),
      setErgonomicMode: (ergonomicMode) => set({ ergonomicMode }),
      setHideRegionBoxesActive: (hideRegionBoxesActive) =>
        set({ hideRegionBoxesActive }),
      setEmptyPreviewTipIndex: (emptyPreviewTipIndex) =>
        set((state) => ({
          emptyPreviewTipIndex:
            typeof emptyPreviewTipIndex === 'function'
              ? emptyPreviewTipIndex(state.emptyPreviewTipIndex)
              : emptyPreviewTipIndex,
        })),
      setInlineEditorShortcutRequestKey: (inlineEditorShortcutRequestKey) =>
        set({ inlineEditorShortcutRequestKey }),
      setHoldOriginalActive: (holdOriginalActive) => set({ holdOriginalActive }),
    }),
    { name: 'ui-shell-store', enabled: import.meta.env.DEV },
  ),
);
