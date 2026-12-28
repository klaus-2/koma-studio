import { useRef } from 'react';
import { Eraser, Undo2, Upload, WandSparkles } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { useCleanerStore } from '../../../pages/dashboard/stores/cleaner-store';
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

export default function DewatermarkEstimatePanel(props: DewatermarkEstimatePanelProps) {
  const { t } = useI18n();
  const openImageEditModelManager = useCleanerStore((state) => state.openImageEditModelManager);
  const fileInput = useRef<HTMLInputElement>(null);
  const { activeImageId, alignment, boxesByImage, handleRepairPage } = props.controller;
  const hasRepair = props.controller.results.some((entry) => entry.sourceImageId === activeImageId && entry.matchScore === null);
  const noir = props.variant === 'noir';
  const hasSelection = activeImageId && boxesByImage[activeImageId]?.length;
  const buttonClass = noir
    ? 'panel-cut-sm inline-flex items-center justify-center gap-2 border border-paper/25 p-2 font-mono text-xs disabled:opacity-40'
    : 'koma-btn';
  return (
    <>
      {noir ? <DewatermarkEstimateNoir {...props} /> : <DewatermarkEstimateClassic {...props} />}
      {alignment === 'manual' ? (
        <div className="flex flex-col gap-1.5">
          <button
            type="button"
            disabled={props.busy || !hasSelection}
            className={buttonClass}
            onClick={() => void handleRepairPage('cleaner')}
          >
            <Eraser size={13} aria-hidden="true" /> {t('dewatermark.repair.fill')}
          </button>
          <button
            type="button"
            disabled={props.busy || !hasSelection}
            className={buttonClass}
            onClick={() => void handleRepairPage('qwen')}
          >
            <WandSparkles size={13} aria-hidden="true" /> {t('dewatermark.repair.qwen')}
          </button>
          <div className="text-[11px] leading-relaxed">
            <p className="opacity-75">{t('dewatermark.repair.qwenHint')}</p>
            <p className="opacity-75">{t('dewatermark.repair.qwenLicense')}</p>
            <button
              type="button"
              className="underline underline-offset-2 disabled:opacity-50"
              disabled={props.busy}
              onClick={() => openImageEditModelManager('cleaner')}
            >
              {t('dewatermark.repair.manage')}
            </button>
          </div>
          {hasRepair ? (
            <button type="button" disabled={props.busy} className={buttonClass} onClick={props.controller.handleDiscardRepair}>
              <Undo2 size={13} aria-hidden="true" /> {t('dewatermark.repair.discard')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={props.busy || !hasSelection}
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
