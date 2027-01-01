import { useMemo, useRef, useState } from 'react';
import { useI18n } from '../../../i18n';
import type { RenderOverlayInteraction } from '../../../types/dashboard.types';
import type { RenderTextPreviewContextMenuState } from './RenderTextPreviewContextMenu';
import type { RenderTextPreviewDockAnchor } from './useRenderTextPreviewTypeDock';
import type { RenderTextPreviewInlineEditorState } from './useRenderTextPreviewInlineEditor';
import { useRenderTextPreviewToolFlags } from './useRenderTextPreviewToolFlags';
import { useRenderTextPreviewRegionModel } from './useRenderTextPreviewRegionModel';
import { useRenderTextPreviewManualCanvas } from './useRenderTextPreviewManualCanvas';
import { useRenderTextPreviewRegionOps } from './useRenderTextPreviewRegionOps';
import { useRenderTextPreviewInlineEditor } from './useRenderTextPreviewInlineEditor';
import { useRenderTextPreviewContextMenu } from './useRenderTextPreviewContextMenu';
import { useRenderTextPreviewPointer } from './useRenderTextPreviewPointer';
import { useRegionPickerState } from './RegionPickerMount';
import { useRenderTextPreviewSelection } from './useRenderTextPreviewSelection';
import { useRenderTextPreviewTypeDock } from './useRenderTextPreviewTypeDock';
import { useInlineEditorSpanSync } from './useInlineEditorSpanSync';
import { useInlineEditorHandle } from './inlineEditorHandle';
import { usePresetPreviewOverride } from './canvasDrawing';
import { useRenderPreviewCanvasEffect } from './useRenderPreviewCanvasEffect';
import { useOverlayVisibleSet, useViewportCull } from './useViewportBand';
import { useRenderTextPreviewCanvasRegions } from './useRenderTextPreviewCanvasRegions';
import { useRenderTextPreviewOverlayWheel } from './useRenderTextPreviewOverlayWheel';
import { usePeekOriginalOverlayHidden } from './PeekOriginalLayer';
import {
  EMPTY_MULTI_SELECTED_REGION_IDS,
  EMPTY_TYPOGRAPHY_FOLDERS,
  EMPTY_TYPOGRAPHY_PRESETS,
  type RenderTextPreviewInnerProps,
} from './renderTextPreviewTypes';

export function useRenderTextPreviewController(props: RenderTextPreviewInnerProps) {
  const {
    image, zoom, viewMode, active, regions, selectedRegionId,
    onCardSelect, onSelectRegion, onRegionsChange,
    editable, areaSelectionEnabled, allowRegionCreation = true,
    newRegionShapeKind, fallbackStyle, fontRefreshToken, isCompactViewport,
    stageBadgeKey, renderStageActive,
    availableTypographyPresets = EMPTY_TYPOGRAPHY_PRESETS,
    availableTypographyFolders = EMPTY_TYPOGRAPHY_FOLDERS,
    onRequestApplyPresetById, onRequestConvertShapeRegion,
    manualEditEnabled, enableManualImageTools = false, manualImageTool,
    manualPaintColor, manualBrushSize, manualBrushOpacity, manualBrushBlur,
    manualPaintLayerDataUrl, manualWandMaskDataUrl, manualHealingPending,
    segmentEditEnabled = false, segmentEditTool = 'select',
    segmentBrushSize = 28, segmentBrushDataUrl = null,
    onSegmentBrushChange, onManualPaintLayerChange, onManualWandMaskChange,
    onManualWandRequest, onManualHealingMaskCommit, translationNotesEnabled,
    inlineEditorRequestKey = null,
    multiSelectedRegionIds = EMPTY_MULTI_SELECTED_REGION_IDS,
    onMultiSelectToggle,
  } = props;

  const { t } = useI18n();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const renderCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportBand = useViewportCull({ canvasRef: renderCanvasRef, imageHeight: image.height, zoom });
  const paintCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wandMaskOverlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const healingMaskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wandMaskAnimationTimerRef = useRef<number | null>(null);
  const wandMaskSelectedRef = useRef<Uint8Array | null>(null);
  const segBrushCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const segBrushLastRef = useRef<{ x: number; y: number } | null>(null);
  const segBrushDataUrlRef = useRef<string | null>(null);
  const brushCursorRef = useRef<HTMLDivElement | null>(null);
  const lastHoveredRegionIdRef = useRef<string | null>(null);
  const manualInteractionRef = useRef<{ pointerId: number; tool: 'paint' | 'paint_eraser' | 'healing_brush'; lastX: number; lastY: number } | null>(null);
  const [interaction, setInteraction] = useState<RenderOverlayInteraction | null>(null);
  const [hoveredRegionId, setHoveredRegionId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<RenderTextPreviewContextMenuState | null>(null);
  const { picker: regionPicker, openRegionPicker, closeRegionPicker } = useRegionPickerState();
  const [contextSubmenu, setContextSubmenu] = useState<'presets' | null>(null);
  const [presetSearch, setPresetSearch] = useState('');
  const [presetFolderFilter, setPresetFolderFilter] = useState<string | null>(null);
  const [inlineEditor, setInlineEditor] = useState<RenderTextPreviewInlineEditorState | null>(null);
  const [dockExpanded, setDockExpanded] = useState(false);
  const [dockAnchor, setDockAnchor] = useState<RenderTextPreviewDockAnchor | null>(null);
  const inlineEditorContentEditableRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const dockPointerDownRef = useRef(false);
  const [dockSizeRevision, setDockSizeRevision] = useState(0);
  const savedSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const isPickerOpenRef = useRef(false);

  const imageMaxWidth = viewMode === 'paginated' ? 420 : 960;
  const isRotationSwapped = image.rotation === 90 || image.rotation === 270;
  const rotationScaleFactor = useMemo(
    () =>
      isRotationSwapped
        ? image.height > imageMaxWidth ? imageMaxWidth / image.height : 1
        : image.width > imageMaxWidth ? imageMaxWidth / image.width : 1,
    [isRotationSwapped, image.width, image.height, imageMaxWidth],
  );
  const imgElemW = image.width * rotationScaleFactor;
  const imgElemH = image.height * rotationScaleFactor;
  const canvasWrapW = isRotationSwapped ? imgElemH : imgElemW;
  const canvasWrapH = isRotationSwapped ? imgElemW : imgElemH;

  const toolFlags = useRenderTextPreviewToolFlags({
    manualEditEnabled, editable, areaSelectionEnabled, enableManualImageTools,
    stageBadgeKey, manualImageTool, segmentEditEnabled, segmentEditTool,
    segmentBrushSize, manualBrushSize, rotationScaleFactor, zoom, brushCursorRef,
  });

  const regionModel = useRenderTextPreviewRegionModel({
    regions, fallbackStyle, imageWidth: image.width, imageHeight: image.height,
    translationNotesEnabled, onRegionsChange,
  });

  const manualCanvas = useRenderTextPreviewManualCanvas({
    overlayRef, paintCanvasRef, healingMaskCanvasRef, wandMaskOverlayCanvasRef,
    segBrushCanvasRef, segBrushLastRef, segBrushDataUrlRef,
    wandMaskAnimationTimerRef, wandMaskSelectedRef, image,
    manualPaintLayerDataUrl, manualWandMaskDataUrl,
    onManualPaintLayerChange, onManualHealingMaskCommit,
    contextSubmenu, setPresetSearch, setPresetFolderFilter,
  });

  const regionOps = useRenderTextPreviewRegionOps({
    updateRegions: regionModel.updateRegions,
    getTranslationNoteOverlayParentId: regionModel.getTranslationNoteOverlayParentId,
    resolveTranslationNoteOverlayConfig: regionModel.resolveTranslationNoteOverlayConfig,
    fallbackStyle,
  });

  const inlineEditorCtrl = useRenderTextPreviewInlineEditor({
    inlineEditor, setInlineEditor, setContextMenu,
    inlineEditorContentEditableRef, savedSelectionRef, isPickerOpenRef, dockPointerDownRef,
    displayRegionsWithDefaults: regionModel.displayRegionsWithDefaults,
    fallbackStyle, editable, renderStageActive, areaSelectionEnabled,
    onSelectRegion, updateRegionText: regionOps.updateRegionText,
    updateRegions: regionModel.updateRegions,
    getTranslationNoteOverlayParentId: regionModel.getTranslationNoteOverlayParentId,
    resolveTranslationNoteOverlayConfig: regionModel.resolveTranslationNoteOverlayConfig,
  });

  const contextMenuCtrl = useRenderTextPreviewContextMenu({
    image,
    overlayRef, segBrushDataUrlRef, redrawSegBrushCanvas: manualCanvas.redrawSegBrushCanvas,
    segmentBrushDataUrl, contextMenu, setContextMenu, setContextSubmenu,
    setHoveredRegionId, setInlineEditor,
    displayRegionsWithDefaults: regionModel.displayRegionsWithDefaults,
    regionsWithDefaultsRef: regionModel.regionsWithDefaultsRef,
    editable, renderStageActive, areaSelectionEnabled, selectedRegionId,
    translationNotesEnabled, t, onCardSelect, onSelectRegion, onRegionsChange,
    onRequestApplyPresetById, onRequestConvertShapeRegion,
    openInlineEditorForRegion: inlineEditorCtrl.openInlineEditorForRegion,
    getTranslationNoteOverlayParentId: regionModel.getTranslationNoteOverlayParentId,
    updateRegions: regionModel.updateRegions,
  });

  const canvasDrawRegions = useRenderTextPreviewCanvasRegions({
    displayRegionsWithDefaults: regionModel.displayRegionsWithDefaults,
    interaction, inlineEditor, fallbackStyle,
  });

  const pointer = useRenderTextPreviewPointer({
    interaction, setInteraction, setContextMenu, setHoveredRegionId,
    paintCanvasRef, healingMaskCanvasRef, segBrushCanvasRef, segBrushLastRef,
    segBrushDataUrlRef, wandMaskSelectedRef, manualInteractionRef, lastHoveredRegionIdRef,
    regionsWithDefaultsRef: regionModel.regionsWithDefaultsRef, image,
    displayRegionsWithDefaults: regionModel.displayRegionsWithDefaults,
    regionsWithDefaultsById: regionModel.regionsWithDefaultsById,
    fallbackStyle, selectedRegionId, editable, areaSelectionEnabled,
    allowRegionCreation, renderStageActive, segmentEditEnabled, segmentEditTool,
    segmentBrushSize, activeManualImageTool: toolFlags.activeManualImageTool,
    manualHealingPending, isBrushCursorActive: toolFlags.isBrushCursorActive,
    manualBrushSize, manualPaintColor, manualBrushOpacity, manualBrushBlur,
    newRegionShapeKind, onCardSelect, onSelectRegion, onRegionsChange,
    onMultiSelectToggle, onOpenRegionPicker: openRegionPicker,
    onManualWandMaskChange, onManualWandRequest, onSegmentBrushChange,
    toImagePoint: manualCanvas.toImagePoint,
    drawSegBrushOnCanvas: manualCanvas.drawSegBrushOnCanvas,
    commitPaintLayer: manualCanvas.commitPaintLayer,
    commitHealingMask: manualCanvas.commitHealingMask,
    updateRegionBox: regionOps.updateRegionBox,
    setRegionSkew: regionOps.setRegionSkew,
    setRegionRotation: regionOps.setRegionRotation,
    updateRegionRotation: regionOps.updateRegionRotation,
    updateBrushCursor: toolFlags.updateBrushCursor,
    hideBrushCursor: toolFlags.hideBrushCursor,
    handleRegionContextMenu: contextMenuCtrl.handleRegionContextMenu,
    openInlineEditorForRegion: inlineEditorCtrl.openInlineEditorForRegion,
    closeInlineEditor: inlineEditorCtrl.closeInlineEditor,
  });

  const selection = useRenderTextPreviewSelection({
    selectedRegionId, hoveredRegionId, contextMenu, inlineEditor,
    displayRegionById: regionModel.displayRegionById,
    displayRegionsWithDefaults: regionModel.displayRegionsWithDefaults,
    fallbackStyle, availableTypographyPresets, availableTypographyFolders,
    presetSearch, presetFolderFilter, renderStageActive, active, editable,
    areaSelectionEnabled, inlineEditorRequestKey,
    inlineEditorDisplayScale: rotationScaleFactor, fontRefreshToken,
    openInlineEditorForRegion: inlineEditorCtrl.openInlineEditorForRegion,
  });

  const previewOverride = usePresetPreviewOverride(active ? (multiSelectedRegionIds[0] ?? selectedRegionId) : null, canvasDrawRegions, fallbackStyle, availableTypographyPresets);

  useInlineEditorSpanSync({
    inlineEditor, canvasSelection: selection.inlineEditorUsesCanvasSelection,
    isComposingRef: inlineEditorCtrl.isComposingRef,
    compositionStyleRevision: inlineEditorCtrl.compositionStyleRevision,
    contentEditableRef: inlineEditorContentEditableRef,
    displayRegionsWithDefaults: regionModel.displayRegionsWithDefaults,
    fallbackStyle, inlineEditorDisplayScale: rotationScaleFactor,
  });

  useRenderPreviewCanvasEffect({
    renderCanvasRef,
    imageId: image.id,
    imageWidth: image.width,
    imageHeight: image.height,
    canvasDrawRegions,
    viewportBand,
    previewOverride,
    fallbackStyle,
    fontRefreshToken,
    renderStageActive,
    skipRegionId: inlineEditor && !selection.inlineEditorUsesCanvasSelection ? inlineEditor.regionId : null,
  });

  const typeDock = useRenderTextPreviewTypeDock({
    showRenderDock: selection.showRenderDock, dockAnchor, setDockAnchor,
    dockRef, overlayRef, dockSizeRevision, setDockSizeRevision,
    dockExpanded, isCompactViewport, selectedRegion: selection.selectedRegion,
    selectedRegionId, selectedRegionStyle: selection.selectedRegionStyle,
    selectedRegionIsNoteOverlay: selection.selectedRegionIsNoteOverlay,
    selectedInlineSelectionActive: selection.selectedInlineSelectionActive,
    inlineEditor, image, fallbackStyle, savedSelectionRef,
    restoreInlineEditorSelection: inlineEditorCtrl.restoreInlineEditorSelection,
    applyInlineEditorDraftStyle: inlineEditorCtrl.applyInlineEditorDraftStyle,
    updateRegionStyle: regionOps.updateRegionStyle,
    updateRegionTextStyleRanges: regionOps.updateRegionTextStyleRanges,
    updateRegions: regionModel.updateRegions,
    updateRegionBox: regionOps.updateRegionBox,
  });

  const inlineEditorHandle = useInlineEditorHandle({
    inlineEditor,
    selection: {
      contentEditableStyle: selection.inlineEditorContentEditableStyle,
      lineBoxes: selection.inlineEditorLineBoxes,
      caretColor: selection.inlineEditorPaint.color,
      canvasSelection: selection.inlineEditorUsesCanvasSelection,
    },
    refs: { contentEditableRef: inlineEditorContentEditableRef, dockRef, dockPointerDownRef },
    actions: {
      onInput: inlineEditorCtrl.handleInlineEditorInput,
      syncSelection: inlineEditorCtrl.syncInlineEditorSelection,
      cancel: inlineEditorCtrl.cancelInlineEditor,
      save: inlineEditorCtrl.saveInlineEditor,
      toggleRegionStyle: typeDock.updateSelectedRegionStyle,
      setState: setInlineEditor,
      beginComposition: inlineEditorCtrl.beginComposition,
      endComposition: inlineEditorCtrl.endComposition,
      setSelection: inlineEditorCtrl.setInlineEditorSelection,
    },
  });

  const visibleRegionIdSet = useOverlayVisibleSet(regionModel.displayRegionsWithDefaults, viewportBand);

  useRenderTextPreviewOverlayWheel({
    overlayRef, editable, renderStageActive, areaSelectionEnabled,
    selectedRegionId, updateRegionRotation: regionOps.updateRegionRotation,
  });

  const draftBox = useMemo<[number, number, number, number] | null>(() => {
    if (!interaction || interaction.kind !== 'draw') return null;
    return [Math.min(interaction.startX, interaction.currentX), Math.min(interaction.startY, interaction.currentY), Math.max(interaction.startX, interaction.currentX), Math.max(interaction.startY, interaction.currentY)];
  }, [interaction]);

  const peekOverlayHidden = usePeekOriginalOverlayHidden(active);

  return {
    t, overlayRef, renderCanvasRef, paintCanvasRef, wandMaskOverlayCanvasRef,
    healingMaskCanvasRef, segBrushCanvasRef, brushCursorRef, dockRef, dockPointerDownRef,
    imgElemW, imgElemH, canvasWrapW, canvasWrapH,
    interaction, inlineEditor, contextMenu, contextSubmenu, setContextSubmenu,
    presetSearch, setPresetSearch, presetFolderFilter, setPresetFolderFilter,
    regionPicker, closeRegionPicker, dockExpanded, setDockExpanded, dockAnchor,
    toolFlags, regionModel, inlineEditorCtrl, contextMenuCtrl, pointer,
    selection, typeDock, inlineEditorHandle, visibleRegionIdSet, draftBox, peekOverlayHidden,
  };
}
