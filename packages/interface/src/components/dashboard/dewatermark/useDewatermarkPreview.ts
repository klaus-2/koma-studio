import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import { applyDewatermark } from './dewatermarkApi';
import type { DewatermarkApplySettings, DewatermarkPageStatus } from './dewatermarkTypes';

interface PreviewState {
  error: string | null;
  previewBusy: boolean;
  previewUrl: string | null;
  previewBlob: Blob | null;
  previewImageId: string | null;
  previewStatus: DewatermarkPageStatus | null;
  previewAbortRef: MutableRefObject<AbortController | null>;
  clearPreview: () => void;
}

interface PagePreview {
  blob: Blob;
  file: WatermarkLoadedImage['file'];
  imageId: string;
  status: DewatermarkPageStatus;
  settings: DewatermarkApplySettings;
  templateId: string;
}

function currentPreview(
  preview: PagePreview | null, image: WatermarkLoadedImage | null,
  templateId: string | null, settings: DewatermarkApplySettings | null,
): PagePreview | null {
  return preview && preview.file === image?.file && preview.imageId === image.id
    && preview.settings === settings && preview.templateId === templateId ? preview : null;
}

function usePreviewUrl(blob: Blob | undefined) {
  const [resource, setResource] = useState<{ blob: Blob; url: string } | null>(null);
  useEffect(() => {
    if (!blob) {
      setResource(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setResource({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return resource && resource.blob === blob ? resource.url : null;
}

export function useDewatermarkPreview(
  activeImage: WatermarkLoadedImage | null,
  templateId: string | null,
  settings: DewatermarkApplySettings | null,
  previewFailedMessage: string,
): PreviewState {
  const [pendingPreviews, setPendingPreviews] = useState(0);
  const [preview, setPreview] = useState<PagePreview | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clearPreview = useCallback(() => {
    setPreview(null);
    setError(null);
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
        setPreview({
          blob: applied.blob, status: applied.status, file: targetImage.file,
          imageId: targetImage.id, settings: applySettings, templateId: activeTemplateId,
        });
        setError(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : previewFailedMessage);
      } finally {
        setPendingPreviews((count) => Math.max(0, count - 1));
      }
    }
  }, [activeImage, clearPreview, manualSkipped, previewFailedMessage, settings, templateId]);

  const current = currentPreview(preview, activeImage, templateId, settings);
  const previewUrl = usePreviewUrl(current?.blob);

  return {
    error,
    previewBusy: pendingPreviews > 0,
    previewUrl,
    previewBlob: current?.blob ?? null,
    previewImageId: manualSkipped && activeImage ? activeImage.id : current?.imageId ?? null,
    previewStatus: manualSkipped ? 'skipped' : current?.status ?? null,
    previewAbortRef,
    clearPreview,
  };
}
