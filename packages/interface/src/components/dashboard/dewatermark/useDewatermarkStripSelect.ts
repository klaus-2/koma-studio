import { useRef, type KeyboardEvent, type MouseEvent } from 'react';

import type { DewatermarkRoi, DewatermarkStripSelection } from './dewatermarkTypes';

export interface DewatermarkStripPage {
  id: string;
  hasBoxes: boolean;
  isSample: boolean;
  isQwenIncluded: boolean;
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
  onToggleQwenIncluded: ((imageId: string) => void) | undefined;
  onSelectQwenRange: ((fromId: string, toId: string, included: boolean) => void) | undefined;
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
  onToggleQwenIncluded,
  onSelectQwenRange,
}: UseDewatermarkStripSelectArgs): DewatermarkStripSelect {
  const sampleAnchorRef = useRef<string | null>(null);
  const qwenAnchorRef = useRef<string | null>(null);
  const qwenMode = stripSelection === 'qwen';

  const idHasBoxes = (imageId: string): boolean => (boxesByImage[imageId]?.length ?? 0) > 0;

  const resolveAnchor = (pageId: string): string => {
    const stored = qwenMode ? qwenAnchorRef.current : sampleAnchorRef.current;
    if (stored === null || !pageIds.includes(stored)) return pageId;
    if (qwenMode && !idHasBoxes(stored)) return pageId;
    return stored;
  };

  const armAnchor = (page: DewatermarkStripPage, list: DewatermarkStripSelection): void => {
    if (list === 'qwen') {
      if (!page.hasBoxes) return;
      qwenAnchorRef.current = page.id;
      return;
    }
    sampleAnchorRef.current = page.id;
  };

  const toggleQwen = (page: DewatermarkStripPage): void => {
    if (!page.hasBoxes || !onToggleQwenIncluded) return;
    onToggleQwenIncluded(page.id);
    armAnchor(page, 'qwen');
  };

  const toggleActive = (page: DewatermarkStripPage): void => {
    if (qwenMode) {
      toggleQwen(page);
      return;
    }
    if (!onToggleSample) return;
    onToggleSample(page.id);
    armAnchor(page, 'samples');
  };

  const rangeActive = (page: DewatermarkStripPage): void => {
    if (qwenMode) {
      if (!page.hasBoxes || !onSelectQwenRange) return;
      const fromId = resolveAnchor(page.id);
      onSelectQwenRange(fromId, page.id, !page.isQwenIncluded);
      armAnchor(page, 'qwen');
      return;
    }
    const fromId = resolveAnchor(page.id);
    if (!onSelectSampleRange) return;
    onSelectSampleRange(fromId, page.id, !page.isSample);
    armAnchor(page, 'samples');
  };

  return {
    onPreviewClick: (event, page) => {
      if (event.altKey && onToggleQwenIncluded) {
        event.preventDefault();
        toggleQwen(page);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (qwenMode ? onToggleQwenIncluded : onToggleSample)) {
        event.preventDefault();
        toggleActive(page);
        return;
      }
      if (event.shiftKey && (qwenMode ? onSelectQwenRange : onSelectSampleRange)) {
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
      if (event.key === ' ' && (qwenMode ? onToggleQwenIncluded : onToggleSample)) {
        event.preventDefault();
        if (event.shiftKey) rangeActive(page);
        else toggleActive(page);
        return;
      }
      if ((event.key === 'q' || event.key === 'Q') && !hasBrowserModifier(event) && onToggleQwenIncluded) {
        event.preventDefault();
        toggleQwen(page);
      }
    },
  };
}
