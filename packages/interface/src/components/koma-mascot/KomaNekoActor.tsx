import React, { useEffect, useState } from 'react';
import { useReducedMotion } from 'framer-motion';

import {
  isMascotClipPose,
  loadMascotMedia,
  type KomaMediaPair,
  type MascotClipPose,
} from '../../assets/koma-motion/mascot';
import type { KomaPose } from '../../stores/koma-mascot-store';
import { KomaNekoRig } from './KomaNekoRig';

export interface KomaNekoActorProps {
  pose?: KomaPose;
  size?: number;

  mode?: 'video' | 'interactive' | 'auto';
  gazeX?: number;
  gazeY?: number;
  className?: string;
  label?: string;
}

const isJsdomEnv = (): boolean =>
  typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);

function MascotVideoLayer({
  src,
  label,
  onReady,
}: {
  src: string;
  label?: string;
  onReady: (ready: boolean) => void;
}) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  if (failed) return null;

  const markReady = () => {
    setReady(true);
    onReady(true);
  };

  return (
    <video
      src={src}
      autoPlay
      loop
      muted
      playsInline
      preload="auto"
      aria-label={label}
      aria-hidden={label ? undefined : true}
      onLoadedData={markReady}
      onCanPlay={markReady}
      onError={() => {
        setFailed(true);
        onReady(false);
      }}
      className="pointer-events-none absolute inset-0 h-full w-full object-contain transition-opacity duration-150"
      style={{ opacity: ready ? 1 : 0 }}
    />
  );
}

export const KomaNekoActor: React.FC<KomaNekoActorProps> = React.memo(
  ({
    pose = 'idle',
    size = 96,
    mode = 'auto',
    gazeX = 0,
    gazeY = 0,
    className = '',
    label,
  }) => {
    const prefersReducedMotion = useReducedMotion() === true;
    const [videoReadyPose, setVideoReadyPose] = useState<string | null>(null);
    const [loadedMedia, setLoadedMedia] = useState<{
      pose: MascotClipPose;
      media: KomaMediaPair;
    } | null>(null);

    const clipPose = isMascotClipPose(pose) ? pose : null;
    const useVideo =
      !prefersReducedMotion &&
      !isJsdomEnv() &&
      clipPose !== null &&
      (mode === 'video' || (mode === 'auto' && gazeX === 0 && gazeY === 0));

    useEffect(() => {
      if (!useVideo || clipPose === null) return;
      let cancelled = false;
      void loadMascotMedia(clipPose).then((media) => {
        if (!cancelled) {
          setLoadedMedia({ pose: clipPose, media });
        }
      });
      return () => {
        cancelled = true;
      };
    }, [clipPose, useVideo]);

    const asset = useVideo && loadedMedia !== null && loadedMedia.pose === clipPose
      ? loadedMedia.media
      : null;

    if (useVideo && clipPose !== null && asset !== null) {
      const videoVisible = videoReadyPose === clipPose;
      return (
        <span
          className={`relative inline-flex items-center justify-center select-none ${className}`.trim()}
          style={{ width: size, height: size }}
          data-koma-pose={clipPose}
          data-koma-mode="video"
        >
          <img
            src={asset.poster}
            alt={label ?? ''}
            aria-hidden={label ? undefined : true}
            decoding="async"
            className="pointer-events-none h-full w-full object-contain transition-opacity duration-150"
            style={{ opacity: videoVisible ? 0 : 1 }}
          />
          <MascotVideoLayer
            key={asset.webm}
            src={asset.webm}
            label={label}
            onReady={(ready) => setVideoReadyPose(ready ? clipPose : null)}
          />
        </span>
      );
    }

    return (
      <KomaNekoRig
        pose={pose}
        size={size}
        gazeX={gazeX}
        gazeY={gazeY}
        className={className}
        label={label}
      />
    );
  },
);

KomaNekoActor.displayName = 'KomaNekoActor';
export default KomaNekoActor;
