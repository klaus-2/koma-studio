import { useMemo, useState } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { BookOpen, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  buildBookSpreads,
  type BookReadingDirection,
  type BookSpreadPage,
} from './bookSpreadModel';
import type { BookSpreadReaderModalProps } from './BookSpreadReaderModalClassic';

export default function BookSpreadReaderModalNoir({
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
      return (
        <div className="flex flex-1 items-center justify-center border border-paper/10 bg-ink/60 font-mono text-xs text-paper/25">
          —
        </div>
      );
    }
    const src = showOriginal ? page.originalUrl : page.translatedUrl || page.originalUrl;
    return (
      <div className="flex flex-1 items-center justify-center overflow-hidden border border-paper/10 bg-ink/70 p-2">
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
      layerClassName="fixed inset-0 z-[150] flex flex-col bg-ink/90 backdrop-blur-md"
      modalClassName="glass panel-cut relative flex h-full w-full flex-col overflow-hidden"
      label={t('dashboard.bookSpread.title')}
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-paper/10 px-4 py-3 font-mono text-xs text-paper">
        <div className="flex items-center gap-2">
          <BookOpen size={15} className="text-crimson" aria-hidden="true" />
          <strong className="font-display text-sm uppercase tracking-wider">
            {t('dashboard.bookSpread.title')}
          </strong>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setDirection((d) => (d === 'rtl' ? 'ltr' : 'rtl'))}
            className="panel-cut-sm border border-paper/15 px-2.5 py-1 hover:border-paper/35"
          >
            {direction === 'rtl' ? t('dashboard.bookSpread.rtl') : t('dashboard.bookSpread.ltr')}
          </button>
          <label className="flex items-center gap-1.5 text-[11px] text-paper/75">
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
            className="panel-cut-sm border border-crimson/40 bg-crimson/15 px-2.5 py-1 text-crimson"
          >
            {showOriginal
              ? t('dashboard.bookSpread.showOriginal')
              : t('dashboard.bookSpread.showTranslated')}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('dashboard.compareReview.close')}
            className="panel-cut-sm grid size-7 place-items-center text-paper/50 hover:bg-crimson hover:text-ink"
          >
            <X size={14} />
          </button>
        </div>
      </header>
      <div className="koma-noir-scrollbar flex min-h-0 flex-1 items-stretch gap-3 overflow-auto p-3">
        {renderSlot(activeSpread?.left ?? null)}
        {renderSlot(activeSpread?.right ?? null)}
      </div>
      <footer className="flex items-center justify-between border-t border-paper/10 px-4 py-2 font-mono text-xs text-paper/70">
        <button
          type="button"
          disabled={clampedIndex <= 0}
          onClick={() => setSpreadIndex((i) => Math.max(0, i - 1))}
          className="flex items-center gap-1 disabled:opacity-35"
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
          className="flex items-center gap-1 disabled:opacity-35"
        >
          <span>{t('dashboard.bookSpread.next')}</span>
          <ChevronRight size={14} />
        </button>
      </footer>
    </KomaDialog>
  );
}
