import { useMemo, useState } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { BookOpen, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  buildBookSpreads,
  type BookReadingDirection,
  type BookSpreadPage,
} from './bookSpreadModel';

export interface BookSpreadReaderModalProps {
  open: boolean;
  pages: readonly BookSpreadPage[];
  onClose: () => void;
}

export function BookSpreadReaderModalClassic({
  open,
  pages,
  onClose,
}: BookSpreadReaderModalProps) {
  const { t } = useI18n();
  const [direction, setDirection] = useState<BookReadingDirection>('rtl');
  const [isolateCover, setIsolateCover] = useState(true);
  const [showOriginal, setShowOriginal] = useState(false);
  const [spreadIndex, setSpreadIndex] = useState(0);

  const spreads = useMemo(
    () => buildBookSpreads(pages, { direction, isolateCover }),
    [pages, direction, isolateCover],
  );
  const clampedIndex = Math.max(0, Math.min(spreads.length - 1, spreadIndex));
  const activeSpread = spreads[clampedIndex];

  const renderSlot = (page: BookSpreadPage | null) => {
    if (!page) {
      return <div className="flex flex-1 items-center justify-center opacity-20">—</div>;
    }
    const src = showOriginal ? page.originalUrl : page.translatedUrl || page.originalUrl;
    return (
      <div className="flex flex-1 items-center justify-center overflow-hidden p-2">
        <img
          src={src}
          alt={page.label}
          className="max-h-full max-w-full object-contain"
          draggable={false}
        />
      </div>
    );
  };

  return (
    <KomaDialog
      open={open}
      onClose={onClose}
      layerClassName="koma-compare-backdrop"
      modalClassName="koma-compare-modal"
      label={t('dashboard.bookSpread.title')}
    >
      <div className="koma-compare-modal__header">
        <div className="koma-compare-modal__title">
          <BookOpen size={14} aria-hidden="true" />
          <span>{t('dashboard.bookSpread.title')}</span>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setDirection((d) => (d === 'rtl' ? 'ltr' : 'rtl'))}
            className="rounded border border-current/20 px-2 py-0.5"
          >
            {direction === 'rtl' ? t('dashboard.bookSpread.rtl') : t('dashboard.bookSpread.ltr')}
          </button>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={isolateCover}
              onChange={(e) => setIsolateCover(e.target.checked)}
            />
            <span>{t('dashboard.bookSpread.isolateCover')}</span>
          </label>
          <button
            type="button"
            onClick={() => setShowOriginal((v) => !v)}
            className="rounded border border-current/20 px-2 py-0.5"
          >
            {showOriginal
              ? t('dashboard.bookSpread.showOriginal')
              : t('dashboard.bookSpread.showTranslated')}
          </button>
        </div>
        <button
          type="button"
          className="koma-compare-modal__close"
          onClick={onClose}
          aria-label={t('dashboard.compareReview.close')}
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-stretch gap-2 p-3">
        {renderSlot(activeSpread?.left ?? null)}
        {renderSlot(activeSpread?.right ?? null)}
      </div>
      <div className="koma-compare-modal__footer flex items-center justify-between">
        <button
          type="button"
          disabled={clampedIndex <= 0}
          onClick={() => setSpreadIndex((i) => Math.max(0, i - 1))}
          className="flex items-center gap-1"
        >
          <ChevronLeft size={14} />
          <span>{t('dashboard.bookSpread.prev')}</span>
        </button>
        <span>
          {spreads.length > 0 ? `${clampedIndex + 1} / ${spreads.length}` : '0 / 0'}
        </span>
        <button
          type="button"
          disabled={clampedIndex >= spreads.length - 1}
          onClick={() => setSpreadIndex((i) => Math.min(spreads.length - 1, i + 1))}
          className="flex items-center gap-1"
        >
          <span>{t('dashboard.bookSpread.next')}</span>
          <ChevronRight size={14} />
        </button>
      </div>
    </KomaDialog>
  );
}
