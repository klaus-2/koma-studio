import { FONT_SIZE_LIMIT } from '../../../utils/renderSizeDefaults';
import { useCallback, useEffect, useState } from 'react';
import type React from 'react';
import { getEffectiveCssRootZoom } from '@koma/ui/utils/applyUiScale';
import type { AioTextRegion, LoadedImage } from '../../../types/dashboard.types';
import type {
  TypographyShape,
  TypographyShapeKind,
} from '../../../typography/types';
import type { RenderTextStyle } from '../../../utils/renderText';
import {
  areDockAnchorsEqual,
  clamp,
  cloneRenderStyle,
  normalizeRegion,
  normalizeRenderRotation,
  rebuildRegionShapeForKind,
  resolveRegionShapeKind,
} from '../../../utils/dashboard.utils';
import { createDefaultTypographyShape } from '../../../typography/types';
import { buildInlineSelectionStylePatch } from '../../../utils/inlineEditor';
import type { RenderTextPreviewInlineEditorState } from './useRenderTextPreviewInlineEditor';

export interface RenderTextPreviewDockAnchor {
  x: number;
  y: number;
  placement: 'right' | 'left' | 'top' | 'bottom';
}

interface UseRenderTextPreviewTypeDockParams {
  showRenderDock: boolean;
  dockAnchor: RenderTextPreviewDockAnchor | null;
  setDockAnchor: React.Dispatch<
    React.SetStateAction<RenderTextPreviewDockAnchor | null>
  >;
  dockRef: React.RefObject<HTMLDivElement | null>;
  overlayRef: React.RefObject<HTMLDivElement | null>;
  dockSizeRevision: number;
  setDockSizeRevision: React.Dispatch<React.SetStateAction<number>>;
  dockExpanded: boolean;
  isCompactViewport: boolean;
  selectedRegion: AioTextRegion | null;
  selectedRegionId: string | null;
  selectedRegionStyle: RenderTextStyle;
  selectedRegionIsNoteOverlay: boolean;
  selectedInlineSelectionActive: boolean;
  inlineEditor: RenderTextPreviewInlineEditorState | null;
  image: LoadedImage;
  fallbackStyle: RenderTextStyle;
  savedSelectionRef: React.RefObject<{ start: number; end: number } | null>;
  restoreInlineEditorSelection: () => void;
  applyInlineEditorDraftStyle: (
    start: number,
    end: number,
    patch: Partial<RenderTextStyle>,
  ) => boolean;
  updateRegionStyle: (
    regionId: string,
    updater: (style: RenderTextStyle) => RenderTextStyle,
  ) => void;
  updateRegionTextStyleRanges: (
    regionId: string,
    start: number,
    end: number,
    patch: Partial<RenderTextStyle>,
  ) => void;
  updateRegions: (updater: (region: AioTextRegion) => AioTextRegion) => void;
  updateRegionBox: (regionId: string, nextBox: [number, number, number, number]) => void;
}

export const useRenderTextPreviewTypeDock = ({
  showRenderDock,
  dockAnchor,
  setDockAnchor,
  dockRef,
  overlayRef,
  dockSizeRevision,
  setDockSizeRevision,
  dockExpanded,
  isCompactViewport,
  selectedRegion,
  selectedRegionId,
  selectedRegionStyle,
  selectedRegionIsNoteOverlay,
  selectedInlineSelectionActive,
  inlineEditor,
  image,
  fallbackStyle,
  savedSelectionRef,
  restoreInlineEditorSelection,
  applyInlineEditorDraftStyle,
  updateRegionStyle,
  updateRegionTextStyleRanges,
  updateRegions,
  updateRegionBox,
}: UseRenderTextPreviewTypeDockParams) => {
  useEffect(() => {
    if (!showRenderDock || !dockAnchor) return;
    const node = dockRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    let lastWidth = node.offsetWidth;
    let lastHeight = node.offsetHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = node.offsetWidth;
      const nextHeight = node.offsetHeight;
      if (nextWidth === lastWidth && nextHeight === lastHeight) {
        return;
      }
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      setDockSizeRevision((value) => value + 1);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [dockAnchor, showRenderDock]);

  const [dockVisible, setDockVisible] = useState(true);

  useEffect(() => {
    if (!showRenderDock || !dockAnchor) return;
    const overlay = overlayRef.current;
    if (!overlay) return;

    const updateDockVisibility = () => {
      const rect = overlay.getBoundingClientRect();
      const cssZoom = getEffectiveCssRootZoom();
      const rectTop = rect.top / cssZoom;
      const rectBottom = rect.bottom / cssZoom;
      const viewportHeight = window.innerHeight / cssZoom;
      const dockHeight = dockRef.current?.offsetHeight ?? 120;
      const rawDockTop = rectTop + dockAnchor.y;
      const clampedDockTop =
        dockHeight < viewportHeight
          ? Math.max(8, Math.min(rawDockTop, viewportHeight - dockHeight - 8))
          : rawDockTop;
      const dockBottom = clampedDockTop + dockHeight;
      const dockInViewport = dockBottom > 0 && clampedDockTop < viewportHeight;
      const cardInViewport = rectTop < viewportHeight && rectBottom > 0;
      setDockVisible(dockInViewport && cardInViewport);
      if (dockRef.current) {
        dockRef.current.style.top = `${clampedDockTop}px`;
      }
    };

    let frameId: number | null = null;

    const applyDockFrame = () => {
      frameId = null;
      const node = dockRef.current;
      if (!node) return;
      const rect = overlay.getBoundingClientRect();
      const cssZoom = getEffectiveCssRootZoom();
      const rectLeft = rect.left / cssZoom;
      const rectTop = rect.top / cssZoom;
      const rectBottom = rect.bottom / cssZoom;
      const viewportHeight = window.innerHeight / cssZoom;
      const dockHeight = node.offsetHeight;
      const rawDockTop = rectTop + dockAnchor.y;
      const clampedDockTop =
        dockHeight < viewportHeight
          ? Math.max(8, Math.min(rawDockTop, viewportHeight - dockHeight - 8))
          : rawDockTop;
      node.style.left = `${rectLeft + dockAnchor.x}px`;
      node.style.top = `${clampedDockTop}px`;
      const dockBottom = clampedDockTop + dockHeight;
      const dockInViewport = dockBottom > 0 && clampedDockTop < viewportHeight;
      const cardInViewport = rectTop < viewportHeight && rectBottom > 0;
      setDockVisible(dockInViewport && cardInViewport);
    };

    const handleStageScroll = () => {
      if (frameId !== null) return;
      frameId = requestAnimationFrame(applyDockFrame);
    };

    const stageEl = overlay.closest('.koma-stage');
    if (stageEl) {
      stageEl.addEventListener('scroll', handleStageScroll, { passive: true });
      window.addEventListener('resize', handleStageScroll);
      updateDockVisibility();
    }
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      if (stageEl) stageEl.removeEventListener('scroll', handleStageScroll);
      window.removeEventListener('resize', handleStageScroll);
    };
  }, [showRenderDock, dockAnchor, dockSizeRevision]);

  const updateSelectedRegionStyle = useCallback(
    (updater: (style: RenderTextStyle) => RenderTextStyle) => {
      if (!selectedRegionId) return;

      const hasInlineSelection = selectedInlineSelectionActive
        && inlineEditor
        && selectedRegion
        && inlineEditor.regionId === selectedRegionId;

      const saved = savedSelectionRef.current;
      const hasSavedSelection = saved
        && saved.start !== saved.end
        && inlineEditor
        && selectedRegion
        && inlineEditor.regionId === selectedRegionId;

      if (hasInlineSelection || hasSavedSelection) {
        const selectionStart = hasInlineSelection
          ? inlineEditor.selectionStart
          : saved?.start ?? 0;
        const selectionEnd = hasInlineSelection
          ? inlineEditor.selectionEnd
          : saved?.end ?? 0;

        const selectionPatch = buildInlineSelectionStylePatch(
          selectedRegionStyle,
          updater,
        );
        if (selectionPatch) {
          if (
            inlineEditor.value !== inlineEditor.originalValue
            && applyInlineEditorDraftStyle(
              selectionStart,
              selectionEnd,
              selectionPatch,
            )
          ) {
            restoreInlineEditorSelection();
            return;
          }
          updateRegionTextStyleRanges(
            selectedRegionId,
            selectionStart,
            selectionEnd,
            selectionPatch,
          );
          restoreInlineEditorSelection();
          return;
        }
      }
      updateRegionStyle(selectedRegionId, updater);
    },
    [
      applyInlineEditorDraftStyle,
      inlineEditor,
      restoreInlineEditorSelection,
      selectedInlineSelectionActive,
      selectedRegion,
      selectedRegionId,
      selectedRegionStyle,
      updateRegionStyle,
      updateRegionTextStyleRanges,
    ],
  );

  const updateSelectedRegionShapeKind = useCallback(
    (kind: TypographyShapeKind) => {
      if (!selectedRegion || !selectedRegionId || selectedRegionIsNoteOverlay)
        return;
      const [x1, y1, x2, y2] = selectedRegion.bbox;
      updateRegions((region) =>
        region.id === selectedRegionId
          ? {
              ...region,
              shape: createDefaultTypographyShape(
                x2 - x1,
                y2 - y1,
                kind,
                'converted',
              ),
            }
          : region,
      );
    },
    [
      selectedRegion,
      selectedRegionId,
      selectedRegionIsNoteOverlay,
      updateRegions,
    ],
  );

  const normalizeSelectedRegionShape = useCallback(
    (
      options: {
        kind?: TypographyShapeKind;
        centerText?: boolean;
        source?: TypographyShape['source'];
      } = {},
    ) => {
      if (!selectedRegion || !selectedRegionId || selectedRegionIsNoteOverlay)
        return;
      const shapeKind = options.kind ?? resolveRegionShapeKind(selectedRegion);
      updateRegions((region) => {
        if (region.id !== selectedRegionId) return region;
        const nextRegion = rebuildRegionShapeForKind(
          region,
          shapeKind,
          options.source ?? 'converted',
        );
        if (options.centerText) {
          return {
            ...nextRegion,
            renderStyle: {
              ...cloneRenderStyle(nextRegion.renderStyle ?? fallbackStyle),
              alignment: 'center',
            },
          };
        }
        return nextRegion;
      });
    },
    [
      selectedRegion,
      selectedRegionId,
      selectedRegionIsNoteOverlay,
      updateRegions,
    ],
  );

  const adjustSelectedFontSize = useCallback(
    (delta: number) => {
      updateSelectedRegionStyle((style) => {
        const nextFontSize = clamp(Math.round(style.fontSize + delta), 8, FONT_SIZE_LIMIT);
        return {
          ...style,
          fontSize: nextFontSize,
          minFontSize: clamp(Math.round(style.minFontSize), 6, nextFontSize),
        };
      });
    },
    [updateSelectedRegionStyle],
  );

  const adjustSelectedRotation = useCallback(
    (deltaDegrees: number) => {
      updateSelectedRegionStyle((style) => ({
        ...style,
        rotation: normalizeRenderRotation((style.rotation || 0) + deltaDegrees),
      }));
    },
    [updateSelectedRegionStyle],
  );

  useEffect(() => {
    if (!showRenderDock || !selectedRegion) {
      setDockAnchor((current) => (current === null ? current : null));
      return;
    }
    const overlay = overlayRef.current;
    if (!overlay) {
      setDockAnchor((current) => (current === null ? current : null));
      return;
    }
    const width = overlay.clientWidth;
    const height = overlay.clientHeight;
    if (width <= 0 || height <= 0) {
      setDockAnchor((current) => (current === null ? current : null));
      return;
    }

    const margin = 8;
    const gap = 12;
    const estimatedDockWidth = isCompactViewport
      ? 272
      : dockExpanded
        ? 500
        : 430;
    const estimatedDockHeight = isCompactViewport
      ? dockExpanded
        ? 206
        : 148
      : dockExpanded
        ? 186
        : 114;
    const measuredDockWidth = dockRef.current?.offsetWidth ?? 0;
    const measuredDockHeight = dockRef.current?.offsetHeight ?? 0;
    const dockWidth =
      measuredDockWidth > 0 ? measuredDockWidth : estimatedDockWidth;
    const dockHeight =
      measuredDockHeight > 0 ? measuredDockHeight : estimatedDockHeight;

    const [x1, y1, x2, y2] = selectedRegion.bbox;
    const left = (x1 / image.width) * width;
    const right = (x2 / image.width) * width;
    const top = (y1 / image.height) * height;
    const bottom = (y2 / image.height) * height;
    const boxCenterX = (left + right) / 2;
    const boxCenterY = (top + bottom) / 2;

    const blockedRect = {
      left: left - gap,
      right: right + gap,
      top: top - gap,
      bottom: bottom + gap,
    };

    const minVisible = 14;

    const maxDockRightEdge = isCompactViewport
      ? width + dockWidth - minVisible
      : width;

    const isInsidePlacementEnvelope = (x: number, y: number): boolean =>
      x >= -dockWidth + minVisible &&
      y >= -dockHeight + minVisible &&
      x + dockWidth <= maxDockRightEdge &&
      y + dockHeight <= height + minVisible;

    const overlapsSelection = (x: number, y: number): boolean => {
      const dockLeft = x;
      const dockRight = x + dockWidth;
      const dockTop = y;
      const dockBottom = y + dockHeight;
      return !(
        dockRight <= blockedRect.left ||
        dockLeft >= blockedRect.right ||
        dockBottom <= blockedRect.top ||
        dockTop >= blockedRect.bottom
      );
    };

    const clampX = (x: number): number =>
      Math.max(-dockWidth + minVisible, Math.min(x, maxDockRightEdge - dockWidth));
    const clampY = (y: number): number =>
      Math.max(margin, Math.min(y, Math.max(margin, height - dockHeight)));

    const candidatePool: Array<{
      x: number;
      y: number;
      placement: 'right' | 'left' | 'top' | 'bottom';
    }> = [
      {
        placement: 'right',
        x: right + gap,
        y: boxCenterY - dockHeight / 2,
      },
      {
        placement: 'left',
        x: left - dockWidth - gap,
        y: boxCenterY - dockHeight / 2,
      },
      {
        placement: 'top',
        x: boxCenterX - dockWidth / 2,
        y: top - dockHeight - gap,
      },
      {
        placement: 'bottom',
        x: boxCenterX - dockWidth / 2,
        y: bottom + gap,
      },
    ];

    const orderedCandidates = isCompactViewport
      ? [candidatePool[3], candidatePool[2], candidatePool[0], candidatePool[1]]
      : [
          candidatePool[0],
          candidatePool[1],
          candidatePool[2],
          candidatePool[3],
        ];

    const safeCandidate = orderedCandidates.find(
      (candidate) =>
        candidate &&
        isInsidePlacementEnvelope(clampX(candidate.x), clampY(candidate.y)) &&
        !overlapsSelection(clampX(candidate.x), clampY(candidate.y)),
    );
    if (safeCandidate) {
      const nextAnchor = {
        x: clampX(safeCandidate.x),
        y: clampY(safeCandidate.y),
        placement: safeCandidate.placement,
      };
      setDockAnchor((current) =>
        areDockAnchorsEqual(current, nextAnchor) ? current : nextAnchor,
      );
      return;
    }

    const corners: Array<{
      x: number;
      y: number;
      placement: 'top' | 'bottom';
    }> = [
      { x: margin, y: margin, placement: 'top' },
      {
        x: Math.max(margin, Math.min(width - dockWidth - margin, maxDockRightEdge - dockWidth)),
        y: margin,
        placement: 'top',
      },
      {
        x: margin,
        y: Math.max(margin, height - dockHeight - margin),
        placement: 'bottom',
      },
      {
        x: Math.max(margin, Math.min(width - dockWidth - margin, maxDockRightEdge - dockWidth)),
        y: Math.max(margin, height - dockHeight - margin),
        placement: 'bottom',
      },
    ];
    const safeCorner = corners.find(
      (candidate) =>
        isInsidePlacementEnvelope(candidate.x, candidate.y) &&
        !overlapsSelection(candidate.x, candidate.y),
    );
    if (safeCorner) {
      setDockAnchor((current) =>
        areDockAnchorsEqual(current, safeCorner) ? current : safeCorner,
      );
      return;
    }

    const computeOverlapArea = (x: number, y: number): number => {
      const ix = Math.max(0, Math.min(x + dockWidth, blockedRect.right) - Math.max(x, blockedRect.left));
      const iy = Math.max(0, Math.min(y + dockHeight, blockedRect.bottom) - Math.max(y, blockedRect.top));
      return ix * iy;
    };

    const fallbackPool = [
      ...orderedCandidates
        .filter((c): c is NonNullable<typeof c> => Boolean(c))
        .map((c) => ({
          x: clampX(c.x),
          y: clampY(c.y),
          placement: c.placement,
        })),
      ...corners,
    ];

    let bestAnchor = fallbackPool[0] ?? { x: margin, y: margin, placement: 'bottom' as const };
    let bestInside = isInsidePlacementEnvelope(bestAnchor.x, bestAnchor.y);
    let bestOverlap = computeOverlapArea(bestAnchor.x, bestAnchor.y);

    for (const candidate of fallbackPool.slice(1)) {
      const inside = isInsidePlacementEnvelope(candidate.x, candidate.y);
      const overlap = computeOverlapArea(candidate.x, candidate.y);
      if ((inside && !bestInside) || (inside === bestInside && overlap < bestOverlap)) {
        bestAnchor = candidate;
        bestInside = inside;
        bestOverlap = overlap;
      }
    }

    setDockAnchor((current) =>
      areDockAnchorsEqual(current, bestAnchor) ? current : bestAnchor,
    );
  }, [
    dockExpanded,
    dockSizeRevision,
    image.height,
    image.width,
    isCompactViewport,
    selectedRegion,
    showRenderDock,
  ]);

  const nudgeSelectedRegion = useCallback(
    (direction: 'left' | 'right' | 'up' | 'down'): void => {
      const region = selectedRegion;
      if (!region || selectedRegionIsNoteOverlay) return;
      const stepX = Math.max(1, Math.round(image.width / 100));
      const stepY = Math.max(1, Math.round(image.height / 100));
      const [x1, y1, x2, y2] = region.bbox;
      const nextBox: [number, number, number, number] =
        direction === 'left'
          ? [x1 - stepX, y1, x2 - stepX, y2]
          : direction === 'right'
            ? [x1 + stepX, y1, x2 + stepX, y2]
            : direction === 'up'
              ? [x1, y1 - stepY, x2, y2 - stepY]
              : [x1, y1 + stepY, x2, y2 + stepY];
      updateRegionBox(
        region.id,
        normalizeRegion(nextBox[0], nextBox[1], nextBox[2], nextBox[3], image.width, image.height),
      );
    },
    [image.height, image.width, selectedRegion, selectedRegionIsNoteOverlay, updateRegionBox],
  );

  return {
    updateSelectedRegionStyle,
    updateSelectedRegionShapeKind,
    normalizeSelectedRegionShape,
    adjustSelectedFontSize,
    adjustSelectedRotation,
    nudgeSelectedRegion,
    dockVisible,
  };
};
