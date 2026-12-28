import { useCallback, useMemo, useRef, useState, type PointerEvent } from 'react';
import { Link2, Unlink2 } from 'lucide-react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { useI18n } from '@/i18n';
import { changePageLinks, hasPageResults } from '@/pages/dashboard/hooks/aio-page-links';
import { linkRange } from '@/pages/dashboard/lib/aio-page-links';
import { DIRECT_IMAGES_CHAPTER_ID, groupImagesIntoAioChapters } from '@/pages/dashboard/lib/aio-chapters';
import { useImageCollectionStore } from '@/pages/dashboard/stores/image-collection-store';
import { useExportStore } from '@/pages/dashboard/stores/export-store';
import type { LoadedImage } from '@/types/dashboard.types';

const DRAG_THRESHOLD = 5;

interface PageLinkRequest {
  images: LoadedImage[];
  unlink: boolean;
  reset: boolean;
}

export function usePageLinks(images: LoadedImage[], enabled: boolean) {
  const { t } = useI18n();
  const chapterGroups = useMemo(() => groupImagesIntoAioChapters(images), [images]);
  const hasChapters = chapterGroups.some((group) => group.id !== DIRECT_IMAGES_CHAPTER_ID);
  const imageIndexById = useMemo(() => new Map(images.map((image, index) => [image.id, index])), [images]);
  const nextIdByImage = useMemo(() => {
    const nextIds = new Map<string, string>();
    for (const chapter of chapterGroups) {
      for (const [index, image] of chapter.images.entries()) {
        const next = chapter.images[index + 1];
        if (next) nextIds.set(image.id, next.id);
      }
    }
    return nextIds;
  }, [chapterGroups]);
  const [request, setRequest] = useState<PageLinkRequest | null>(null);
  const [cut, setCut] = useState(0);
  const onLink = useCallback((startId: string, endId?: string): void => {
    const current = useImageCollectionStore.getState().images;
    const first = current.find((image) => image.id === startId);
    if (!enabled || !first) return;
    const range = endId === undefined ? [first] : linkRange(current, startId, endId);
    if (!range.length) return;
    const reset = hasPageResults(range);
    const unlink = endId === undefined;
    if (reset || (unlink && (first.linkedPages?.length ?? 0) > 2)) {
      setCut(0);
      setRequest({ images: range, unlink, reset });
      return;
    }
    void changePageLinks(range, t, unlink ? 0 : undefined);
  }, [enabled, t]);
  const parts = request?.unlink ? request.images[0]?.linkedPages : undefined;
  const label = t(request?.unlink ? 'dashboard.sidebar.unlinkPages' : 'dashboard.sidebar.linkPages');
  const close = () => setRequest(null);
  const dialog = request && (
    <KomaDialog open onClose={close} label={label}
      layerClassName="fixed inset-0 z-[200] grid place-items-center bg-black/60 p-4"
      modalClassName="w-full max-w-sm rounded-lg border border-white/20 bg-zinc-900 p-5 text-sm text-white shadow-xl">
      <h2 className="mb-3 font-semibold">{label}</h2>
      {request.reset && <p className="mb-3">{t('dashboard.sidebar.linkReset')}</p>}
      {parts && parts.length > 2 && (
        <select className="w-full rounded border border-white/30 bg-zinc-900 p-2" aria-label={label}
          value={cut} onChange={(event) => setCut(Number(event.target.value))}>
          <option value={0}>{t('dashboard.sidebar.unlinkAll')}</option>
          {parts.slice(1).map((page, i) => (
            <option key={page.id} value={i + 1}>{parts[i]?.file.name} | {page.file.name}</option>
          ))}
        </select>
      )}
      <div className="mt-5 flex justify-end gap-3">
        <button type="button" onClick={close}>{t('update.button.cancel')}</button>
        <button type="button" className="rounded bg-white px-3 py-2 text-zinc-950" onClick={() => {
          close();
          void changePageLinks(request.images, t, request.unlink ? cut : undefined);
        }}>{label}</button>
      </div>
    </KomaDialog>
  );
  return { onLink, dialog, imageIndexById, nextIdByImage, chapterGroups, hasChapters };
}

interface LinkPointer {
  pointerId: number;
  x: number;
  y: number;
}

interface PageLinkControlsProps {
  image: LoadedImage;
  nextId?: string;
  disabled: boolean;
  onLink: (startId: string, endId?: string) => void;
  className: string;
}

export function AioPageLinkControls({ image, nextId, disabled: processing, onLink, className }: PageLinkControlsProps) {
  const { t } = useI18n();
  const exporting = useExportStore((state) => state.aioExporting);
  const start = useRef<LinkPointer | null>(null);
  const dragged = useRef(false);
  const disabled = processing || exporting;
  if (!nextId && !image.linkedPages) return null;

  const trackDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const point = start.current;
    if (!point || point.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - point.x, event.clientY - point.y) >= DRAG_THRESHOLD) {
      dragged.current = true;
    }
  };

  const endDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (start.current?.pointerId !== event.pointerId) return;
    trackDrag(event);
    start.current = null;
    if (!dragged.current || disabled) return;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const endId = target?.closest<HTMLElement>('[data-aio-page-id]')?.dataset.aioPageId;
    if (endId && endId !== image.id) onLink(image.id, endId);
  };

  return (
    <div className="flex flex-col items-center [&>button:disabled]:opacity-30">
      {nextId && (
        <button type="button" data-aio-link className={`${className} touch-none cursor-grab active:cursor-grabbing`} disabled={disabled}
          title={t('dashboard.sidebar.linkHint')} aria-label={t('dashboard.sidebar.linkPages')}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary || disabled) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            start.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
            dragged.current = false;
          }}
          onPointerMove={trackDrag}
          onPointerUp={endDrag}
          onPointerCancel={() => { start.current = null; }}
          onLostPointerCapture={() => { start.current = null; }}
          onClick={(event) => {
            event.stopPropagation();
            if (event.detail === 0 || !dragged.current) onLink(image.id, nextId);
          }}>
          <Link2 size={14} />
        </button>
      )}
      {image.linkedPages && (
        <button type="button" data-aio-unlink className={className} disabled={disabled}
          title={t('dashboard.sidebar.unlinkPages')} aria-label={t('dashboard.sidebar.unlinkPages')}
          onClick={(event) => { event.stopPropagation(); onLink(image.id); }}>
          <Unlink2 size={14} />
        </button>
      )}
    </div>
  );
}
