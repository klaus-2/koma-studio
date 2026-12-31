import { useRef } from 'react';
import type { AioTextRegion, LoadedImage } from '../../../../types/dashboard.types';
import type { RenderTextStyle } from '../../../../utils/renderText';
import { useDisplayRegions } from '../../../../components/dashboard/render-text-preview/useRenderTextPreviewRegionModel';
import { useRenderPreviewCanvasEffect } from '../../../../components/dashboard/render-text-preview/useRenderPreviewCanvasEffect';
import { useViewportCull } from '../../../../components/dashboard/render-text-preview/useViewportBand';
import { useUiShellStore } from '../../stores/ui-shell-store';

interface ChapterPageProps {
  image: LoadedImage;
  index: number;
  src: string | undefined | null;
  paint: string | null;
  regions: AioTextRegion[];
  fallbackStyle: RenderTextStyle;
  fontRefreshToken: number;
  translationNotesEnabled: boolean;
  onSelect: () => void;
}

function ChapterText({ image, regions, fallbackStyle, fontRefreshToken, translationNotesEnabled }: ChapterPageProps) {
  const renderCanvasRef = useRef<HTMLCanvasElement>(null);
  const zoom = useUiShellStore((state) => state.zoom);
  const viewportBand = useViewportCull({ canvasRef: renderCanvasRef, imageHeight: image.height, zoom });
  const { displayRegionsWithDefaults } = useDisplayRegions({
    regions, fallbackStyle, translationNotesEnabled, imageWidth: image.width, imageHeight: image.height,
  });
  useRenderPreviewCanvasEffect({
    renderCanvasRef, imageId: image.id, imageWidth: image.width, imageHeight: image.height,
    canvasDrawRegions: displayRegionsWithDefaults, viewportBand: image.rotation ? null : viewportBand,
    previewOverride: null, fallbackStyle, fontRefreshToken, renderStageActive: true, skipRegionId: null,
  });
  return <canvas aria-hidden="true" ref={renderCanvasRef} />;
}

export default function AioChapterPage(props: ChapterPageProps) {
  const { image, index, src, paint, regions, onSelect } = props;
  const zoom = useUiShellStore((state) => state.zoom);
  const rotated = image.rotation === 90 || image.rotation === 270;
  const width = rotated ? image.height : image.width;
  const height = rotated ? image.width : image.height;
  const label = '#' + (index + 1) + ' · ' + image.file.name;
  return (
    <div className="koma-aio-leaf" data-page={index + 1} style={{ width: 'calc(min(960px, 100% - 32px) * ' + zoom + ')' }}>
      <button type="button" aria-label={label} title={label} onClick={onSelect}>{label}</button>
      <div className="koma-aio-leaf__frame" style={{ aspectRatio: width + ' / ' + height }}>
        <div className="koma-aio-leaf__layers" style={{
          width: (100 * image.width / width) + '%', height: (100 * image.height / height) + '%',
          transform: 'translate(-50%, -50%) rotate(' + image.rotation + 'deg)',
        }}>
          {src && <img src={src} alt={image.file.name} decoding="async" draggable={false} />}
          {paint && <img src={paint} alt="" decoding="async" draggable={false} />}
          {regions.length > 0 && <ChapterText {...props} />}
        </div>
      </div>
    </div>
  );
}
