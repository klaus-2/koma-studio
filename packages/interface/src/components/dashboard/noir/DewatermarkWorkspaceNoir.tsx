import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArrowUpRight, Download, Eraser, Eye } from 'lucide-react';

import { useI18n } from '../../../i18n';
import '../dewatermark/DewatermarkWorkspace.css';
import { Segmented, ToolBtn, WsHead, WsPanel } from '../../noir-panels/NoirPrimitives';
import DewatermarkCanvasStage from '../dewatermark/DewatermarkCanvasStage';
import { useDewatermarkController } from '../dewatermark/useDewatermarkController';
import type { DewatermarkCompareMode, DewatermarkWorkspaceProps } from '../dewatermark/dewatermarkTypes';
import DewatermarkToolboxNoir from './DewatermarkToolboxNoir';

export default function DewatermarkWorkspaceNoir(props: DewatermarkWorkspaceProps) {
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
    <DewatermarkToolboxNoir
      imagesCount={images.length}
      processing={processing}
      controller={controller}
    />
  );

  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-3.5 lg:grid-cols-[1fr_320px]">
      <WsPanel accent="azure" className="flex min-h-0 flex-col overflow-hidden">
        <WsHead
          icon={Eye}
          eyebrow={t('dewatermark.badge')}
          title={t('dewatermark.title')}
          right={
            <div className="flex items-center gap-2">
              <div className="w-56">
                <Segmented<DewatermarkCompareMode>
                  value={controller.compareMode}
                  onChange={controller.setCompareMode}
                  options={[
                    { value: 'split', label: t('watermark.preview.compare') },
                    { value: 'preview', label: t('dewatermark.compare.cleaned') },
                    { value: 'original', label: t('watermark.preview.original') },
                  ]}
                />
              </div>
              {controller.compareMode === 'split' &&
              controller.previewUrl &&
              controller.previewImageId === controller.activeImage?.id ? (
                <input
                  type="range"
                  className="noir-slider w-20"
                  min={0}
                  max={100}
                  value={controller.compareSplit}
                  aria-label={t('watermark.preview.compareAria')}
                  onChange={(e) => controller.setCompareSplit(Number(e.target.value))}
                />
              ) : null}
            </div>
          }
        />

        <DewatermarkCanvasStage images={images} controller={controller} variant="noir" />
      </WsPanel>

      <WsPanel accent="mint" className="flex min-h-0 flex-col overflow-hidden">
        <WsHead
          icon={Eraser}
          eyebrow={t('watermark.panel.output')}
          title={t('dewatermark.output.title')}
          right={
            controller.results.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <ToolBtn onClick={() => void controller.handleDownloadZip()}>
                  <Archive size={11} /> {t('watermark.action.zip')}
                </ToolBtn>
                <ToolBtn onClick={controller.handleSendToWorkspace} active tone="mint">
                  <ArrowUpRight size={11} /> {t('dewatermark.action.sendToWorkspace')}
                </ToolBtn>
              </div>
            ) : null
          }
        />

        {controller.results.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center font-mono text-xs text-paper/55">
            <strong className="text-paper/80">{t('watermark.output.empty.title')}</strong>
            <span>{t('dewatermark.output.emptyDesc')}</span>
          </div>
        ) : (
          <div className="koma-noir-scrollbar flex flex-1 flex-col gap-2 overflow-y-auto p-3">
            {controller.results.map((entry) => (
              <div
                key={entry.sourceImageId}
                className="panel-cut-sm flex items-center gap-2.5 border border-paper/12 bg-ink/70 p-2"
              >
                <img
                  src={entry.previewUrl}
                  alt={entry.name}
                  className="h-12 w-10 shrink-0 rounded object-cover"
                />
                <div className="min-w-0 flex-1 font-mono">
                  <div className="truncate text-[11px] font-semibold text-paper">{entry.name}</div>
                  <div className="text-[10px] text-paper/50">
                    dx {entry.offsetX}, dy {entry.offsetY}
                  </div>
                </div>
                <ToolBtn
                  onClick={() => triggerBlobDownload(entry.blob, entry.name)}
                  ariaLabel={t('watermark.action.download')}
                >
                  <Download size={12} />
                </ToolBtn>
              </div>
            ))}
          </div>
        )}
      </WsPanel>

      {toolboxHost ? createPortal(toolboxNode, toolboxHost) : null}
    </div>
  );
}
