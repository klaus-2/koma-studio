import { lazy, type LazyExoticComponent, type ReactNode } from 'react';
import { ensureDirectPageUrl } from '../../hooks/image-collection';
import type { AioReview } from '../../stores/ui-shell-store';

import CompareReviewStageButton from './CompareReviewStageButton';
import PageClipboardActions from './PageClipboardActions';
import { EMPTY_REGIONS } from '../../../../utils/dashboardRenderUtils';

import type { EMPTY_REGION_MAP } from '../../../../utils/regionMapGating';
import type { AioPipelineSnapshotKey } from '../../../../types/dashboard.types';
import type { TypographyShapeKind } from '../../../../typography/types';
import type { listTextFillSwatches } from '../../../../utils/textFillPicker';
import type { useAioPipelineStore } from '../../stores/aio-pipeline-store';
import type { useRegionEditorStore } from '../../stores/region-editor-store';
import type { useManualToolsStore } from '../../stores/manual-tools-store';
import type { DashboardStageSectionProps } from './stageSectionProps';

const AioChapterPage = lazy(() => import('./AioChapterPage'));

type AioPipelineState = ReturnType<typeof useAioPipelineStore.getState>;
type RegionEditorState = ReturnType<typeof useRegionEditorStore.getState>;
type ManualToolsState = ReturnType<typeof useManualToolsStore.getState>;
type AioImageSnapshotMeta = ReturnType<DashboardStageSectionProps['getAioImageSnapshotMeta']>;
type TextFillSwatches = ReturnType<typeof listTextFillSwatches>;

export interface AioStageItemDeps {
  review: AioReview;
  RenderTextPreview: LazyExoticComponent<
    typeof import('../../../../components/dashboard/RenderTextPreview')['default']
  >;
  TextDetectionPreview: LazyExoticComponent<
    typeof import('../../../../components/dashboard/TextDetectionPreview')['default']
  >;
  subMode: DashboardStageSectionProps['subMode'];
  areaSelectionToolActive: boolean;
  aioAiBakedImageIds?: AioPipelineState['aioAiBakedImageIds'];
  manualImageBrushBlur: ManualToolsState['manualImageBrushBlur'];
  manualImageBrushOpacity: ManualToolsState['manualImageBrushOpacity'];
  manualImageBrushSize: ManualToolsState['manualImageBrushSize'];
  manualImagePaintColor: ManualToolsState['manualImagePaintColor'];
  manualImageTool: ManualToolsState['manualImageTool'];
  getPreviewSrc: DashboardStageSectionProps['getPreviewSrc'];
  viewMode: DashboardStageSectionProps['viewMode'];
  resolvedActiveId: DashboardStageSectionProps['resolvedActiveId'];
  aioDetectionsByImage: RegionEditorState['aioDetectionsByImage'] | typeof EMPTY_REGION_MAP;
  aioSelectedRegionByImage: RegionEditorState['aioSelectedRegionByImage'] | typeof EMPTY_REGION_MAP;
  setActiveId: DashboardStageSectionProps['setActiveId'];
  selectAioRegionForImage: DashboardStageSectionProps['selectAioRegionForImage'];
  updateAioRegionsForImage: DashboardStageSectionProps['updateAioRegionsForImage'];
  resolvedAioAreaSelectionShapeKind: TypographyShapeKind;
  renderDefaultStyle: RegionEditorState['renderDefaultStyle'];
  renderFontRefreshToken: DashboardStageSectionProps['renderFontRefreshToken'];
  availableRenderFonts: DashboardStageSectionProps['availableRenderFonts'];
  isCompactViewport: DashboardStageSectionProps['isCompactViewport'];
  rewindAioPipelineForImage: DashboardStageSectionProps['rewindAioPipelineForImage'];
  forwardAioPipelineForImage: DashboardStageSectionProps['forwardAioPipelineForImage'];
  refineActiveTypographerShape: DashboardStageSectionProps['refineActiveTypographerShape'];
  applyAutoDetectedShapeToActiveRegion: DashboardStageSectionProps['applyAutoDetectedShapeToActiveRegion'];
  typographyPresetList: RegionEditorState['typographyPresetState']['presets'];
  typographyFolderList: RegionEditorState['typographyPresetState']['folders'];
  applyTypographyPresetToRegionById: DashboardStageSectionProps['applyTypographyPresetToRegionById'];
  applyAutoDetectedShapeToRegionById: DashboardStageSectionProps['applyAutoDetectedShapeToRegionById'];
  convertRegionShapeById: DashboardStageSectionProps['convertRegionShapeById'];
  getAioManualImageEditState: DashboardStageSectionProps['getAioManualImageEditState'];
  patchAioManualImageEditState: DashboardStageSectionProps['patchAioManualImageEditState'];
  aioManualHealingBusyByImage: ManualToolsState['aioManualHealingBusyByImage'];
  textFillSwatches: TextFillSwatches;
  segmentEditTool: ManualToolsState['segmentEditTool'];
  segmentBrushSize: ManualToolsState['segmentBrushSize'];
  inlineEditorShortcutRequestKey: DashboardStageSectionProps['inlineEditorShortcutRequestKey'];
  runAioMagicWandForImage: DashboardStageSectionProps['runAioMagicWandForImage'];
  applyAioHealingMaskForImage: DashboardStageSectionProps['applyAioHealingMaskForImage'];
  translationNotesEnabled: boolean;
}

export function renderAioStageItemBody(
  {
    RenderTextPreview,
    TextDetectionPreview,
    review,
    subMode,
    areaSelectionToolActive,
    aioAiBakedImageIds,
    manualImageBrushBlur,
    manualImageBrushOpacity,
    manualImageBrushSize,
    manualImagePaintColor,
    manualImageTool,
    getPreviewSrc,
    viewMode,
    resolvedActiveId,
    aioDetectionsByImage,
    aioSelectedRegionByImage,
    setActiveId,
    selectAioRegionForImage,
    updateAioRegionsForImage,
    resolvedAioAreaSelectionShapeKind,
    renderDefaultStyle,
    renderFontRefreshToken,
    availableRenderFonts,
    isCompactViewport,
    rewindAioPipelineForImage,
    forwardAioPipelineForImage,
    refineActiveTypographerShape,
    applyAutoDetectedShapeToActiveRegion,
    typographyPresetList,
    typographyFolderList,
    applyTypographyPresetToRegionById,
    applyAutoDetectedShapeToRegionById,
    convertRegionShapeById,
    getAioManualImageEditState,
    patchAioManualImageEditState,
    aioManualHealingBusyByImage,
    textFillSwatches,
    segmentEditTool,
    segmentBrushSize,
    inlineEditorShortcutRequestKey,
    runAioMagicWandForImage,
    applyAioHealingMaskForImage,
    translationNotesEnabled,
  }: AioStageItemDeps,
  img: DashboardStageSectionProps['images'][number],
  index: number,
  imageHistoryMeta: AioImageSnapshotMeta,
  imageStageKey: AioPipelineSnapshotKey,
  imageStageBadgeLabel: string,
  imageHistoryHint: string | null,
): ReactNode {
  const original = review.layer === 'original';
  const translated = review.layer === 'translated';
  const imageAllowsAreaSelection =
    translated && subMode === 'manual' &&
    areaSelectionToolActive &&
    (imageStageKey === 'detectText' || imageStageKey === 'render');
  const imageAllowsSegmentBrush =
    subMode === 'manual' && imageStageKey === 'segmentText';
  const isAioAiBaked = Boolean(aioAiBakedImageIds?.[img.id]);
  const previewSrc = original ? ensureDirectPageUrl(img) || img.thumbnailUrl : getPreviewSrc(img);
  const regions = isAioAiBaked ? EMPTY_REGIONS : aioDetectionsByImage[img.id] ?? EMPTY_REGIONS;
  const manual = getAioManualImageEditState(img.id);
  const renderText = translated && imageStageKey === 'render' && !isAioAiBaked;
  if (review.chapter) {
    return (
      <AioChapterPage image={img} index={index} src={previewSrc} paint={original ? null : manual.paintLayerDataUrl}
        regions={renderText ? regions : EMPTY_REGIONS} fallbackStyle={renderDefaultStyle}
        fontRefreshToken={renderFontRefreshToken} translationNotesEnabled={translationNotesEnabled}
        onSelect={() => setActiveId(img.id)} />
    );
  }
  const canRetouch = !original && (imageStageKey === 'render' || imageStageKey === 'cleanImage');
  const healing = canRetouch && manualImageTool === 'healing_brush';
  const editable = !original && (subMode === 'manual' || healing);
  if (isAioAiBaked || canRetouch || original) {
    return (
      <div className="koma-compare-host">
        <div className="koma-compare-host__actions">
          <CompareReviewStageButton imageId={img.id} />
          <PageClipboardActions imageId={img.id} />
        </div>
        <RenderTextPreview
          key={`${img.id}-snapshot-${imageHistoryMeta.index}`}
          label={`#${index + 1} — ${img.file.name}`}
          image={img}
          previewSrc={previewSrc || ''}
          viewMode={viewMode}
          active={resolvedActiveId === img.id}
          regions={translated ? regions : EMPTY_REGIONS}
          showRegionOverlays={translated && !healing}
          selectedRegionId={translated && !healing ? aioSelectedRegionByImage[img.id] ?? null : null}
          onCardSelect={() => setActiveId(img.id)}
          onSelectRegion={(regionId) =>
            selectAioRegionForImage(img.id, regionId)
          }
          onRegionsChange={(nextRegions, selectedRegionIdOverride) =>
            updateAioRegionsForImage(
              img.id,
              nextRegions,
              selectedRegionIdOverride,
            )
          }
          editable={editable}
          areaSelectionEnabled={imageAllowsAreaSelection}
          newRegionShapeKind={resolvedAioAreaSelectionShapeKind}
          fallbackStyle={renderDefaultStyle}
          fontRefreshToken={renderFontRefreshToken}
          availableRenderFonts={availableRenderFonts}
          isCompactViewport={isCompactViewport}
          stageBadgeKey={imageStageKey}
          stageBadgeLabel={imageStageBadgeLabel}
          canRewind={imageHistoryMeta.canRewind}
          canForward={imageHistoryMeta.canForward}
          onRewind={() => rewindAioPipelineForImage(img.id)}
          onForward={() => forwardAioPipelineForImage(img.id)}
          historyHint={imageHistoryHint}
          renderStageActive={renderText}
          onRequestRefineRegion={() => void refineActiveTypographerShape()}
          onRequestAutoShapeRegion={applyAutoDetectedShapeToActiveRegion}
          availableTypographyPresets={typographyPresetList}
          availableTypographyFolders={typographyFolderList}
          onRequestApplyPresetById={(regionId, presetId) =>
            applyTypographyPresetToRegionById(img.id, regionId, presetId)
          }
          onRequestConvertShapeRegion={(regionId, kind) => {
            if (kind === 'auto') {
              applyAutoDetectedShapeToRegionById(img.id, regionId);
              return;
            }
            convertRegionShapeById(img.id, regionId, kind);
          }}
          manualEditEnabled={canRetouch && editable}
          enableManualImageTools={canRetouch}
          manualImageTool={canRetouch ? manualImageTool : 'none'}
          manualPaintColor={manualImagePaintColor}
          manualBrushSize={manualImageBrushSize}
          manualBrushOpacity={manualImageBrushOpacity}
          manualBrushBlur={manualImageBrushBlur}
          manualPaintLayerDataUrl={original ? null : manual.paintLayerDataUrl}
          manualWandMaskDataUrl={original ? null : manual.wandMaskDataUrl}
          manualHealingPending={Boolean(aioManualHealingBusyByImage[img.id])}
          textFillSwatches={textFillSwatches}
          segmentEditEnabled={imageAllowsSegmentBrush}
          segmentEditTool={segmentEditTool}
          segmentBrushSize={segmentBrushSize}
          segmentBrushDataUrl={manual.segmentBrushDataUrl}
          onSegmentBrushChange={(segmentBrushDataUrl) => patchAioManualImageEditState(img.id, { segmentBrushDataUrl })}
          inlineEditorRequestKey={translated && !healing ? inlineEditorShortcutRequestKey : null}
          onManualPaintLayerChange={(nextLayer) => {
            patchAioManualImageEditState(img.id, {
              paintLayerDataUrl: nextLayer,
            });
          }}
          onManualWandMaskChange={(nextMask) => {
            patchAioManualImageEditState(img.id, {
              wandMaskDataUrl: nextMask,
            });
          }}
          onManualWandRequest={(left, top) => runAioMagicWandForImage(img.id, left, top)}
          onManualHealingMaskCommit={(mask) => applyAioHealingMaskForImage(img.id, mask)}
          translationNotesEnabled={translationNotesEnabled}
        />
      </div>
    );
  }

  return (
    <TextDetectionPreview
      key={`${img.id}-snapshot-${imageHistoryMeta.index}`}
      label={`#${index + 1} — ${img.file.name}`}
      image={img}
      previewSrc={previewSrc || ''}
      viewMode={viewMode}
      active={resolvedActiveId === img.id}
      regions={aioDetectionsByImage[img.id] ?? EMPTY_REGIONS}
      selectedRegionId={aioSelectedRegionByImage[img.id] ?? null}
      onCardSelect={() => setActiveId(img.id)}
      onSelectRegion={(regionId) =>
        selectAioRegionForImage(img.id, regionId)
      }
      onRegionsChange={(nextRegions, selectedRegionIdOverride) =>
        updateAioRegionsForImage(
          img.id,
          nextRegions,
          selectedRegionIdOverride,
        )
      }
      editable={subMode === 'manual'}
      selectionEnabled={imageAllowsAreaSelection}
      creationEnabled={imageAllowsAreaSelection}
      newRegionShapeKind={resolvedAioAreaSelectionShapeKind}
      segmentEditEnabled={imageAllowsSegmentBrush}
      segmentEditTool={segmentEditTool}
      segmentBrushSize={segmentBrushSize}
      segmentBrushDataUrl={manual.segmentBrushDataUrl}
      onSegmentBrushChange={(segmentBrushDataUrl) => patchAioManualImageEditState(img.id, { segmentBrushDataUrl })}
      stageBadgeKey={imageStageKey}
      stageBadgeLabel={imageStageBadgeLabel}
      canRewind={imageHistoryMeta.canRewind}
      canForward={imageHistoryMeta.canForward}
      onRewind={() => rewindAioPipelineForImage(img.id)}
      onForward={() => forwardAioPipelineForImage(img.id)}
      historyHint={imageHistoryHint}
      translationNotesEnabled={translationNotesEnabled}
    />
  );
}
