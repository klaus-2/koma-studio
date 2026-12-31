import { BookOpen, Brush, Eye, Image as ImageIcon, Languages, Redo2, Tags, Undo2 } from 'lucide-react';
import { useThemeStore } from '@koma/ui/stores/theme-store';

import { useI18n } from '../../../../i18n';
import { cn } from '../../../../lib/utils';
import { useDashboardRegionActions, useDashboardShellActions } from '../../context/DashboardActionsContext';
import { useManualToolsStore } from '../../stores/manual-tools-store';
import { useUiShellStore, type AioReview } from '../../stores/ui-shell-store';

const views = [
  { layer: 'original', label: 'watermark.preview.original', Icon: ImageIcon },
  { layer: 'cleaned', label: 'dewatermark.compare.cleaned', Icon: Eye },
  { layer: 'translated', label: 'dashboard.topbar.translated', Icon: Languages },
] as const;

function BrushSize() {
  const { t } = useI18n();
  const size = useManualToolsStore((state) => state.manualImageBrushSize);
  const setSize = useManualToolsStore((state) => state.setManualImageBrushSize);
  return (
    <label className="inline-flex items-center gap-2 px-1 tabular-nums">
      <input type="range" className="w-20" min={4} max={160} value={size}
        aria-label={t('dashboard.dock.imageTool.sizeLabel')}
        onChange={(event) => setSize(event.currentTarget.valueAsNumber)} />
      {size} px
    </label>
  );
}

export default function AioReviewBar({ busy, baked, onDeselect }: {
  busy: boolean;
  baked: boolean;
  onDeselect: () => void;
}) {
  const { t } = useI18n();
  const { workspaceHistory, handleWorkspaceUndo, handleWorkspaceRedo } = useDashboardShellActions();
  const { activeStageAllowsManualImageTools, toggleManualImageTool } = useDashboardRegionActions();
  const review = useUiShellStore((state) => state.aioReview);
  const setReview = useUiShellStore((state) => state.setAioReview);
  const healing = useManualToolsStore((state) => state.manualImageTool === 'healing_brush');
  const noir = useThemeStore((state) => state.family === 'noir');
  const selectLayer = (layer: AioReview['layer']) => {
    if (layer !== review.layer) onDeselect();
    setReview({ layer });
  };
  return (
    <div className={cn('koma-aio-review', noir && 'koma-aio-review--noir')} data-tour="aio-review-tools"
      role="group" aria-label={t('aio.review.title')}>
      <button type="button" title={t('dashboard.topbar.undoWorkspace')} aria-label={t('dashboard.topbar.undoWorkspace')}
        disabled={busy || !workspaceHistory.canUndo || review.chapter} onClick={() => void handleWorkspaceUndo()}>
        <Undo2 size={15} />
      </button>
      <button type="button" title={t('dashboard.topbar.redoWorkspace')} aria-label={t('dashboard.topbar.redoWorkspace')}
        disabled={busy || !workspaceHistory.canRedo || review.chapter} onClick={() => void handleWorkspaceRedo()}>
        <Redo2 size={15} />
      </button>
      <span className="koma-aio-review__divider" />
      {views.map(({ layer, label, Icon }) => (
        <button type="button" key={layer} data-layer={layer} aria-pressed={review.layer === layer}
          disabled={layer === 'cleaned' && baked} onClick={() => selectLayer(layer)}>
          <Icon size={14} /> {t(label)}
        </button>
      ))}
      <span className="koma-aio-review__divider" />
      <button type="button" data-tour="aio-inpaint" disabled={busy || !activeStageAllowsManualImageTools}
        title={t('aio.review.inpaintHint')} aria-pressed={healing} onClick={() => {
          onDeselect();
          toggleManualImageTool('healing_brush');
        }}>
        <Brush size={14} /> {t('aio.review.inpaint')}
      </button>
      {healing && activeStageAllowsManualImageTools && <BrushSize />}
      <button type="button" title={t('aio.review.labels')} aria-label={t('aio.review.labels')}
        disabled={review.chapter || review.layer !== 'translated'} aria-pressed={review.labels}
        onClick={() => setReview({ labels: !review.labels })}>
        <Tags size={15} />
      </button>
      <button type="button" data-tour="aio-chapter-preview" aria-pressed={review.chapter} onClick={() => {
        onDeselect();
        setReview({ chapter: !review.chapter });
      }}>
        <BookOpen size={15} /> {t('aio.review.chapter')}
      </button>
    </div>
  );
}
