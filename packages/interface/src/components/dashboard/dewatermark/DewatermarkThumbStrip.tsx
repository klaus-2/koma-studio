import { Check } from 'lucide-react';

import { useI18n } from '../../../i18n';
import type { WatermarkLoadedImage } from '../watermark/watermarkTypes';

interface DewatermarkThumbStripProps {
  images: WatermarkLoadedImage[];
  activeImageId: string;
  selectedSampleIdSet: ReadonlySet<string>;
  onSelectImage: (imageId: string) => void;
  onToggleSample: (imageId: string) => void;
  variant: 'classic' | 'noir';
}

export default function DewatermarkThumbStrip({
  images,
  activeImageId,
  selectedSampleIdSet,
  onSelectImage,
  onToggleSample,
  variant,
}: DewatermarkThumbStripProps) {
  const { t } = useI18n();
  const isNoir = variant === 'noir';

  return (
    <div className={isNoir ? 'koma-dw-strip koma-noir-scrollbar' : 'koma-dw-strip'}>
      {images.map((item, idx) => {
        const isActive = item.id === activeImageId;
        const isSample = selectedSampleIdSet.has(item.id);
        const thumbSrc = item.thumbnailUrl || item.url;
        return (
          <div
            key={item.id}
            className={
              isNoir
                ? `panel-cut-sm flex w-16 shrink-0 flex-col gap-1 border p-1 ${
                    isActive ? 'border-crimson bg-crimson/10' : 'border-paper/12 bg-ink/60'
                  }`
                : `koma-dw-thumb${isActive ? ' koma-dw-thumb--active' : ''}`
            }
          >
            <button
              type="button"
              onClick={() => onSelectImage(item.id)}
              className="w-full cursor-pointer border-0 bg-transparent p-0"
              aria-label={item.file.name}
            >
              {thumbSrc ? (
                <img
                  src={thumbSrc}
                  alt={item.file.name}
                  className={isNoir ? 'h-[70px] w-[54px] bg-ink object-cover' : 'koma-dw-thumb__img'}
                  loading="lazy"
                />
              ) : (
                <div
                  className={
                    isNoir
                      ? 'flex h-[70px] w-[54px] items-center justify-center bg-ink font-mono text-xs text-paper/60'
                      : 'koma-dw-thumb__img flex items-center justify-center text-xs'
                  }
                >
                  {idx + 1}
                </div>
              )}
            </button>
            <div
              className={
                isNoir
                  ? 'flex w-full items-center justify-between font-mono text-[10px] text-paper/65'
                  : 'koma-dw-thumb__meta'
              }
            >
              <span>#{idx + 1}</span>
              <button
                type="button"
                onClick={() => onToggleSample(item.id)}
                title={t('dewatermark.samples.togglePage')}
                aria-pressed={isSample}
                className={
                  isNoir
                    ? `inline-flex h-4 w-4 items-center justify-center border text-[9px] ${
                        isSample
                          ? 'border-mint bg-mint/20 text-mint'
                          : 'border-paper/20 text-paper/35'
                      }`
                    : 'inline-flex h-4 w-4 items-center justify-center rounded border border-white/20 bg-transparent text-inherit'
                }
              >
                {isSample ? <Check size={10} /> : null}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
