import React, { type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useThemeStore } from '@koma/ui/stores/theme-store';
import { useUiShellStore } from '@/pages/dashboard/stores/ui-shell-store';
import './ContextMenu.css';
import { cn } from '../../utils/dashboard.utils';
import RenderTextPreviewContextMenu from './render-text-preview/RenderTextPreviewContextMenu';
import RenderTextPreviewContextMenuNoir from './noir/RenderTextPreviewContextMenuNoir';
import RenderRegionOverlayBox from './render-text-preview/RenderRegionOverlayBox';
import RenderRegionOverlayBoxNoir from './noir/RenderRegionOverlayBoxNoir';
import RenderRegionOverlayList from './render-text-preview/RenderRegionOverlayList';
import { RegionPickerMount } from './render-text-preview/RegionPickerMount';
import { PeekOriginalLayer } from './render-text-preview/PeekOriginalLayer';
import {
  handlePreviewCardKeyDown,
  RenderTextPreviewHeader,
  RenderTextPreviewHoverTooltip,
  RenderTextPreviewTypeDockPortal,
} from './render-text-preview/RenderTextPreviewChrome';
import {
  areRenderTextPreviewPropsEqual,
  EMPTY_MULTI_SELECTED_REGION_IDS,
  EMPTY_TYPOGRAPHY_FOLDERS,
  EMPTY_TYPOGRAPHY_PRESETS,
  type RenderTextPreviewInnerProps,
  type RenderTextPreviewSkin,
} from './render-text-preview/renderTextPreviewTypes';
import { useRenderTextPreviewController } from './render-text-preview/useRenderTextPreviewController';

export type { RenderTextPreviewInnerProps, RenderTextPreviewSkin };

function RenderTextPreviewInnerBase(props: RenderTextPreviewInnerProps): ReactElement {
  const storeFamily = useThemeStore((s) => s.family);
  const skin: RenderTextPreviewSkin = props.skinOverride ?? storeFamily;
  const isNoir = skin === 'noir';
  const ctrl = useRenderTextPreviewController(props);

  const {
    label, image, previewSrc, zoom, active, selectedRegionId, onCardSelect, onSelectRegion,
    editable, areaSelectionEnabled, fallbackStyle, availableRenderFonts, isCompactViewport,
    stageBadgeKey, stageBadgeLabel, canRewind, canForward, onRewind, onForward, historyHint,
    renderStageActive, onRequestRefineRegion,
    availableTypographyPresets = EMPTY_TYPOGRAPHY_PRESETS,
    availableTypographyFolders = EMPTY_TYPOGRAPHY_FOLDERS,
    onRequestApplyPresetById, onRequestConvertShapeRegion,
    manualHealingPending, textFillSwatches, translationNotesEnabled,
    multiSelectedRegionIds = EMPTY_MULTI_SELECTED_REGION_IDS,
    showRegionOverlays = true,
  } = props;

  const ContextMenuComponent = isNoir ? RenderTextPreviewContextMenuNoir : RenderTextPreviewContextMenu;
  const OverlayBoxComponent = isNoir ? RenderRegionOverlayBoxNoir : RenderRegionOverlayBox;

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-label={isNoir ? label : undefined}
        aria-pressed={active}
        onClick={onCardSelect}
        onKeyDown={(e) => handlePreviewCardKeyDown(e, skin, onCardSelect)}
        data-tour={active ? 'dashboard-active-preview-card' : undefined}
        className={
          isNoir
            ? cn('group/card relative flex flex-col gap-2 p-2 transition-all', active && 'z-10')
            : cn('koma-preview-card', active && 'koma-preview-card--active')
        }
        style={{ zoom }}
      >
        <RenderTextPreviewHeader
          skin={skin} label={label} active={active}
          stageBadgeKey={stageBadgeKey} stageBadgeLabel={stageBadgeLabel}
          canRewind={canRewind} canForward={canForward}
          onRewind={onRewind} onForward={onForward} historyHint={historyHint}
        />
        <div
          className={
            isNoir
              ? cn(
                'panel-cut relative overflow-hidden bg-ink transition-all',
                active
                  ? 'shadow-hard-crimson ring-1 ring-crimson/50'
                  : 'ring-1 ring-paper/8 group-hover/card:shadow-hard-paper',
              )
              : 'koma-preview-card__rotateWrap'
          }
          style={{ width: ctrl.canvasWrapW, height: ctrl.canvasWrapH }}
        >
          <div
            className={isNoir ? 'absolute' : 'koma-preview-card__canvasWrap'}
            style={{
              width: ctrl.imgElemW,
              position: isNoir ? undefined : 'absolute',
              left: (ctrl.canvasWrapW - ctrl.imgElemW) / 2,
              top: (ctrl.canvasWrapH - ctrl.imgElemH) / 2,
              transform: image.rotation ? `rotate(${image.rotation}deg)` : undefined,
            }}
          >
            <PeekOriginalLayer
              image={image} active={active} previewSrc={previewSrc}
              imgElemWidth={ctrl.imgElemW} variant={skin}
            />
            <canvas ref={ctrl.paintCanvasRef} className="koma-manual-paint-canvas" />
            <canvas ref={ctrl.wandMaskOverlayCanvasRef} className="koma-manual-mask-overlay" />
            <canvas
              ref={ctrl.healingMaskCanvasRef}
              className={cn(
                'koma-manual-mask-canvas',
                manualHealingPending && 'koma-manual-mask-canvas--busy',
              )}
            />
            <canvas ref={ctrl.renderCanvasRef} className="koma-render-canvas" />
            <div
              ref={ctrl.overlayRef}
              className={cn(
                isNoir ? 'koma-render-overlay absolute inset-0' : 'koma-render-overlay',
                editable && areaSelectionEnabled && 'koma-render-overlay--editable',
                ctrl.inlineEditor && 'koma-render-overlay--inline-editing',
              )}
              style={{
                cursor: ctrl.toolFlags.manualOverlayCursor,
                visibility: ctrl.peekOverlayHidden ? 'hidden' : undefined,
              }}
              onPointerDown={ctrl.pointer.handlePointerDown}
              onPointerMove={ctrl.pointer.handleOverlayPointerMove}
              onPointerUp={ctrl.pointer.handlePointerUp}
              onPointerEnter={ctrl.pointer.handleOverlayPointerEnter}
              onPointerCancel={ctrl.pointer.handleOverlayPointerCancel}
              onPointerLeave={ctrl.pointer.handleOverlayPointerLeave}
              onContextMenu={ctrl.pointer.handleRegionContextMenuDelegated}
              onDoubleClick={ctrl.pointer.handleRegionDoubleClickDelegated}
            >
              {showRegionOverlays && (
                <RenderRegionOverlayList
                  BoxComponent={OverlayBoxComponent}
                  regions={ctrl.regionModel.displayRegionsWithDefaults}
                  visibleRegionIdSet={ctrl.visibleRegionIdSet}
                  imageWidth={image.width} imageHeight={image.height}
                  renderStageActive={renderStageActive} fallbackStyle={fallbackStyle}
                  editable={editable} areaSelectionEnabled={areaSelectionEnabled}
                  selectedRegionId={selectedRegionId}
                  multiSelectedRegionIds={multiSelectedRegionIds}
                  interaction={ctrl.interaction}
                  removeRegionById={ctrl.contextMenuCtrl.removeRegionById}
                  marqueeImageId={image.id}
                  editorHandle={ctrl.inlineEditorHandle}
                />
              )}

              {showRegionOverlays && ctrl.toolFlags.showSegmentOverlay &&
                ctrl.selection.segmentOverlayBoxes.map(({ key, box }) => {
                  const [sx1, sy1, sx2, sy2] = box;
                  return (
                    <div
                      key={key}
                      className={
                        isNoir
                          ? 'koma-detect-seg-box absolute border border-dashed border-mint/60 bg-mint/5'
                          : 'koma-detect-seg-box'
                      }
                      style={{
                        left: `${(sx1 / image.width) * 100}%`,
                        top: `${(sy1 / image.height) * 100}%`,
                        width: `${((sx2 - sx1) / image.width) * 100}%`,
                        height: `${((sy2 - sy1) / image.height) * 100}%`,
                      }}
                    />
                  );
                })}
              {showRegionOverlays && ctrl.toolFlags.showSegmentOverlay && (
                <canvas ref={ctrl.segBrushCanvasRef} className="koma-segment-brush-canvas" />
              )}

              {showRegionOverlays && ctrl.selection.hoveredRegion && (
                <RenderTextPreviewHoverTooltip
                  skin={skin}
                  hoveredRegion={ctrl.selection.hoveredRegion}
                  imageWidth={image.width}
                  imageHeight={image.height}
                  translationNotesEnabled={translationNotesEnabled}
                  getTooltipContent={ctrl.contextMenuCtrl.getTooltipContent}
                />
              )}

              <ContextMenuComponent
                contextMenu={ctrl.contextMenu}
                targetRegion={ctrl.selection.contextMenuTargetRegion}
                editable={editable}
                contextSubmenu={ctrl.contextSubmenu}
                presetSearch={ctrl.presetSearch}
                presetFolderFilter={ctrl.presetFolderFilter}
                availableTypographyPresets={availableTypographyPresets}
                availableTypographyFolders={availableTypographyFolders}
                filteredTypographyPresets={ctrl.selection.filteredTypographyPresets}
                groupedTypographyPresets={ctrl.selection.groupedTypographyPresets}
                typographyFolderNameById={ctrl.selection.typographyFolderNameById}
                canApplyPreset={Boolean(onRequestApplyPresetById)}
                canConvertShape={Boolean(onRequestConvertShapeRegion)}
                onContextSubmenuChange={ctrl.setContextSubmenu}
                onPresetSearchChange={ctrl.setPresetSearch}
                onPresetFolderFilterChange={ctrl.setPresetFolderFilter}
                onCopyRecognized={ctrl.contextMenuCtrl.handleContextCopyRecognized}
                onCopyTranslated={ctrl.contextMenuCtrl.handleContextCopyTranslated}
                onEditRendered={ctrl.contextMenuCtrl.handleContextEditRendered}
                onMatchOriginal={renderStageActive && onRequestConvertShapeRegion
                  ? ctrl.contextMenuCtrl.handleContextMatchOriginal : undefined}
                onApplyPresetById={ctrl.contextMenuCtrl.handleContextApplyPresetById}
                onConvertShape={ctrl.contextMenuCtrl.handleContextConvertShape}
                onToggleRegionLock={ctrl.contextMenuCtrl.toggleRegionLockField}
                onRemoveRegion={ctrl.contextMenuCtrl.handleContextRemoveRegion}
              />

              <RegionPickerMount
                picker={ctrl.regionPicker} image={image}
                onSelectRegion={onSelectRegion} onClose={ctrl.closeRegionPicker}
              />

              {ctrl.selection.showRenderDock && ctrl.dockAnchor && ctrl.selection.selectedRegion && ctrl.typeDock.dockVisible && (
                <RenderTextPreviewTypeDockPortal
                  skin={skin}
                  overlayRef={ctrl.overlayRef} dockRef={ctrl.dockRef}
                  dockPointerDownRef={ctrl.dockPointerDownRef} dockAnchor={ctrl.dockAnchor}
                  isCompactViewport={isCompactViewport} selectedRegionId={selectedRegionId}
                  selectedRegion={ctrl.selection.selectedRegion}
                  selectedRegionStyle={ctrl.selection.selectedRegionStyle}
                  selectedRegionIsNoteOverlay={ctrl.selection.selectedRegionIsNoteOverlay}
                  dockExpanded={ctrl.dockExpanded} setDockExpanded={ctrl.setDockExpanded}
                  availableRenderFonts={availableRenderFonts} textFillSwatches={textFillSwatches}
                  onRequestRefineRegion={onRequestRefineRegion}
                  updateSelectedRegionStyle={ctrl.typeDock.updateSelectedRegionStyle}
                  updateSelectedRegionShapeKind={ctrl.typeDock.updateSelectedRegionShapeKind}
                  normalizeSelectedRegionShape={ctrl.typeDock.normalizeSelectedRegionShape}
                  adjustSelectedFontSize={ctrl.typeDock.adjustSelectedFontSize}
                  adjustSelectedRotation={ctrl.typeDock.adjustSelectedRotation}
                  nudgeSelectedRegion={ctrl.typeDock.nudgeSelectedRegion}
                  saveCurrentSelection={ctrl.inlineEditorCtrl.saveCurrentSelection}
                  clearPickerState={ctrl.inlineEditorCtrl.clearPickerState}
                  syncInlineEditorSelection={ctrl.inlineEditorCtrl.syncInlineEditorSelection}
                />
              )}

              {ctrl.draftBox && (
                <div
                  className={
                    isNoir
                      ? 'absolute border-2 border-dashed border-crimson bg-crimson/10'
                      : 'koma-render-box koma-render-box--draft'
                  }
                  style={{
                    left: `${(ctrl.draftBox[0] / image.width) * 100}%`,
                    top: `${(ctrl.draftBox[1] / image.height) * 100}%`,
                    width: `${((ctrl.draftBox[2] - ctrl.draftBox[0]) / image.width) * 100}%`,
                    height: `${((ctrl.draftBox[3] - ctrl.draftBox[1]) / image.height) * 100}%`,
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </div>
      {createPortal(<div ref={ctrl.brushCursorRef} className="koma-brush-cursor" />, document.body)}
    </>
  );
}

export const RenderTextPreviewInner = React.memo(
  RenderTextPreviewInnerBase,
  areRenderTextPreviewPropsEqual,
);

type RenderTextPreviewProps = Omit<RenderTextPreviewInnerProps, 'zoom'>;

// Zoom is a high-frequency store value: the wrapper is the single subscriber,
// so a Ctrl+wheel gesture re-renders each preview leaf without touching the
// stage section, the page or the layout that used to forward the prop.
export default function RenderTextPreview(props: RenderTextPreviewProps): ReactElement {
  const zoom = useUiShellStore((s) => s.zoom);
  return <RenderTextPreviewInner {...props} zoom={zoom} />;
}
