import type { KomaMediaPair } from './mascot';
import type { KomaMediaTheme } from './tools';

export type { KomaMediaPair, KomaMediaTheme };

export type AioStageDemoKind =
  | 'detectText'
  | 'recognizeText'
  | 'getTranslations'
  | 'segmentText'
  | 'cleanImage'
  | 'render';

export type AioStagePreviewKey = AioStageDemoKind;

interface MediaModule {
  readonly default: string;
}

type StageLoader = () => Promise<[MediaModule, MediaModule]>;

const STAGE_LOADERS: Readonly<Record<KomaMediaTheme, Readonly<Record<AioStageDemoKind, StageLoader>>>> = {
  noir: {
    detectText: () =>
      Promise.all([
        import('./tools/noir/stage-detect.webm'),
        import('./tools/noir/stage-detect.webp'),
      ]),
    recognizeText: () =>
      Promise.all([import('./tools/noir/stage-ocr.webm'), import('./tools/noir/stage-ocr.webp')]),
    getTranslations: () =>
      Promise.all([
        import('./tools/noir/stage-translate.webm'),
        import('./tools/noir/stage-translate.webp'),
      ]),
    segmentText: () =>
      Promise.all([
        import('./tools/noir/stage-segment.webm'),
        import('./tools/noir/stage-segment.webp'),
      ]),
    cleanImage: () =>
      Promise.all([
        import('./tools/noir/stage-clean.webm'),
        import('./tools/noir/stage-clean.webp'),
      ]),
    render: () =>
      Promise.all([
        import('./tools/noir/stage-render.webm'),
        import('./tools/noir/stage-render.webp'),
      ]),
  },
  classic: {
    detectText: () =>
      Promise.all([
        import('./tools/classic/stage-detect.webm'),
        import('./tools/classic/stage-detect.webp'),
      ]),
    recognizeText: () =>
      Promise.all([
        import('./tools/classic/stage-ocr.webm'),
        import('./tools/classic/stage-ocr.webp'),
      ]),
    getTranslations: () =>
      Promise.all([
        import('./tools/classic/stage-translate.webm'),
        import('./tools/classic/stage-translate.webp'),
      ]),
    segmentText: () =>
      Promise.all([
        import('./tools/classic/stage-segment.webm'),
        import('./tools/classic/stage-segment.webp'),
      ]),
    cleanImage: () =>
      Promise.all([
        import('./tools/classic/stage-clean.webm'),
        import('./tools/classic/stage-clean.webp'),
      ]),
    render: () =>
      Promise.all([
        import('./tools/classic/stage-render.webm'),
        import('./tools/classic/stage-render.webp'),
      ]),
  },
};

const stageCache = new Map<string, Promise<KomaMediaPair>>();

export function loadStageMedia(
  theme: KomaMediaTheme,
  stage: AioStageDemoKind,
): Promise<KomaMediaPair> {
  const key = `${theme}:${stage}`;
  const cached = stageCache.get(key);
  if (cached) {
    return cached;
  }

  const pending = STAGE_LOADERS[theme][stage]().then(([webmMod, posterMod]) => ({
    webm: webmMod.default,
    poster: posterMod.default,
  }));

  stageCache.set(key, pending);
  return pending;
}
