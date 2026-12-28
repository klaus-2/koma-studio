import {
  ArrowDown,
  ArrowUp,
  RotateCw,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';

import type { TranslateFn } from '../../i18n';
import type { LoadedImage } from '../../types/dashboard.types';
import { cn } from '../../utils/dashboard.utils';
import { AioPageLinkControls } from './AioPageLinkControls';

export interface SidebarImageItemActionsProps {
  img: LoadedImage;
  nextId?: string;
  onLink: (startId: string, endId?: string) => void;
  idx: number;
  count: number;
  processing: boolean;
  isAioMode: boolean;
  selectionMode: boolean;
  canRewind: boolean;
  canForward: boolean;
  rotateImage: (imageId: string) => void;
  moveImage: (index: number, direction: 'up' | 'down') => void;
  removeImage: (imageId: string) => void;
  rewindAioPipelineForImage: (imageId: string) => void;
  forwardAioPipelineForImage: (imageId: string) => void;
  t: TranslateFn;
}

export function SidebarImageItemActions({
  img,
  nextId,
  onLink,
  idx,
  count,
  processing,
  isAioMode,
  selectionMode,
  canRewind,
  canForward,
  rotateImage,
  moveImage,
  removeImage,
  rewindAioPipelineForImage,
  forwardAioPipelineForImage,
  t,
}: SidebarImageItemActionsProps) {
  return (
    <div
      className={cn(
        'koma-fileitem__actions focus-within:opacity-100!',
        isAioMode && !selectionMode && 'grid! grid-flow-col grid-rows-2 gap-y-0! [&>div]:row-span-2 [&>div:last-of-type]:order-last',
        selectionMode && 'hidden!',
      )}
    >
      {isAioMode && (
        <>
          <AioPageLinkControls image={img} nextId={nextId} onLink={onLink}
            disabled={processing} className="koma-iconbtn koma-iconbtn--xs" />
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              rewindAioPipelineForImage(img.id);
            }}
            className="koma-iconbtn koma-iconbtn--xs"
            title={t('dashboard.sidebar.rewindImage')}
            disabled={processing || !canRewind}
          >
            <SkipBack size={12} />
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              forwardAioPipelineForImage(img.id);
            }}
            className="koma-iconbtn koma-iconbtn--xs"
            title={t('dashboard.sidebar.forwardImage')}
            disabled={processing || !canForward}
          >
            <SkipForward size={12} />
          </button>
        </>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          rotateImage(img.id);
        }}
        className="koma-iconbtn koma-iconbtn--xs"
        title={t('dashboard.sidebar.rotate90')}
        disabled={processing || Boolean(img.linkedPages)}
      >
        <RotateCw size={13} />
      </button>
      <div className="koma-fileitem__reorder">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            moveImage(idx, 'up');
          }}
          disabled={idx === 0}
          className="koma-iconbtn koma-iconbtn--xs"
          title={t('dashboard.sidebar.moveUp')}
        >
          <ArrowUp size={12} />
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            moveImage(idx, 'down');
          }}
          disabled={idx === count - 1}
          className="koma-iconbtn koma-iconbtn--xs"
          title={t('dashboard.sidebar.moveDown')}
        >
          <ArrowDown size={12} />
        </button>
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          removeImage(img.id);
        }}
        className="koma-iconbtn koma-iconbtn--xs koma-iconbtn--danger"
        title={t('dashboard.sidebar.remove')}
      >
        <X size={14} />
      </button>
    </div>
  );
}
