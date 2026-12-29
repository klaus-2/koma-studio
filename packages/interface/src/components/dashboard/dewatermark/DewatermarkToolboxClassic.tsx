import { Eraser } from 'lucide-react';

import { useI18n } from '../../../i18n';
import DewatermarkEstimatePanel from './DewatermarkEstimatePanel';
import DewatermarkRestorePanel from './DewatermarkRestorePanel';
import type { DewatermarkController } from './dewatermarkTypes';

interface DewatermarkToolboxClassicProps {
  imagesCount: number;
  processing: boolean;
  controller: DewatermarkController;
}

export default function DewatermarkToolboxClassic({
  imagesCount,
  processing,
  controller,
}: DewatermarkToolboxClassicProps) {
  const { t } = useI18n();
  const { estimate, estimating, errorMessage, handleApplyBatch, handleCancel } = controller;
  const busy = estimating || processing;

  return (
    <div className="koma-wm-toolbox">
      <div className="koma-wm-header">
        <div className="koma-wm-header__title-group">
          <span className="koma-wm-header__eyebrow">{t('watermark.header.eyebrow')}</span>
          <h2 className="koma-wm-header__title">{t('dewatermark.title')}</h2>
        </div>
        <span className="koma-wm-header__badge">
          <Eraser size={10} /> {t('dewatermark.badge')}
        </span>
      </div>

      {errorMessage ? (
        <div role="alert" className="koma-dw-error">
          {errorMessage}
        </div>
      ) : null}

      <DewatermarkEstimatePanel
        variant="classic"
        imagesCount={imagesCount}
        busy={busy}
        controller={controller}
      />

      {estimate ? (
        <fieldset disabled={busy} className="contents">
          <DewatermarkRestorePanel variant="classic" estimate={estimate} controller={controller} />
        </fieldset>
      ) : null}

      <div className="flex gap-2">
        <button
          type="button"
          className="koma-btn koma-btn--primary flex-1"
          disabled={!estimate || busy || controller.reviewPending || imagesCount === 0}
          onClick={() => void handleApplyBatch()}
        >
          <Eraser size={14} />
          {processing ? t('watermark.action.applying') : t('dewatermark.action.applyAll')}
        </button>
        {busy ? (
          <button type="button" className="koma-btn" onClick={handleCancel}>
            {t('watermark.action.cancel')}
          </button>
        ) : null}
      </div>
    </div>
  );
}
