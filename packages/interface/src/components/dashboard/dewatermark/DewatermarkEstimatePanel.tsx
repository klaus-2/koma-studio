import { useRef, useState } from 'react';
import { Check, Eraser, RotateCcw, Save, ScanSearch, Undo2, Upload } from 'lucide-react';

import { useI18n } from '../../../i18n';
import DewatermarkQwenButton from './DewatermarkQwenButton';
import DewatermarkEstimateClassic from './DewatermarkEstimateClassic';
import DewatermarkEstimateNoir from './DewatermarkEstimateNoir';
import type { DewatermarkController } from './dewatermarkTypes';
import type { DewatermarkSkin } from './dewatermarkToolboxModel';

export interface DewatermarkEstimatePanelProps {
  variant: DewatermarkSkin;
  imagesCount: number;
  busy: boolean;
  controller: DewatermarkController;
}

function CleanerFillButton({ className, controller, disabled }: {
  className: string;
  controller: DewatermarkController;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const { activeImage, activeImageId, boxesByImage } = controller;
  const boxes = activeImageId ? boxesByImage[activeImageId] : undefined;
  const [confirmedBoxes, setConfirmedBoxes] = useState<typeof boxes>();
  const area = boxes?.reduce((total, box) => total + box.width * box.height, 0) ?? 0;
  const large = activeImage && area >= Math.min(activeImage.width * activeImage.height * 0.1, 32_768);
  const confirming = large && confirmedBoxes === boxes;
  const fill = () => {
    if (large && !confirming) {
      setConfirmedBoxes(boxes);
      return;
    }
    setConfirmedBoxes(undefined);
    void controller.handleRepairPage('cleaner');
  };
  return (
    <>
      <button type="button" disabled={disabled} className={className} onClick={fill}>
        <Eraser size={13} aria-hidden="true" /> {t(confirming ? 'dewatermark.repair.fillAnyway' : 'dewatermark.repair.fill')}
      </button>
      {large && (
        <p role="status" className="text-[11px] leading-relaxed text-amber-400">{t('dewatermark.repair.fillWarning')}</p>
      )}
      {confirming && (
        <button type="button" className={className} onClick={() => setConfirmedBoxes(undefined)}>{t('watermark.action.cancel')}</button>
      )}
    </>
  );
}

function PageResultActions({ controller, busy, buttonClass }: {
  controller: DewatermarkController;
  busy: boolean;
  buttonClass: string;
}) {
  const { t } = useI18n();
  const { activeImageId, previewImageId, previewStatus } = controller;
  const repair = controller.results.find((entry) => entry.sourceImageId === activeImageId && entry.matchScore === null);
  if (repair?.previousResult || (!repair && (previewImageId !== activeImageId || previewStatus !== 'cleaned'))) return null;
  const saved = Boolean(repair && repair.savedBase === repair.blob);
  return (
    <div className="flex flex-col gap-1.5" data-tour="dewatermark-page-result">
      <button type="button" disabled={busy || saved} className={buttonClass} onClick={controller.handleSaveResult}>
        {saved ? <Check size={13} aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}
        {t(saved ? 'dewatermark.repair.saved' : 'dewatermark.repair.save')}
      </button>
      <p className="text-[11px] leading-relaxed opacity-80">{t('dewatermark.repair.saveHint')}</p>
      {repair?.undo && (
        <button type="button" disabled={busy} className={buttonClass} onClick={controller.handleUndoRepair}>
          <Undo2 size={13} aria-hidden="true" /> {t('dewatermark.repair.undo')}
        </button>
      )}
      {repair && (
        <button type="button" disabled={busy} className={buttonClass} onClick={controller.handleDiscardRepair}>
          <RotateCcw size={13} aria-hidden="true" /> {t('dewatermark.repair.restore')}
        </button>
      )}
    </div>
  );
}

export default function DewatermarkEstimatePanel(props: DewatermarkEstimatePanelProps) {
  const { t } = useI18n();
  const fileInput = useRef<HTMLInputElement>(null);
  const { activeImageId, alignment, boxesByImage, handleRepairPage } = props.controller;
  const noir = props.variant === 'noir';
  const hasSelection = activeImageId && boxesByImage[activeImageId]?.length;
  const buttonClass = noir
    ? 'panel-cut-sm inline-flex items-center justify-center gap-2 border border-paper/25 p-2 font-mono text-xs disabled:opacity-40'
    : 'koma-btn';
  return (
    <>
      <fieldset disabled={props.busy} className="contents">
        {noir ? <DewatermarkEstimateNoir {...props} /> : <DewatermarkEstimateClassic {...props} />}
      </fieldset>
      {alignment !== 'manual' && props.controller.estimate && (
        <div className="flex flex-col gap-1">
          <button type="button" className={buttonClass} disabled={props.busy} onClick={() => void props.controller.handleLocateAreas()}>
            <ScanSearch size={13} aria-hidden="true" /> {t('dewatermark.repair.find')}
          </button>
          <p className="text-[11px] leading-relaxed opacity-80">{t('dewatermark.repair.findHint')}</p>
        </div>
      )}
      <PageResultActions controller={props.controller} busy={props.busy} buttonClass={buttonClass} />
      <DewatermarkQwenButton
        className={buttonClass}
        busy={props.busy}
        hasSelection={Boolean(hasSelection)}
        controller={props.controller}
      />
      {alignment === 'manual' ? (
        <div className="flex flex-col gap-1.5">
          <CleanerFillButton
            className={buttonClass}
            controller={props.controller}
            disabled={props.busy || props.controller.reviewPending || !hasSelection}
          />
          <button
            type="button"
            disabled={props.busy || props.controller.reviewPending || !hasSelection}
            className={buttonClass}
            onClick={() => fileInput.current?.click()}
          >
            <Upload size={13} aria-hidden="true" /> {t('dewatermark.repair.import')}
          </button>
          <input
            ref={fileInput}
            type="file"
            hidden
            aria-label={t('dewatermark.repair.import')}
            accept="image/png,image/jpeg,image/webp"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void handleRepairPage(file);
            }}
          />
          <p className="text-[11px] leading-relaxed opacity-75">{t('dewatermark.repair.hint')}</p>
        </div>
      ) : null}
    </>
  );
}
