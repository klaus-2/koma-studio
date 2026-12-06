export interface KomaMediaPair {
  readonly webm: string;
  readonly poster: string;
}

export type MotionMediaAsset = KomaMediaPair;

export type MascotClipPose =
  | 'idle'
  | 'wave'
  | 'casting'
  | 'celebrate'
  | 'peek'
  | 'sleep'
  | 'stretch'
  | 'surprised';

export type KomaMascotClipPose = MascotClipPose;

interface MediaModule {
  readonly default: string;
}

const MASCOT_LOADERS: Readonly<Record<MascotClipPose, () => Promise<[MediaModule, MediaModule]>>> = {
  idle: () => Promise.all([import('./mascot/koma-idle.webm'), import('./mascot/koma-idle.webp')]),
  wave: () => Promise.all([import('./mascot/koma-wave.webm'), import('./mascot/koma-wave.webp')]),
  casting: () =>
    Promise.all([import('./mascot/koma-casting.webm'), import('./mascot/koma-casting.webp')]),
  celebrate: () =>
    Promise.all([import('./mascot/koma-celebrate.webm'), import('./mascot/koma-celebrate.webp')]),
  peek: () => Promise.all([import('./mascot/koma-peek.webm'), import('./mascot/koma-peek.webp')]),
  sleep: () => Promise.all([import('./mascot/koma-sleep.webm'), import('./mascot/koma-sleep.webp')]),
  stretch: () =>
    Promise.all([import('./mascot/koma-stretch.webm'), import('./mascot/koma-stretch.webp')]),
  surprised: () =>
    Promise.all([import('./mascot/koma-surprised.webm'), import('./mascot/koma-surprised.webp')]),
};

const mascotCache = new Map<MascotClipPose, Promise<KomaMediaPair>>();

export function isMascotClipPose(pose: string): pose is MascotClipPose {
  return Object.prototype.hasOwnProperty.call(MASCOT_LOADERS, pose);
}

export function loadMascotMedia(pose: MascotClipPose): Promise<KomaMediaPair> {
  const cached = mascotCache.get(pose);
  if (cached) {
    return cached;
  }

  const pending = MASCOT_LOADERS[pose]().then(([webmMod, posterMod]) => ({
    webm: webmMod.default,
    poster: posterMod.default,
  }));

  mascotCache.set(pose, pending);
  return pending;
}
