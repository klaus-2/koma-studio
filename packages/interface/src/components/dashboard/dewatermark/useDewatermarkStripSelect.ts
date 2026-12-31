import { useRef, type KeyboardEvent, type MouseEvent } from 'react';

import type { DewatermarkRoi, DewatermarkStripSelection } from './dewatermarkTypes';

export interface DewatermarkStripPage {
  id: string;
  hasBoxes: boolean;
  isSample: boolean;
  isBatchIncluded: boolean;
}

export interface DewatermarkStripSelect {
  onPreviewClick: (event: MouseEvent<HTMLButtonElement>, page: DewatermarkStripPage) => void;
  onTickClick: (event: MouseEvent<HTMLButtonElement>, page: DewatermarkStripPage) => void;
  onPreviewKeyDown: (event: KeyboardEvent<HTMLButtonElement>, page: DewatermarkStripPage) => void;
}

interface UseDewatermarkStripSelectArgs {
  pageIds: readonly string[];
  boxesByImage: Readonly<Record<string, readonly DewatermarkRoi[]>>;
  stripSelection: DewatermarkStripSelection;
  onSelectImage: (imageId: string) => void;
  onToggleSample: ((imageId: string) => void) | undefined;
  onSelectSampleRange: ((fromId: string, toId: string, included: boolean) => void) | undefined;
  onToggleBatchIncluded: ((imageId: string) => void) | undefined;
  onSelectBatchRange: ((fromId: string, toId: string, included: boolean) => void) | undefined;
}

const hasBrowserModifier = (event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean =>
  event.ctrlKey || event.metaKey || event.altKey;

export function useDewatermarkStripSelect({
  pageIds,
  boxesByImage,
  stripSelection,
  onSelectImage,
  onToggleSample,
  onSelectSampleRange,
  onToggleBatchIncluded,
  onSelectBatchRange,
}: UseDewatermarkStripSelectArgs): DewatermarkStripSelect {
  const sampleAnchorRef = useRef<string | null>(null);
  const batchAnchorRef = useRef<string | null>(null);
  const batchMode = stripSelection === 'batch';

  const idHasBoxes = (imageId: string): boolean => (boxesByImage[imageId]?.length ?? 0) > 0;

  const resolveAnchor = (pageId: string): string => {
    const stored = batchMode ? batchAnchorRef.current : sampleAnchorRef.current;
    if (stored === null || !pageIds.includes(stored)) return pageId;
    if (batchMode && !idHasBoxes(stored)) return pageId;
    return stored;
  };

  const armAnchor = (page: DewatermarkStripPage, list: DewatermarkStripSelection): void => {
    if (list === 'batch') {
      if (!page.hasBoxes) return;
      batchAnchorRef.current = page.id;
      return;
    }
    sampleAnchorRef.current = page.id;
  };

  const toggleBatch = (page: DewatermarkStripPage): void => {
    if (!page.hasBoxes || !onToggleBatchIncluded) return;
    onToggleBatchIncluded(page.id);
    armAnchor(page, 'batch');
  };

  const toggleActive = (page: DewatermarkStripPage): void => {
    if (batchMode) {
      toggleBatch(page);
      return;
    }
    if (!onToggleSample) return;
    onToggleSample(page.id);
    armAnchor(page, 'samples');
  };

  const rangeActive = (page: DewatermarkStripPage): void => {
    if (batchMode) {
      if (!page.hasBoxes || !onSelectBatchRange) return;
      const fromId = resolveAnchor(page.id);
      onSelectBatchRange(fromId, page.id, !page.isBatchIncluded);
      armAnchor(page, 'batch');
      return;
    }
    const fromId = resolveAnchor(page.id);
    if (!onSelectSampleRange) return;
    onSelectSampleRange(fromId, page.id, !page.isSample);
    armAnchor(page, 'samples');
  };

  return {
    onPreviewClick: (event, page) => {
      if (event.altKey && onToggleBatchIncluded) {
        event.preventDefault();
        toggleBatch(page);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (batchMode ? onToggleBatchIncluded : onToggleSample)) {
        event.preventDefault();
        toggleActive(page);
        return;
      }
      if (event.shiftKey && (batchMode ? onSelectBatchRange : onSelectSampleRange)) {
        event.preventDefault();
        rangeActive(page);
        return;
      }
      onSelectImage(page.id);
    },
    onTickClick: (event, page) => {
      if (event.shiftKey) rangeActive(page);
      else toggleActive(page);
    },
    onPreviewKeyDown: (event, page) => {
      if (event.repeat) return;
      if (event.key === ' ' && (batchMode ? onToggleBatchIncluded : onToggleSample)) {
        event.preventDefault();
        if (event.shiftKey) rangeActive(page);
        else toggleActive(page);
        return;
      }
      if ((event.key === 'q' || event.key === 'Q') && !hasBrowserModifier(event) && onToggleBatchIncluded) {
        event.preventDefault();
        toggleBatch(page);
      }
    },
  };
}
