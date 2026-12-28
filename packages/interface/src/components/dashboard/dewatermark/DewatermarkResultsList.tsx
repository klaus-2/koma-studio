import { Download } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { ToolBtn } from '../../noir-panels/NoirPrimitives';
import type { DewatermarkResultEntry } from './dewatermarkTypes';
import {
  matchScorePercent,
  pageStatusLabelKey,
  type DewatermarkSkin,
} from './dewatermarkToolboxModel';

interface DewatermarkResultsListProps {
  variant: DewatermarkSkin;
  results: readonly DewatermarkResultEntry[];
  needsReviewCount: number;
  onDownload: (blob: Blob, filename: string) => void;
}

const NOIR_CHIP_TONE: Record<DewatermarkResultEntry['status'], string> = {
  cleaned: 'border-mint/40 text-mint',
  no_match: 'border-gold/45 text-gold',
  skipped: 'border-paper/25 text-paper/60',
};

export default function DewatermarkResultsList({
  variant,
  results,
  needsReviewCount,
  onDownload,
}: DewatermarkResultsListProps) {
  const { t } = useI18n();
  const noir = variant === 'noir';

  return (
    <div
      className={
        noir
          ? 'koma-noir-scrollbar flex flex-1 flex-col gap-2 overflow-y-auto p-3'
          : 'koma-wm-output__list'
      }
    >
      {needsReviewCount > 0 ? (
        <p
          role="status"
          className={
            noir
              ? 'font-mono text-[10.5px] text-gold'
              : 'px-1 text-[11px] text-amber-300'
          }
        >
          {t('dewatermark.results.needsReview', { count: needsReviewCount })}
        </p>
      ) : null}

      {results.map((entry) => {
        const scoreTitle = entry.matchScore === null
          ? t('dewatermark.alignment.manual')
          : t('dewatermark.pageStatus.score', { score: matchScorePercent(entry.matchScore) });
        const statusLabel = t(pageStatusLabelKey(entry.status));
        return (
          <div
            key={entry.sourceImageId}
            className={
              noir
                ? 'panel-cut-sm flex items-center gap-2.5 border border-paper/12 bg-ink/70 p-2'
                : 'koma-wm-output__item'
            }
          >
            <img
              src={entry.previewUrl}
              alt={entry.name}
              className={
                noir ? 'h-12 w-10 shrink-0 rounded object-cover' : 'koma-wm-output__thumb'
              }
            />
            <div className={noir ? 'min-w-0 flex-1 font-mono' : 'koma-wm-output__meta'}>
              <span
                className={
                  noir
                    ? 'block truncate text-[11px] font-semibold text-paper'
                    : 'truncate text-xs font-medium'
                }
              >
                {entry.name}
              </span>
              <span
                title={scoreTitle}
                className={
                  noir
                    ? `mt-0.5 inline-flex border px-1.5 py-0.5 text-[9.5px] uppercase tracking-wider ${NOIR_CHIP_TONE[entry.status]}`
                    : 'text-[10px] opacity-80'
                }
              >
                {statusLabel}
              </span>
            </div>
            {noir ? (
              <ToolBtn
                onClick={() => onDownload(entry.blob, entry.name)}
                ariaLabel={t('watermark.action.download')}
              >
                <Download size={12} />
              </ToolBtn>
            ) : (
              <button
                type="button"
                className="koma-btn koma-btn--sm"
                onClick={() => onDownload(entry.blob, entry.name)}
                aria-label={t('watermark.action.download')}
              >
                <Download size={12} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
