import type { TranslationKey } from '../../../i18n/messages';
import {
  DEWATERMARK_ALIGNMENTS,
  type DewatermarkAlignment,
  type DewatermarkPageStatus,
} from './dewatermarkTypes';

export type DewatermarkSkin = 'classic' | 'noir';

export const parseDewatermarkAlignment = (value: string): DewatermarkAlignment | null => {
  for (const alignment of DEWATERMARK_ALIGNMENTS) {
    if (alignment === value) return alignment;
  }
  return null;
};

export const alignmentLabelKey = (alignment: DewatermarkAlignment): TranslationKey => {
  switch (alignment) {
    case 'fixed':
      return 'dewatermark.alignment.fixed';
    case 'nearby':
      return 'dewatermark.alignment.nearby';
    case 'vertical':
      return 'dewatermark.alignment.vertical';
    case 'anywhere':
      return 'dewatermark.alignment.anywhere';
    case 'manual':
      return 'dewatermark.alignment.manual';
  }
};

export const alignmentHintKey = (alignment: DewatermarkAlignment): TranslationKey => {
  switch (alignment) {
    case 'fixed':
      return 'dewatermark.alignment.hint.fixed';
    case 'nearby':
      return 'dewatermark.alignment.hint.nearby';
    case 'vertical':
      return 'dewatermark.alignment.hint.vertical';
    case 'anywhere':
      return 'dewatermark.alignment.hint.anywhere';
    case 'manual':
      return 'dewatermark.alignment.hint.manual';
  }
};

export const pageStatusLabelKey = (status: DewatermarkPageStatus): TranslationKey => {
  switch (status) {
    case 'cleaned':
      return 'dewatermark.compare.cleaned';
    case 'no_match':
      return 'dewatermark.pageStatus.noMatch';
    case 'skipped':
      return 'dewatermark.pageStatus.skipped';
  }
};

export const matchScorePercent = (score: number): number => Math.round(score * 100);

export const canEstimateWatermark = (
  busy: boolean,
  pageCount: number,
  alignment: DewatermarkAlignment,
  totalBoxCount: number,
): boolean => {
  if (busy || pageCount === 0) return false;
  if (alignment === 'manual') return totalBoxCount >= 2;
  if (pageCount < 2) return false;
  if (alignment === 'vertical' || alignment === 'anywhere') return totalBoxCount >= 1;
  return true;
};
