import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArrowUpRight, Download, Eraser, Eye } from 'lucide-react';

import { useI18n } from '../../../i18n';
import '../watermark/WatermarkWorkspace.css';
import '../../../pages/WatermarkToolbox.css';
import './DewatermarkWorkspace.css';
import DewatermarkCanvasStage from './DewatermarkCanvasStage';
import DewatermarkToolboxClassic from './DewatermarkToolboxClassic';
import { useDewatermarkController } from './useDewatermarkController';
import type { DewatermarkCompareMode, DewatermarkWorkspaceProps } from './dewatermarkTypes';

export default function DewatermarkWorkspaceClassic(props: DewatermarkWorkspaceProps) {
  const { t } = useI18n();
  const { toolboxHostId, images, processing, triggerBlobDownload } = props;
  const controller = useDewatermarkController(props);
  const [toolboxHost, setToolboxHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (!toolboxHostId || typeof document === 'undefined') {
      setToolboxHost(null);
      return;
    }
    setToolboxHost(document.getElementById(toolboxHostId));
  }, [toolboxHostId]);

  const toolboxNode = (
    <DewatermarkToolboxClassic
      imagesCount={images.length}
      processing={processing}
      controller={controller}
    />
  );

  return (
    <div className="koma-wm-ws">
      <div className="koma-wm-preview">
        <div className="koma-wm-preview__head">
          <div className="koma-wm-preview__title">
            <span className="koma-wm-preview__title-icon">
              <Eye size={14} />
            </span>
            <span>{t('dewatermark.title')}</span>
          </div>

          <div className="koma-wm-preview__controls">
            {(['split', 'preview', 'original'] as const).map((mode: DewatermarkCompareMode) => (
              <button
                key={mode}
                type="button"
                className={`koma-wm-chip${controller.compareMode === mode ? ' koma-wm-chip--active' : ''}`}
                onClick={() => controller.setCompareMode(mode)}
              >
                {mode === 'split'
                  ? t('watermark.preview.compare')
                  : mode === 'preview'
                    ? t('dewatermark.compare.cleaned')
                    : t('watermark.preview.original')}
              </button>
            ))}
            {controller.compareMode === 'split' &&
            controller.previewUrl &&
            controller.previewImageId === controller.activeImage?.id ? (
              <input
                type="range"
                min={0}
                max={100}
                value={controller.compareSplit}
                aria-label={t('watermark.preview.compareAria')}
                onChange={(e) => controller.setCompareSplit(Number(e.target.value))}
                style={{ width: 92 }}
              />
            ) : null}
          </div>
        </div>

        <DewatermarkCanvasStage images={images} controller={controller} variant="classic" />
      </div>

      <div className="koma-wm-output">
        <div className="koma-wm-output__head">
          <div className="koma-wm-output__title">
            <Eraser size={14} />
            <span>{t('watermark.panel.output')}</span>
          </div>
          {controller.results.length > 0 ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="koma-btn koma-btn--sm"
                onClick={() => void controller.handleDownloadZip()}
              >
                <Archive size={12} /> {t('watermark.action.zip')}
              </button>
              <button
                type="button"
                className="koma-btn koma-btn--primary koma-btn--sm"
                onClick={controller.handleSendToWorkspace}
              >
                <ArrowUpRight size={12} /> {t('dewatermark.action.sendToWorkspace')}
              </button>
            </div>
          ) : null}
        </div>

        {controller.results.length === 0 ? (
          <div className="koma-wm-output__empty">
            <strong>{t('watermark.output.empty.title')}</strong>
            <span>{t('dewatermark.output.emptyDesc')}</span>
          </div>
        ) : (
          <div className="koma-wm-output__list">
            {controller.results.map((entry) => (
              <div key={entry.sourceImageId} className="koma-wm-output__item">
                <img src={entry.previewUrl} alt={entry.name} className="koma-wm-output__thumb" />
                <div className="koma-wm-output__meta">
                  <span className="truncate text-xs font-medium">{entry.name}</span>
                  <span className="text-[10px] opacity-65">
                    dx {entry.offsetX}, dy {entry.offsetY}
                  </span>
                </div>
                <button
                  type="button"
                  className="koma-btn koma-btn--sm"
                  onClick={() => triggerBlobDownload(entry.blob, entry.name)}
                  aria-label={t('watermark.action.download')}
                >
                  <Download size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {toolboxHost ? createPortal(toolboxNode, toolboxHost) : null}
    </div>
  );
}
