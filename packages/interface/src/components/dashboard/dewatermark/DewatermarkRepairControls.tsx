import { useState } from 'react';
import { Eraser, ShieldCheck, WandSparkles } from 'lucide-react';

import { useI18n } from '../../../i18n';
import { NoirSelect, NoirToggle } from '../../noir-panels/NoirPrimitives';
import type { DewatermarkEstimatePanelProps } from './DewatermarkEstimatePanel';
import DewatermarkQwenButton from './DewatermarkQwenButton';
import { isLargeFill } from './dewatermarkSelection';
import type { DewatermarkController, RepairModel } from './dewatermarkTypes';

type RepairProps = Pick<DewatermarkEstimatePanelProps, 'busy' | 'controller' | 'variant'> & { className: string };

function RepairButton({ controller, busy, className, model, batch }: Omit<RepairProps, 'variant'> & {
  model: RepairModel;
  batch: boolean;
}) {
  const { t } = useI18n();
  const { activeImage, activeImageId, boxesByImage, batchIncludedIds, results } = controller;
  const boxes = activeImageId ? boxesByImage[activeImageId] : undefined;
  const pending = controller.pendingByModel[model];
  const disabled = busy || controller.reviewPending || (batch ? !pending : !boxes?.length);
  const large = model === 'cleaner' && (batch ? controller.largeCleanerBatch : activeImage && isLargeFill(activeImage, boxes));
  const [confirmed, setConfirmed] = useState<Pick<DewatermarkController, 'boxesByImage' | 'batchIncludedIds' | 'activeImageId' | 'results'>>();
  const confirming = large && confirmed?.boxesByImage === boxesByImage && confirmed.results === results &&
    (batch ? confirmed.batchIncludedIds === batchIncludedIds : confirmed.activeImageId === activeImageId);
  const repaired = results.some((entry) => entry.sourceImageId === activeImageId && entry.status === 'cleaned');
  const Icon = model === 'qwen' ? WandSparkles : Eraser;
  const run = () => {
    if (large && !confirming) {
      setConfirmed({ boxesByImage, batchIncludedIds, activeImageId, results });
      return;
    }
    setConfirmed(undefined);
    if (batch) void controller.handleRepairPage(model, true);
    else void controller.handleRepairPage(model);
  };
  const modelName = model === 'qwen' ? 'Qwen' : 'Cleaner';
  const label = batch
    ? t('dewatermark.repair.batch', { count: pending, model: modelName })
    : repaired ? t('dewatermark.repair.redoPage', { model: modelName })
      : t(model === 'qwen' ? 'dewatermark.repair.qwen' : 'dewatermark.repair.fill');
  return (
    <>
      <button type="button" className={className} disabled={disabled} onClick={run}>
        <Icon size={13} aria-hidden="true" /> {confirming ? t('dewatermark.repair.fillAnyway') : label}
      </button>
      {confirming && (
        <>
          <p role="status" className="text-[11px] leading-relaxed text-amber-400">{t('dewatermark.repair.fillWarning')}</p>
          <button type="button" className={className} onClick={() => setConfirmed(undefined)}>{t('watermark.action.cancel')}</button>
        </>
      )}
    </>
  );
}

function BatchScope({ controller, busy, variant, model }: Omit<RepairProps, 'className'> & { model: RepairModel }) {
  const { t } = useI18n();
  const included = controller.batchIncludedIds.length;
  const pending = controller.pendingByModel[model];
  const all = t('dewatermark.qwen.includeAll');
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={busy || !controller.boxedPageCount}>
      {variant === 'noir' ? (
        <NoirToggle checked={controller.allBoxed} onChange={controller.toggleAllBoxedPages}>{all}</NoirToggle>
      ) : (
        <label className="koma-wm-checkbox">
          <input type="checkbox" checked={controller.allBoxed} onChange={controller.toggleAllBoxedPages} />
          <span>{all}</span>
        </label>
      )}
      <div className="flex items-center justify-between gap-1 text-[11px] leading-relaxed">
        <span role="status">{t('dewatermark.qwen.summary', { included, done: included - pending, pending })}</span>
        <button type="button" className="shrink-0 underline disabled:opacity-50" disabled={!included} onClick={controller.clearBatchIncluded}>
          {t('dewatermark.qwen.clearIncluded')}
        </button>
      </div>
    </fieldset>
  );
}

export default function DewatermarkRepairControls(props: RepairProps) {
  const { t } = useI18n();
  const { controller, busy, className, variant } = props;
  const [model, setModel] = useState<RepairModel>('cleaner');
  const Select = variant === 'noir' ? NoirSelect : 'select';
  const actions = (
    <div className="flex flex-col gap-1.5" key={model}>
      <button type="button" className={className} disabled={busy || !controller.activeImageId}
        aria-pressed={controller.protecting} onClick={controller.toggleProtection}>
        <ShieldCheck size={13} aria-hidden="true" className="text-emerald-400" />
        {t(controller.protecting ? 'dewatermark.repair.doneProtecting' : 'dewatermark.repair.protect')}
      </button>
      {controller.protecting && <p role="status" className="text-[11px] text-emerald-400">{t('dewatermark.repair.protectHint')}</p>}
      <RepairButton {...props} model={model} batch={false} />
      <BatchScope {...props} model={model} />
      <RepairButton {...props} model={model} batch />
      <p className="text-[11px] leading-relaxed opacity-75">{t('dewatermark.qwen.hint', { count: controller.batchSuggestedPages })}</p>
    </div>
  );
  return (
    <div data-tour="dewatermark-repair" className="flex min-w-0 flex-col gap-2">
      <label className={variant === 'noir' ? 'flex flex-col gap-1 font-mono text-xs text-paper' : 'koma-wm-field'}>
        {t('dewatermark.repair.model')}
        <Select value={model} disabled={busy} onChange={(event) => {
          const value = event.target.value;
          if (value === 'qwen' || value === 'cleaner') setModel(value);
        }}>
          <option value="cleaner">Cleaner</option>
          <option value="qwen">Qwen-Image</option>
        </Select>
      </label>
      {model === 'qwen'
        ? <DewatermarkQwenButton busy={busy} className={className}>{actions}</DewatermarkQwenButton>
        : actions}
    </div>
  );
}
