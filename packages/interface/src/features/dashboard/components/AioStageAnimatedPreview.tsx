import React, { useEffect, useState } from 'react';
import { useReducedMotion } from 'framer-motion';

import {
  loadStageMedia,
  type AioStageDemoKind,
  type KomaMediaPair,
} from '../../../assets/koma-motion/stages';

export interface AioStageAnimatedPreviewProps {
  stage: AioStageDemoKind;
  variant?: 'noir' | 'classic';
  label?: string;
  className?: string;
}

const isJsdomEnv = (): boolean =>
  typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);

function StageVideoLayer({ src }: { src: string }) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  if (failed) return null;

  return (
    <video
      src={src}
      autoPlay
      loop
      muted
      playsInline
      preload="auto"
      aria-hidden="true"
      onLoadedData={() => setReady(true)}
      onCanPlay={() => setReady(true)}
      onError={() => setFailed(true)}
      className="pointer-events-none absolute inset-0 block h-full w-full object-cover transition-opacity duration-150"
      style={{ opacity: ready ? 1 : 0 }}
    />
  );
}

export const AioStageAnimatedPreview: React.FC<AioStageAnimatedPreviewProps> = React.memo(
  ({ stage, variant = 'noir', label, className = '' }) => {
    const prefersReducedMotion = useReducedMotion() === true;
    const [loaded, setLoaded] = useState<{
      key: string;
      media: KomaMediaPair;
    } | null>(null);
    const cacheKey = `${variant}:${stage}`;
    const allowVideo = !prefersReducedMotion && !isJsdomEnv();

    useEffect(() => {
      let cancelled = false;
      void loadStageMedia(variant, stage).then((media) => {
        if (!cancelled) {
          setLoaded({ key: cacheKey, media });
        }
      });
      return () => {
        cancelled = true;
      };
    }, [cacheKey, stage, variant]);

    const asset = loaded !== null && loaded.key === cacheKey ? loaded.media : null;

    return (
      <div
        className={`relative aspect-[440/232] w-full overflow-hidden ${
          variant === 'noir'
            ? 'panel-cut-sm border border-paper/15 bg-ink'
            : 'rounded-xl border border-purple-400/20 bg-[#080b18]'
        } ${className}`.trim()}
        data-stage-preview={stage}
        role={label ? 'img' : undefined}
        aria-label={label}
      >
        {asset !== null && (
          <img
            src={asset.poster}
            alt=""
            aria-hidden="true"
            decoding="async"
            className="pointer-events-none absolute inset-0 block h-full w-full object-cover"
          />
        )}
        {allowVideo && asset !== null && <StageVideoLayer key={asset.webm} src={asset.webm} />}
      </div>
    );
  },
);

AioStageAnimatedPreview.displayName = 'AioStageAnimatedPreview';
export default AioStageAnimatedPreview;
