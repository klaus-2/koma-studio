import { Check, CircleAlert, CircleSlash, SquareDashed } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';
import type { DewatermarkPageStatus, DewatermarkRoi } from './dewatermarkTypes';

interface DewatermarkThumbStripProps {
  images: WatermarkLoadedImage[];
  activeImageId: string;
  selectedSampleIdSet: ReadonlySet<string>;
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>;
  statusByImageId: Readonly<Record<string, DewatermarkPageStatus>>;
  skippedSampleIds: readonly string[];
  onSelectImage: (imageId: string) => void;
  onToggleSample: ((imageId: string) => void) | undefined;
  variant: 'classic' | 'noir';
}

interface ThumbItemProps extends Omit<DewatermarkThumbStripProps, 'images' | 'activeImageId' | 'skippedSampleIds'> {
  item: WatermarkLoadedImage;
  index: number;
  isActive: boolean;
  isSkippedSample: boolean;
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
          ? `inline-flex ${NOIR_STATUS_TONE[status]}`
          : `koma-dw-thumb__status koma-dw-thumb__status--${status}`
      }
    >
      <Icon size={10} aria-hidden="true" />
    </span>
  );
}

function DewatermarkThumbPreview({
  item,
  index,
  isActive,
  isNoir,
  onSelectImage,
}: {
  item: WatermarkLoadedImage;
  index: number;
  isActive: boolean;
  isNoir: boolean;
  onSelectImage: (imageId: string) => void;
}) {
  const thumbSrc = item.thumbnailUrl || item.url;
  const imgCls = isNoir ? 'h-[70px] w-[54px] bg-ink object-cover' : 'koma-dw-thumb__img';
  const placeholderCls = isNoir
    ? 'flex h-[70px] w-[54px] items-center justify-center bg-ink font-mono text-xs text-paper/60'
    : 'koma-dw-thumb__img flex items-center justify-center text-xs';

  return (
    <button
      type="button"
      onClick={() => onSelectImage(item.id)}
      className="w-full cursor-pointer border-0 bg-transparent p-0"
      aria-label={item.file.name}
      aria-current={isActive ? 'true' : undefined}
    >
      {thumbSrc ? (
        <img src={thumbSrc} alt={item.file.name} className={imgCls} loading="lazy" />
      ) : (
        <div className={placeholderCls}>{index + 1}</div>
      )}
    </button>
  );
}

function DewatermarkThumbOverlays({
  boxCount,
  isSkippedSample,
  isNoir,
}: {
  boxCount: number;
  isSkippedSample: boolean;
  isNoir: boolean;
}) {
  const { t } = useI18n();
  const skippedTitle = t('dewatermark.pageStatus.sampleSkipped');
  const boxCls = isNoir
    ? 'absolute right-1.5 top-1.5 min-w-4 border border-crimson/60 bg-ink/90 px-1 text-center font-mono text-[9px] leading-4 text-crimson'
    : 'koma-dw-thumb__boxes';
  const skipCls = isNoir
    ? 'absolute left-1.5 top-1.5 inline-flex bg-ink/90 text-gold'
    : 'koma-dw-thumb__sample-skipped';

  return (
    <>
      {boxCount > 0 ? <span className={boxCls}>{boxCount}</span> : null}
      {isSkippedSample ? (
        <span role="img" aria-label={skippedTitle} title={skippedTitle} data-sample-skipped="true" className={skipCls}>
          <SquareDashed size={11} aria-hidden="true" />
        </span>
      ) : null}
    </>
  );
}

function DewatermarkThumbItem({
  item,
  index,
  isActive,
  isSkippedSample,
  selectedSampleIdSet,
  boxesByImage,
  statusByImageId,
  onSelectImage,
  onToggleSample,
  variant,
}: ThumbItemProps) {
  const { t } = useI18n();
  const isNoir = variant === 'noir';
  const isSample = selectedSampleIdSet.has(item.id);
  const boxCount = boxesByImage[item.id]?.length ?? 0;
  const status = statusByImageId[item.id];
  const cardCls = isNoir
    ? `panel-cut-sm relative flex w-16 shrink-0 flex-col gap-1 border p-1 ${
        isActive ? 'border-crimson bg-crimson/10' : 'border-paper/12 bg-ink/60'
      }`
    : `koma-dw-thumb${isActive ? ' koma-dw-thumb--active' : ''}`;
  const metaCls = isNoir
    ? 'flex w-full items-center justify-between gap-1 font-mono text-[10px] text-paper/65'
    : 'koma-dw-thumb__meta';
  const sampleBtnCls = isNoir
    ? `inline-flex h-4 w-4 items-center justify-center border text-[9px] ${
        isSample ? 'border-mint bg-mint/20 text-mint' : 'border-paper/20 text-paper/35'
      }`
    : 'inline-flex h-4 w-4 items-center justify-center rounded border border-white/20 bg-transparent text-inherit';
  const toggleLabel = t('dewatermark.samples.togglePage');

  return (
    <div className={cardCls}>
      <DewatermarkThumbPreview
        item={item}
        index={index}
        isActive={isActive}
        isNoir={isNoir}
        onSelectImage={onSelectImage}
      />
      <DewatermarkThumbOverlays boxCount={boxCount} isSkippedSample={isSkippedSample} isNoir={isNoir} />
      <div className={metaCls}>
        <span>#{index + 1}</span>
        {status ? <DewatermarkThumbStatus status={status} isNoir={isNoir} /> : null}
        {onToggleSample ? (
          <button
            type="button"
            onClick={() => onToggleSample(item.id)}
            title={toggleLabel}
            aria-label={toggleLabel}
            aria-pressed={isSample}
            className={sampleBtnCls}
          >
            {isSample ? <Check size={10} aria-hidden="true" /> : null}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default function DewatermarkThumbStrip({
  images,
  activeImageId,
  skippedSampleIds,
  variant,
  ...itemProps
}: DewatermarkThumbStripProps) {
  const isNoir = variant === 'noir';
  const skippedSampleIdSet = new Set(skippedSampleIds);

  return (
    <div className={isNoir ? 'koma-dw-strip koma-noir-scrollbar' : 'koma-dw-strip'}>
      {images.map((item, index) => (
        <DewatermarkThumbItem
          key={item.id}
          item={item}
          index={index}
          isActive={item.id === activeImageId}
          isSkippedSample={skippedSampleIdSet.has(item.id)}
          variant={variant}
          {...itemProps}
        />
      ))}
    </div>
  );
}
