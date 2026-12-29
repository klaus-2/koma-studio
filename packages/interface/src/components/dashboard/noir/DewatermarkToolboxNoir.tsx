import { AlertTriangle, Eraser } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { InfoNote, Stamp, ToolBtn } from '../../noir-panels/NoirPrimitives';
import DewatermarkEstimatePanel from '../dewatermark/DewatermarkEstimatePanel';
import DewatermarkRestorePanel from '../dewatermark/DewatermarkRestorePanel';
import type { DewatermarkController } from '../dewatermark/dewatermarkTypes';

interface DewatermarkToolboxNoirProps {
  imagesCount: number;
  processing: boolean;
  controller: DewatermarkController;
}

export default function DewatermarkToolboxNoir({
  imagesCount,
  processing,
  controller,
}: DewatermarkToolboxNoirProps) {
  const { t } = useI18n();
  const { estimate, estimating, errorMessage, handleApplyBatch, handleCancel } = controller;
  const busy = estimating || processing;

  return (
    <div className="koma-noir-scrollbar flex h-full flex-col gap-3 overflow-y-auto p-3">
      <div className="flex items-center justify-between gap-2 border-b border-paper/10 pb-2.5">
        <div>
          <span className="kicker">{t('watermark.header.eyebrow')}</span>
          <h2 className="font-heading text-sm font-bold uppercase tracking-wider text-paper">
            {t('dewatermark.title')}
          </h2>
        </div>
        <Stamp tone="azure">{t('dewatermark.badge')}</Stamp>
      </div>

      {errorMessage ? (
        <InfoNote tone="crimson" icon={AlertTriangle} role="alert">
          {errorMessage}
        </InfoNote>
      ) : null}

      <DewatermarkEstimatePanel
        variant="noir"
        imagesCount={imagesCount}
        busy={busy}
        controller={controller}
      />

      {estimate ? (
        <fieldset disabled={busy} className="contents">
          <DewatermarkRestorePanel variant="noir" estimate={estimate} controller={controller} />
        </fieldset>
      ) : null}

      <div className="mt-auto flex gap-2 pt-2">
        <button
          type="button"
          className="btn-primary panel-cut-sm flex flex-1 items-center justify-center gap-2 py-2.5 font-mono text-[11px] font-bold uppercase tracking-wider disabled:opacity-40"
          disabled={!estimate || busy || controller.reviewPending || imagesCount === 0}
          onClick={() => void handleApplyBatch()}
        >
          <Eraser size={13} />
          {processing ? t('watermark.action.applying') : t('dewatermark.action.applyAll')}
        </button>
        {busy ? (
          <ToolBtn onClick={handleCancel} active tone="crimson">
            {t('watermark.action.cancel')}
          </ToolBtn>
        ) : null}
      </div>
    </div>
  );
}
