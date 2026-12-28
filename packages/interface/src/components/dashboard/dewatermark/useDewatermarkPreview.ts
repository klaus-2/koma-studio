import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import { applyDewatermark } from './dewatermarkApi';
import type { DewatermarkApplySettings, DewatermarkPageStatus } from './dewatermarkTypes';

interface PreviewState {
  error: string | null;
  previewBusy: boolean;
  previewUrl: string | null;
  previewImageId: string | null;
  previewStatus: DewatermarkPageStatus | null;
  previewAbortRef: MutableRefObject<AbortController | null>;
  clearPreview: () => void;
}

export function useDewatermarkPreview(
  activeImage: WatermarkLoadedImage | null,
  templateId: string | null,
  settings: DewatermarkApplySettings | null,
  previewFailedMessage: string,
): PreviewState {
  const [pendingPreviews, setPendingPreviews] = useState(0);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const [previewStatus, setPreviewStatus] = useState<DewatermarkPageStatus | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clearPreview = useCallback(() => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
    setPreviewUrl(null);
    setPreviewImageId(null);
    setPreviewStatus(null);
    setError(null);
  }, []);

  const showPreview = useCallback((nextUrl: string, nextImageId: string, status: DewatermarkPageStatus) => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = nextUrl;
    setPreviewUrl(nextUrl);
    setPreviewImageId(nextImageId);
    setPreviewStatus(status);
  }, []);

  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    };
  }, []);

  const manualSkipped = Boolean(
    templateId && activeImage && settings && settings.alignment === 'manual' && !settings.anchors.length,
  );

  useEffect(() => {
    clearPreview();
    if (!templateId || !activeImage || !settings || manualSkipped) return;
    const timer = window.setTimeout(() => {
      void runPreview(activeImage, templateId, settings);
    }, 220);
    return () => {
      window.clearTimeout(timer);
      previewAbortRef.current?.abort();
    };

    async function runPreview(
      targetImage: WatermarkLoadedImage,
      activeTemplateId: string,
      applySettings: DewatermarkApplySettings,
    ): Promise<void> {
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      setPendingPreviews((count) => count + 1);
      try {
        const blob = await targetImage.file.toBlob();
        if (controller.signal.aborted) return;
        const applied = await applyDewatermark(
          { blob, name: targetImage.file.name },
          activeTemplateId,
          applySettings,
          'png',
          95,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        showPreview(URL.createObjectURL(applied.blob), targetImage.id, applied.status);
        setError(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : previewFailedMessage);
      } finally {
        setPendingPreviews((count) => Math.max(0, count - 1));
      }
    }
  }, [activeImage, clearPreview, manualSkipped, previewFailedMessage, settings, showPreview, templateId]);

  return {
    error,
    previewBusy: pendingPreviews > 0,
    previewUrl: manualSkipped ? null : previewUrl,
    previewImageId: manualSkipped && activeImage ? activeImage.id : previewImageId,
    previewStatus: manualSkipped ? 'skipped' : previewStatus,
    previewAbortRef,
    clearPreview,
  };
}
