export type BookReadingDirection = 'rtl' | 'ltr';

export interface BookSpreadPage {
  readonly id: string;
  readonly label: string;
  readonly originalUrl: string;
  readonly translatedUrl?: string;
}

export interface BookSpreadPair<T> {
  readonly index: number;
  readonly left: T | null;
  readonly right: T | null;
}

export const buildBookSpreads = <T>(
  pages: readonly T[],
  options: {
    readonly direction: BookReadingDirection;
    readonly isolateCover: boolean;
  },
): BookSpreadPair<T>[] => {
  if (pages.length === 0) return [];
  const spreads: BookSpreadPair<T>[] = [];
  let cursor = 0;

  if (options.isolateCover) {
    const cover = pages[0] ?? null;
    spreads.push(
      options.direction === 'rtl'
        ? { index: 0, left: cover, right: null }
        : { index: 0, left: null, right: cover },
    );
    cursor = 1;
  }

  while (cursor < pages.length) {
    const first = pages[cursor] ?? null;
    const second = pages[cursor + 1] ?? null;
    const spreadIdx = spreads.length;
    if (options.direction === 'rtl') {
      spreads.push({ index: spreadIdx, left: second, right: first });
    } else {
      spreads.push({ index: spreadIdx, left: first, right: second });
    }
    cursor += 2;
  }

  return spreads;
};
