import type { Dispatch, KeyboardEvent, MutableRefObject, RefObject, SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { getEffectiveCssRootZoom } from '@koma/ui/utils/applyUiScale';
import { useI18n } from '../../../i18n';
import type { AioPipelineSnapshotKey, AioTextRegion } from '../../../types/dashboard.types';
import type { TypographyShapeKind } from '../../../typography/types';
import type { RenderTextStyle } from '../../../utils/renderText';
import { cn } from '../../../utils/dashboard.utils';
import RenderTextPreviewTypeDock from './RenderTextPreviewTypeDock';
import RenderTextPreviewTypeDockNoir from '../noir/RenderTextPreviewTypeDockNoir';
import type { RenderTextPreviewDockAnchor } from './useRenderTextPreviewTypeDock';
import type { RenderTextPreviewSkin } from './renderTextPreviewTypes';

export function handlePreviewCardKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  skin: RenderTextPreviewSkin,
  onCardSelect: () => void,
): void {
  if (skin === 'noir') {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT')
    ) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onCardSelect();
    }
    return;
  }
  if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    onCardSelect();
  }
}

const STAGE_BADGE_TONE_NOIR: Record<string, string> = {
  detectText: 'border-azure/40 bg-azure/10 text-azure',
  recognizeText: 'border-azure/40 bg-azure/10 text-azure',
  segmentText: 'border-azure/40 bg-azure/10 text-azure',
  cleanImage: 'border-gold/40 bg-gold/10 text-gold',
  getTranslations: 'border-mint/40 bg-mint/10 text-mint',
  render: 'border-crimson/40 bg-crimson/10 text-crimson',
};

interface HeaderProps {
  skin: RenderTextPreviewSkin;
  label: string;
  active: boolean;
  stageBadgeKey: AioPipelineSnapshotKey;
  stageBadgeLabel: string;
  canRewind: boolean;
  canForward: boolean;
  onRewind: () => void;
  onForward: () => void;
  historyHint: string | null;
}

export function RenderTextPreviewHeader({
  skin, label, active, stageBadgeKey, stageBadgeLabel,
  canRewind, canForward, onRewind, onForward, historyHint,
}: HeaderProps) {
  const { t } = useI18n();
  const hint = historyHint ?? t('dashboard.renderText.noHistory');

  if (skin === 'noir') {
    const btnCls = 'panel-cut-sm grid h-6 w-6 place-items-center text-paper-dim transition-colors hover:bg-crimson hover:text-ink disabled:cursor-not-allowed disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-paper-dim';
    return (
      <>
        <div className="glass panel-cut-sm relative flex items-center gap-2 px-2.5 py-1.5">
          <div className="halftone-red pointer-events-none absolute inset-0 opacity-20" aria-hidden="true" />
          {active && <span className="relative h-1.5 w-1.5 bg-crimson blink-noir" aria-hidden="true" />}
          <span className="relative truncate font-display text-xs font-black uppercase tracking-tight text-paper">
            {label}
          </span>
          <span
            className={cn(
              'panel-cut-sm relative shrink-0 border px-1.5 py-0.5 font-mono text-[8px] font-bold uppercase tracking-widest',
              STAGE_BADGE_TONE_NOIR[stageBadgeKey] ?? 'border-paper/20 bg-ink-3 text-paper-dim',
            )}
          >
            {stageBadgeLabel}
          </span>
          <div className="relative ml-auto flex items-center gap-0.5">
            <button type="button" onClick={(e) => { e.stopPropagation(); onRewind(); }} disabled={!canRewind} title={t('dashboard.renderText.rewind.title')} aria-label={t('dashboard.renderText.rewind.title')} className={btnCls}>
              <ChevronLeft size={11} />
            </button>
            <button type="button" onClick={(e) => { e.stopPropagation(); onForward(); }} disabled={!canForward} title={t('dashboard.renderText.forward.title')} aria-label={t('dashboard.renderText.forward.title')} className={btnCls}>
              <ChevronRight size={11} />
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1.5 px-1 font-mono text-[9px] uppercase tracking-wider text-paper-dim">
          <span className="h-px w-3 bg-crimson/40" aria-hidden="true" />
          {hint}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="koma-preview-card__labelRow">
        <div className="koma-preview-card__label">{label}</div>
        <span className={cn('koma-preview-card__stageBadge', `koma-preview-card__stageBadge--${stageBadgeKey}`)}>
          {stageBadgeLabel}
        </span>
        <div className="koma-preview-card__labelActions">
          <button type="button" className="koma-iconbtn koma-iconbtn--xs koma-preview-card__historyBtn" onClick={(e) => { e.stopPropagation(); onRewind(); }} disabled={!canRewind} title={t('dashboard.renderText.rewind.title')} aria-label={t('dashboard.renderText.rewind.title')}>
            <ChevronLeft size={11} />
          </button>
          <button type="button" className="koma-iconbtn koma-iconbtn--xs koma-preview-card__historyBtn" onClick={(e) => { e.stopPropagation(); onForward(); }} disabled={!canForward} title={t('dashboard.renderText.forward.title')} aria-label={t('dashboard.renderText.forward.title')}>
            <ChevronRight size={11} />
          </button>
        </div>
      </div>
      <div className="koma-preview-card__labelHint">{hint}</div>
    </>
  );
}

interface TooltipProps {
  skin: RenderTextPreviewSkin;
  hoveredRegion: AioTextRegion;
  imageWidth: number;
  imageHeight: number;
  translationNotesEnabled: boolean;
  getTooltipContent: (region: AioTextRegion) => { recognized: string; translated: string; notes: string };
}

function TooltipLineNoir({ label, value, tone }: { label: string; value: string; tone: 'azure' | 'mint' | 'gold' }) {
  const toneCls = { azure: 'text-azure', mint: 'text-mint', gold: 'text-gold' }[tone];
  return (
    <div className="relative flex flex-col gap-0.5">
      <span className={cn('font-mono text-[8px] font-bold uppercase tracking-widest', toneCls)}>{label}</span>
      <span className="line-clamp-2 font-mono text-[10px] leading-tight text-paper">{value}</span>
    </div>
  );
}

export function RenderTextPreviewHoverTooltip({
  skin, hoveredRegion, imageWidth, imageHeight, translationNotesEnabled, getTooltipContent,
}: TooltipProps) {
  const { t } = useI18n();
  const [hx1, hy1, hx2] = hoveredRegion.bbox;
  const centerX = ((hx1 + hx2) / 2 / imageWidth) * 100;
  const topY = (hy1 / imageHeight) * 100;
  const tooltip = getTooltipContent(hoveredRegion);

  if (skin === 'noir') {
    return (
      <div
        className="glass panel-cut-sm absolute z-30 flex w-52 flex-col gap-1 border-crimson/30 p-2 shadow-hard-crimson"
        style={{ left: `${centerX}%`, top: `${Math.max(1.5, topY)}%`, transform: 'translate(-50%, calc(-100% - 8px))' }}
      >
        <div className="halftone-red pointer-events-none absolute inset-0 opacity-15" aria-hidden="true" />
        <TooltipLineNoir label={t('detectionPreview.recognized')} value={tooltip.recognized} tone="azure" />
        <TooltipLineNoir label={t('detectionPreview.translated')} value={tooltip.translated} tone="mint" />
        {translationNotesEnabled && (
          <TooltipLineNoir label={t('detectionPreview.note')} value={tooltip.notes} tone="gold" />
        )}
      </div>
    );
  }

  return (
    <div className="koma-detect-tooltip" style={{ left: `${centerX}%`, top: `${Math.max(1.5, topY)}%` }}>
      <div className="koma-detect-tooltip__line">
        <span className="koma-detect-tooltip__label">{t('detectionPreview.recognized')}</span>
        <span className="koma-detect-tooltip__value">{tooltip.recognized}</span>
      </div>
      <div className="koma-detect-tooltip__line">
        <span className="koma-detect-tooltip__label">{t('detectionPreview.translated')}</span>
        <span className="koma-detect-tooltip__value">{tooltip.translated}</span>
      </div>
      {translationNotesEnabled && (
        <div className="koma-detect-tooltip__line">
          <span className="koma-detect-tooltip__label">{t('detectionPreview.note')}</span>
          <span className="koma-detect-tooltip__value">{tooltip.notes}</span>
        </div>
      )}
    </div>
  );
}

interface TypeDockPortalProps {
  skin: RenderTextPreviewSkin;
  overlayRef: RefObject<HTMLDivElement | null>;
  dockRef: RefObject<HTMLDivElement | null>;
  dockPointerDownRef: MutableRefObject<boolean>;
  dockAnchor: RenderTextPreviewDockAnchor;
  isCompactViewport: boolean;
  selectedRegionId: string | null;
  selectedRegion: AioTextRegion;
  selectedRegionStyle: RenderTextStyle;
  selectedRegionIsNoteOverlay: boolean;
  dockExpanded: boolean;
  setDockExpanded: Dispatch<SetStateAction<boolean>>;
  availableRenderFonts: string[];
  textFillSwatches: string[];
  onRequestRefineRegion?: () => void;
  updateSelectedRegionStyle: (updater: (style: RenderTextStyle) => RenderTextStyle) => void;
  updateSelectedRegionShapeKind: (kind: TypographyShapeKind) => void;
  normalizeSelectedRegionShape: () => void;
  adjustSelectedFontSize: (delta: number) => void;
  adjustSelectedRotation: (delta: number) => void;
  nudgeSelectedRegion: (direction: 'left' | 'right' | 'up' | 'down') => void;
  saveCurrentSelection: () => { start: number; end: number } | null;
  clearPickerState: () => void;
  syncInlineEditorSelection: () => void;
}

export function RenderTextPreviewTypeDockPortal(props: TypeDockPortalProps) {
  const { skin, overlayRef, dockRef, dockAnchor, selectedRegionId, ...shared } = props;
  const overlayRect = overlayRef.current?.getBoundingClientRect();
  if (!overlayRect) {
    return createPortal(<div ref={dockRef} className="koma-type-dock" style={{ display: 'none' }} />, document.body);
  }
  const cssZoom = getEffectiveCssRootZoom();
  const dockLeft = overlayRect.left / cssZoom + dockAnchor.x;
  const dockTop = overlayRect.top / cssZoom + dockAnchor.y;

  return createPortal(
    skin === 'noir' ? (
      <RenderTextPreviewTypeDockNoir
        {...shared}
        dockLeft={dockLeft}
        dockTop={dockTop}
        dockAnchor={dockAnchor}
        dockRef={dockRef}
        selectedRegionId={selectedRegionId}
      />
    ) : (
      <RenderTextPreviewTypeDock
        {...shared}
        dockLeft={dockLeft}
        dockTop={dockTop}
        dockAnchor={dockAnchor}
        dockRef={dockRef}
      />
    ),
    document.body,
  );
}
