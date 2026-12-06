import type { KomaMediaPair } from './mascot';

export type { KomaMediaPair };

export type KomaMediaTheme = 'noir' | 'classic';

export type DockToolPreviewKind =
  | 'config'
  | 'area-select'
  | 'clear-page'
  | 'segment-brush'
  | 'segment-eraser'
  | 'paint'
  | 'paint-eraser'
  | 'magic-wand'
  | 'healing'
  | 'clear-paint'
  | 'reset-edits';

interface MediaModule {
  readonly default: string;
}

type ToolLoader = () => Promise<[MediaModule, MediaModule]>;

const TOOL_LOADERS: Readonly<Record<KomaMediaTheme, Readonly<Record<DockToolPreviewKind, ToolLoader>>>> = {
  noir: {
    healing: () =>
      Promise.all([import('./tools/noir/healing.webm'), import('./tools/noir/healing.webp')]),
    'magic-wand': () =>
      Promise.all([import('./tools/noir/magic-wand.webm'), import('./tools/noir/magic-wand.webp')]),
    'segment-brush': () =>
      Promise.all([
        import('./tools/noir/segment-brush.webm'),
        import('./tools/noir/segment-brush.webp'),
      ]),
    'segment-eraser': () =>
      Promise.all([
        import('./tools/noir/segment-eraser.webm'),
        import('./tools/noir/segment-eraser.webp'),
      ]),
    paint: () =>
      Promise.all([import('./tools/noir/paint.webm'), import('./tools/noir/paint.webp')]),
    'paint-eraser': () =>
      Promise.all([
        import('./tools/noir/paint-eraser.webm'),
        import('./tools/noir/paint-eraser.webp'),
      ]),
    'clear-paint': () =>
      Promise.all([
        import('./tools/noir/clear-paint.webm'),
        import('./tools/noir/clear-paint.webp'),
      ]),
    'reset-edits': () =>
      Promise.all([
        import('./tools/noir/reset-edits.webm'),
        import('./tools/noir/reset-edits.webp'),
      ]),
    'area-select': () =>
      Promise.all([
        import('./tools/noir/area-select.webm'),
        import('./tools/noir/area-select.webp'),
      ]),
    config: () =>
      Promise.all([import('./tools/noir/config.webm'), import('./tools/noir/config.webp')]),
    'clear-page': () =>
      Promise.all([import('./tools/noir/clear-page.webm'), import('./tools/noir/clear-page.webp')]),
  },
  classic: {
    healing: () =>
      Promise.all([import('./tools/classic/healing.webm'), import('./tools/classic/healing.webp')]),
    'magic-wand': () =>
      Promise.all([
        import('./tools/classic/magic-wand.webm'),
        import('./tools/classic/magic-wand.webp'),
      ]),
    'segment-brush': () =>
      Promise.all([
        import('./tools/classic/segment-brush.webm'),
        import('./tools/classic/segment-brush.webp'),
      ]),
    'segment-eraser': () =>
      Promise.all([
        import('./tools/classic/segment-eraser.webm'),
        import('./tools/classic/segment-eraser.webp'),
      ]),
    paint: () =>
      Promise.all([import('./tools/classic/paint.webm'), import('./tools/classic/paint.webp')]),
    'paint-eraser': () =>
      Promise.all([
        import('./tools/classic/paint-eraser.webm'),
        import('./tools/classic/paint-eraser.webp'),
      ]),
    'clear-paint': () =>
      Promise.all([
        import('./tools/classic/clear-paint.webm'),
        import('./tools/classic/clear-paint.webp'),
      ]),
    'reset-edits': () =>
      Promise.all([
        import('./tools/classic/reset-edits.webm'),
        import('./tools/classic/reset-edits.webp'),
      ]),
    'area-select': () =>
      Promise.all([
        import('./tools/classic/area-select.webm'),
        import('./tools/classic/area-select.webp'),
      ]),
    config: () =>
      Promise.all([import('./tools/classic/config.webm'), import('./tools/classic/config.webp')]),
    'clear-page': () =>
      Promise.all([
        import('./tools/classic/clear-page.webm'),
        import('./tools/classic/clear-page.webp'),
      ]),
  },
};

const toolCache = new Map<string, Promise<KomaMediaPair>>();

export function loadToolMedia(
  theme: KomaMediaTheme,
  kind: DockToolPreviewKind,
): Promise<KomaMediaPair> {
  const key = `${theme}:${kind}`;
  const cached = toolCache.get(key);
  if (cached) {
    return cached;
  }

  const pending = TOOL_LOADERS[theme][kind]().then(([webmMod, posterMod]) => ({
    webm: webmMod.default,
    poster: posterMod.default,
  }));

  toolCache.set(key, pending);
  return pending;
}
