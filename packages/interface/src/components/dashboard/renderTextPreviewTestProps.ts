import type { AioTextRegion } from '../../types/dashboard.types';
import { DEFAULT_FILTERS, DEFAULT_RENDER_STYLE } from '../../constants/dashboard.constants';
import type { LoadedImage } from '../../types/dashboard.types';
import type { RenderTextPreviewInnerProps } from './RenderTextPreview';

type RenderTextPreviewProps = RenderTextPreviewInnerProps;

const EMPTY_REGIONS: AioTextRegion[] = [];

const buildImage = (): LoadedImage => {
  const file = new File([new Uint8Array([1])], 'page-01.png', {
    type: 'image/png',
    lastModified: 0,
  });
  return {
    id: 'img-1',
    file: {
      kind: 'direct',
      name: file.name,
      type: file.type,
      size: file.size,
      lastModified: file.lastModified,
      resident: file,
      toBlob: async () => file,
      dimensions: async () => ({ width: 320, height: 420 }),
      release: () => undefined,
    },
    url: 'blob:test',
    width: 320,
    height: 420,
    rotation: 0,
    filters: DEFAULT_FILTERS,
  };
};

export const buildRenderTextPreviewProps = (
  overrides: Partial<RenderTextPreviewProps> = {},
): RenderTextPreviewProps => ({
  label: '#1 — page-01.png',
  image: buildImage(),
  previewSrc: 'blob:preview',
  zoom: 1,
  viewMode: 'paginated',
  active: true,
  regions: EMPTY_REGIONS,
  selectedRegionId: null,
  onCardSelect: () => undefined,
  onSelectRegion: () => undefined,
  onRegionsChange: () => undefined,
  editable: true,
  areaSelectionEnabled: false,
  newRegionShapeKind: 'square',
  fallbackStyle: DEFAULT_RENDER_STYLE,
  fontRefreshToken: 1,
  availableRenderFonts: [],
  isCompactViewport: false,
  stageBadgeKey: 'cleanImage',
  stageBadgeLabel: 'CLEAN',
  canRewind: false,
  canForward: false,
  onRewind: () => undefined,
  onForward: () => undefined,
  historyHint: null,
  renderStageActive: true,
  manualEditEnabled: false,
  manualImageTool: 'none',
  manualPaintColor: '#000000',
  manualBrushSize: 12,
  manualBrushOpacity: 1,
  manualBrushBlur: 0,
  manualPaintLayerDataUrl: null,
  manualWandMaskDataUrl: null,
  manualHealingPending: false,
  textFillSwatches: [],
  onManualPaintLayerChange: () => undefined,
  onManualWandMaskChange: () => undefined,
  onManualWandRequest: async () => undefined,
  onManualHealingMaskCommit: async () => undefined,
  translationNotesEnabled: false,
  ...overrides,
});
