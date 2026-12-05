import { useEffect, useRef, type RefObject } from 'react';
import type { AioTextRegion } from '../../../types/dashboard.types';
import type { RenderTextStyle } from '../../../utils/renderText';
import { renderRegionsToCanvas, type usePresetPreviewOverride } from './canvasDrawing';
import type { useViewportCull } from './useViewportBand';

interface UseRenderPreviewCanvasEffectParams {
  renderCanvasRef: RefObject<HTMLCanvasElement | null>;
  imageId: string;
  imageWidth: number;
  imageHeight: number;
  canvasDrawRegions: readonly AioTextRegion[];
  viewportBand: ReturnType<typeof useViewportCull>;
  previewOverride: ReturnType<typeof usePresetPreviewOverride>;
  fallbackStyle: RenderTextStyle;
  fontRefreshToken: number;
  renderStageActive: boolean;
  skipRegionId: string | null;
}

export function useRenderPreviewCanvasEffect({
  renderCanvasRef,
  imageId,
  imageWidth,
  imageHeight,
  canvasDrawRegions,
  viewportBand,
  previewOverride,
  fallbackStyle,
  fontRefreshToken,
  renderStageActive,
  skipRegionId,
}: UseRenderPreviewCanvasEffectParams): void {
  const renderFrameRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const renderPreview = async (): Promise<void> => {
      const canvas = renderCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      await renderRegionsToCanvas(ctx, {
        imageId,
        imageWidth,
        imageHeight,
        regions: canvasDrawRegions,
        viewportBand,
        previewOverride,
        fallbackStyle,
        renderStageActive,
        skipRegionId,
        isCancelled: () => cancelled,
      });
    };

    if (renderFrameRef.current) {
      cancelAnimationFrame(renderFrameRef.current);
    }
    renderFrameRef.current = requestAnimationFrame(() => {
      renderFrameRef.current = 0;
      void renderPreview();
    });
    return () => {
      cancelled = true;
      if (renderFrameRef.current) {
        cancelAnimationFrame(renderFrameRef.current);
        renderFrameRef.current = 0;
      }
    };
  }, [
    renderCanvasRef,
    imageId,
    canvasDrawRegions,
    previewOverride,
    fallbackStyle,
    fontRefreshToken,
    imageHeight,
    imageWidth,
    viewportBand,
    skipRegionId,
    renderStageActive,
  ]);
}
