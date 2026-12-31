import { Check, CircleAlert, CircleSlash, SquareDashed } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { cn } from '../../../lib/utils';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import type { DewatermarkPageStatus, DewatermarkRoi, DewatermarkStripSelection } from './dewatermarkTypes';
import {
  useDewatermarkStripSelect,
  type DewatermarkStripPage,
  type DewatermarkStripSelect,
} from './useDewatermarkStripSelect';

interface DewatermarkThumbStripProps {
  images: WatermarkLoadedImage[];
  activeImageId: string;
  selectedSampleIdSet: ReadonlySet<string>;
  batchIncludedIdSet: ReadonlySet<string>;
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>;
  statusByImageId: Readonly<Record<string, DewatermarkPageStatus>>;
  skippedSampleIds: readonly string[];
  stripSelection: DewatermarkStripSelection;
  onSelectImage: (imageId: string) => void;
  onToggleSample: ((imageId: string) => void) | undefined;
  onSelectSampleRange: ((fromId: string, toId: string, included: boolean) => void) | undefined;
  onToggleBatchIncluded: ((imageId: string) => void) | undefined;
  onSelectBatchRange: ((fromId: string, toId: string, included: boolean) => void) | undefined;
  variant: 'classic' | 'noir';
}

interface ThumbItemProps {
  item: WatermarkLoadedImage;
  index: number;
  isActive: boolean;
  isSkippedSample: boolean;
  selectedSampleIdSet: ReadonlySet<string>;
  batchIncludedIdSet: ReadonlySet<string>;
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>;
  statusByImageId: Readonly<Record<string, DewatermarkPageStatus>>;
  tickMode: 'hidden' | 'samples' | 'batch';
  select: DewatermarkStripSelect;
  variant: 'classic' | 'noir';
}

const STATUS_ICON: Record<DewatermarkPageStatus, typeof Check> = {
  cleaned: Check,
  no_match: CircleAlert,
  skipped: CircleSlash,
};

const NOIR_STATUS_TONE: Record<DewatermarkPageStatus, string> = {
  cleaned: 'text-mint',
  no_match: 'text-gold',
  skipped: 'text-paper/50',
};

function DewatermarkThumbStatus({ status, isNoir }: { status: DewatermarkPageStatus; isNoir: boolean }) {
  const { t } = useI18n();
  const Icon = STATUS_ICON[status];
  const label =
    status === 'cleaned'
      ? t('dewatermark.compare.cleaned')
      : status === 'no_match'
        ? t('dewatermark.pageStatus.noMatch')
        : t('dewatermark.pageStatus.skipped');
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-status={status}
      className={
        isNoir
          ? `absolute bottom-8 right-1.5 inline-flex bg-ink/90 ${NOIR_STATUS_TONE[status]}`
          : `koma-dw-thumb__status koma-dw-thumb__status--${status}`
      }
    >
      <Icon size={10} aria-hidden="true" />
    </span>
  );
}

function DewatermarkThumbOverlays({
  boxCount,
  isSkippedSample,
  isSuggested,
  isNoir,
}: {
  boxCount: number;
  isSkippedSample: boolean;
  isSuggested: boolean;
  isNoir: boolean;
}) {
  const { t } = useI18n();
  const skippedTitle = t('dewatermark.pageStatus.sampleSkipped');
  const suggestedTitle = t('dewatermark.qwen.suggested');
  const boxCls = isNoir
    ? 'absolute right-1.5 top-1.5 min-w-4 border border-crimson/60 bg-ink/90 px-1 text-center font-mono text-[9px] leading-4 text-crimson'
    : 'koma-dw-thumb__boxes';
  const skipCls = isNoir
    ? 'absolute left-1.5 top-1.5 inline-flex bg-ink/90 text-gold'
    : 'koma-dw-thumb__sample-skipped';
  const suggestedCls = isNoir
    ? 'absolute bottom-8 left-1.5 inline-flex bg-ink/90 text-azure'
    : 'koma-dw-thumb__suggested';

  return (
    <>
      {boxCount > 0 ? <span className={boxCls}>{boxCount}</span> : null}
      {isSkippedSample ? (
        <span role="img" aria-label={skippedTitle} title={skippedTitle} data-sample-skipped="true" className={skipCls}>
          <SquareDashed size={11} aria-hidden="true" />
        </span>
      ) : null}
      {isSuggested ? (
        <span role="img" aria-label={suggestedTitle} title={suggestedTitle} data-qwen-suggested="true" className={suggestedCls}>
          <SquareDashed size={11} aria-hidden="true" />
        </span>
      ) : null}
    </>
  );
}

function DewatermarkThumbTick({
  page,
  tickMode,
  select,
  isNoir,
}: {
  page: DewatermarkStripPage;
  tickMode: 'samples' | 'batch';
  select: DewatermarkStripSelect;
  isNoir: boolean;
}) {
  const { t } = useI18n();
  const batchMode = tickMode === 'batch';
  const tickIncluded = batchMode ? page.isBatchIncluded : page.isSample;
  const tickEnabled = batchMode ? page.hasBoxes : true;
  const toggleLabel = t(batchMode ? 'dewatermark.qwen.togglePage' : 'dewatermark.samples.togglePage');
  const sampleBtnCls = isNoir
    ? `inline-flex h-6 min-w-6 items-center justify-center border text-[9px] ${
        tickIncluded ? (batchMode ? 'border-mint bg-mint/20 text-mint' : 'border-azure bg-azure/20 text-azure') : 'border-paper/20 text-paper/35'
      }`
    : `koma-dw-thumb__sample${tickIncluded ? (batchMode ? ' koma-dw-thumb__sample--qwen' : ' koma-dw-thumb__sample--on') : ''}`;

  return (
    <button
      type="button"
      disabled={!tickEnabled}
      onClick={(event) => select.onTickClick(event, page)}
      title={toggleLabel}
      aria-label={toggleLabel}
      aria-pressed={tickIncluded}
      className={sampleBtnCls}
    >
      {tickIncluded ? <Check size={12} aria-hidden="true" /> : null}
    </button>
  );
}

const THUMB_STYLES = {
  classic: {
    meta: 'koma-dw-thumb__meta',
    image: 'koma-dw-thumb__img',
    placeholder: 'koma-dw-thumb__img flex items-center justify-center text-xs',
  },
  noir: {
    meta: 'flex w-full items-center justify-between gap-1 font-mono text-[10px] text-paper/65',
    image: 'h-[70px] w-[54px] bg-ink object-cover',
    placeholder: 'flex h-[70px] w-[54px] items-center justify-center bg-ink font-mono text-xs text-paper/60',
  },
};

function DewatermarkThumbItem({
  item,
  index,
  isActive,
  isSkippedSample,
  selectedSampleIdSet,
  batchIncludedIdSet,
  boxesByImage,
  statusByImageId,
  tickMode,
  select,
  variant,
}: ThumbItemProps) {
  const isNoir = variant === 'noir';
  const isSample = selectedSampleIdSet.has(item.id);
  const isBatchIncluded = batchIncludedIdSet.has(item.id);
  const boxCount = boxesByImage[item.id]?.length ?? 0;
  const hasBoxes = boxCount > 0;
  const isSuggested = hasBoxes && !isBatchIncluded;
  const status = statusByImageId[item.id];
  const page = { id: item.id, hasBoxes, isSample, isBatchIncluded };
  const thumbSrc = item.thumbnailUrl || item.url;
  const cardCls = isNoir
    ? `panel-cut-sm relative flex w-[4.5rem] shrink-0 flex-col gap-1 border p-1 ${
        isActive ? 'border-crimson bg-crimson/10' : isBatchIncluded ? 'border-mint/50 bg-ink/60' : 'border-paper/12 bg-ink/60'
      }`
    : cn('koma-dw-thumb', {
        'koma-dw-thumb--active': isActive,
        'koma-dw-thumb--qwen': isBatchIncluded,
        'koma-dw-thumb--suggested': isSuggested,
      });
  const styles = THUMB_STYLES[variant];

  return (
    <div className={cardCls}>
      <button
        type="button"
        onClick={(event) => select.onPreviewClick(event, page)}
        onKeyDown={(event) => select.onPreviewKeyDown(event, page)}
        className="w-full cursor-pointer border-0 bg-transparent p-0"
        aria-label={item.file.name}
        aria-current={isActive ? 'true' : undefined}
      >
        {thumbSrc ? (
          <img src={thumbSrc} alt={item.file.name} className={styles.image} loading="lazy" />
        ) : (
          <div className={styles.placeholder}>{index + 1}</div>
        )}
      </button>
      <DewatermarkThumbOverlays
        boxCount={boxCount}
        isSkippedSample={isSkippedSample}
        isSuggested={isSuggested}
        isNoir={isNoir}
      />
      {status ? <DewatermarkThumbStatus status={status} isNoir={isNoir} /> : null}
      <div className={styles.meta}>
        <span>#{index + 1}</span>
        {tickMode !== 'hidden' ? (
          <DewatermarkThumbTick page={page} tickMode={tickMode} select={select} isNoir={isNoir} />
        ) : null}
      </div>
    </div>
  );
}

export default function DewatermarkThumbStrip({
  images,
  activeImageId,
  selectedSampleIdSet,
  batchIncludedIdSet,
  boxesByImage,
  statusByImageId,
  skippedSampleIds,
  stripSelection,
  onSelectImage,
  onToggleSample,
  onSelectSampleRange,
  onToggleBatchIncluded,
  onSelectBatchRange,
  variant,
}: DewatermarkThumbStripProps) {
  const isNoir = variant === 'noir';
  const skippedSampleIdSet = new Set(skippedSampleIds);
  const select = useDewatermarkStripSelect({
    pageIds: images.map((image) => image.id),
    boxesByImage,
    stripSelection,
    onSelectImage,
    onToggleSample,
    onSelectSampleRange,
    onToggleBatchIncluded,
    onSelectBatchRange,
  });
  const tickMode = stripSelection === 'batch'
    ? (onToggleBatchIncluded ? 'batch' : 'hidden')
    : (onToggleSample ? 'samples' : 'hidden');

  return (
    <div className={isNoir ? 'koma-dw-strip koma-noir-scrollbar' : 'koma-dw-strip'}>
      {images.map((item, index) => (
        <DewatermarkThumbItem
          key={item.id}
          item={item}
          index={index}
          isActive={item.id === activeImageId}
          isSkippedSample={skippedSampleIdSet.has(item.id)}
          selectedSampleIdSet={selectedSampleIdSet}
          batchIncludedIdSet={batchIncludedIdSet}
          boxesByImage={boxesByImage}
          statusByImageId={statusByImageId}
          tickMode={tickMode}
          select={select}
          variant={variant}
        />
      ))}
    </div>
  );
}
