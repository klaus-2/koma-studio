import { useEffect, useState } from 'react';
import { Download, ShieldCheck, WandSparkles } from 'lucide-react';

import { useModelManagerLiveState } from '../../../hooks/useModelManager';
import { useI18n } from '../../../i18n';
import { useDashboardModelsActions } from '../../../pages/dashboard/context/DashboardActionsContext';
import { QWEN_TURBO_ID } from '../../../utils/imageEditLocalModels';
import { checkQwenAvailability } from './dewatermarkApi';
import type { DewatermarkController } from './dewatermarkTypes';

interface QwenButtonProps {
  busy: boolean;
  hasSelection: boolean;
  className: string;
  controller: DewatermarkController;
}

function InstalledQwen({ busy, hasSelection, className, controller, onInstall }: QwenButtonProps & {
  onInstall: () => void;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<'checking' | 'ready' | 'missing' | 'error'>('checking');
  const [attempt, setAttempt] = useState(0);
  const repaired = controller.results.some((entry) => entry.sourceImageId === controller.activeImageId && entry.status === 'cleaned');
  useEffect(() => {
    const request = new AbortController();
    void checkQwenAvailability(QWEN_TURBO_ID, request.signal).then((ready) => {
      if (!request.signal.aborted) setState(ready ? 'ready' : 'missing');
    }).catch(() => {
      if (!request.signal.aborted) setState('error');
    });
    return () => request.abort();
  }, [attempt]);

  if (state === 'checking') return <button type="button" className={className} disabled>{t('modelManager.modal.checking')}</button>;
  if (state === 'error') {
    return (
      <button type="button" className={className} disabled={busy} onClick={() => {
        setState('checking');
        setAttempt((current) => current + 1);
      }}>
        Qwen-Image · {t('modelManager.actions.retry')}
      </button>
    );
  }
  if (state === 'missing') {
    return (
      <button type="button" className={className} disabled={busy} onClick={onInstall}>
        <Download size={13} aria-hidden="true" /> {t('dewatermark.repair.complete')}
      </button>
    );
  }
  return (
    <>
      <button type="button" className={className} disabled={busy || !controller.activeImageId} aria-pressed={controller.protecting} onClick={controller.toggleProtection}>
        <ShieldCheck size={13} aria-hidden="true" className="text-emerald-400" />
        {t(controller.protecting ? 'dewatermark.repair.doneProtecting' : 'dewatermark.repair.protect')}
      </button>
      {controller.protecting && <p role="status" className="text-[11px] text-emerald-400">{t('dewatermark.repair.protectHint')}</p>}
      <button type="button" className={className} disabled={busy || controller.reviewPending || !hasSelection} onClick={() => void controller.handleRepairPage('qwen')}>
        <WandSparkles size={13} aria-hidden="true" />
        {t(repaired ? 'dewatermark.repair.redoPage' : 'dewatermark.repair.qwen')}
      </button>
      <p className="text-[11px] leading-relaxed opacity-80">
        {t('dewatermark.qwen.summary', {
          included: controller.qwenIncludedIds.length,
          suggested: controller.qwenSuggestedPages,
        })}
      </p>
      <button
        type="button"
        className={className}
        disabled={busy || controller.boxedPageCount === 0}
        onClick={controller.includeAllBoxedPages}
      >
        {t('dewatermark.qwen.includeAll')}
      </button>
      <button
        type="button"
        className={className}
        disabled={busy || controller.qwenIncludedIds.length === 0}
        onClick={controller.clearQwenIncluded}
      >
        {t('dewatermark.qwen.clearIncluded')}
      </button>
      <p className="text-[11px] leading-relaxed opacity-80">{t('dewatermark.qwen.hint')}</p>
      {controller.qwenPendingPages > 0 && (
        <button
          type="button"
          className={className}
          disabled={busy || controller.reviewPending}
          onClick={() => void controller.handleRepairPage('qwen', true)}
        >
          {t('dewatermark.repair.batch', { count: controller.qwenPendingPages })}
        </button>
      )}
    </>
  );
}

export default function DewatermarkQwenButton(props: QwenButtonProps) {
  const { t } = useI18n();
  const { installTranslationModel, cancelTranslationModel } = useDashboardModelsActions();
  const { entries } = useModelManagerLiveState();
  const entry = entries[QWEN_TURBO_ID];
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = entry?.status;
  const ready = status === 'installed' || status === 'update_available';
  const downloading = status === 'downloading' || status === 'verifying' || status === 'queued';
  const progress = entry?.progress?.percent;
  const action = async (cancel: boolean) => {
    setPending(true);
    setError(null);
    try {
      if (cancel) await cancelTranslationModel(QWEN_TURBO_ID);
      else await installTranslationModel(QWEN_TURBO_ID);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('modelManager.downloadError.unknown'));
    } finally {
      setPending(false);
    }
  };
  const message = error ?? (status === 'failed' ? entry?.error || t('modelManager.downloadError.unknown') : null);
  return (
    <div className="flex min-w-0 flex-col gap-1" data-tour="dewatermark-qwen">
      {downloading ? (
        <>
          <span role="status" className="text-[11px]">
            Qwen-Image · {t(`modelManager.status.${status}`)} {progress != null && Math.round(progress) + '%'}
          </span>
          <progress aria-label="Qwen-Image" className="w-full" value={progress ?? undefined} max={100} />
          <button type="button" disabled={pending} className={props.className} onClick={() => void action(true)}>
            {t('watermark.action.cancel')}
          </button>
        </>
      ) : ready ? (
        <InstalledQwen {...props} busy={props.busy || pending} onInstall={() => void action(false)} />
      ) : (
        <button type="button" className={props.className} disabled={props.busy || pending || !entry} onClick={() => void action(false)}>
          <Download size={13} aria-hidden="true" /> {t('dewatermark.repair.install')}
        </button>
      )}
      {message && <p role="alert" className="text-[11px] break-words">{message}</p>}
      <p className="text-[11px] leading-relaxed opacity-80">{t('dewatermark.repair.qwenHint')}</p>
      <p className="text-[11px] leading-relaxed opacity-80">{t('dewatermark.repair.qwenLicense')}</p>
    </div>
  );
}
