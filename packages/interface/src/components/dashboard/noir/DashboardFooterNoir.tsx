import React, { useEffect, useState, type MouseEvent } from 'react';
import { m } from 'framer-motion';
import { Bug, Globe } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@koma/ui/components/tooltip';
import { FooterStatusMessage } from '../FooterStatusMessage';
import { cn } from '../../../utils/dashboard.utils';
import AioBatchProgressBadge from '../AioBatchProgressBadge';
import AioBatchPausedBadge from '../AioBatchPausedBadge';
import AioStageTimingPanel from '../AioStageTimingPanel';
import { canOpenLogsFolder, openLogsFolderOrReport } from '../../../lib/open-logs-folder';
import FooterMemoryMeter from '../footer/FooterMemoryMeter';
import {
  formatRuntimeBytes,
  useDashboardFooterData,
  type DashboardFooterProps,
} from '../useDashboardFooterData';
import { useAioPipelineStore } from '../../../pages/dashboard/stores/aio-pipeline-store';

const TONE_TEXT: Record<string, string> = {
  info: 'text-paper', success: 'text-mint', error: 'text-crimson',
  warning: 'text-gold', progress: 'text-azure',
};
const WS_TONE: Record<string, string> = {
  idle: 'text-paper-dim border-paper/20', saving: 'text-azure border-azure/40',
  saved: 'text-mint border-mint/40', error: 'text-crimson border-crimson/40',
};
const RT_TONE: Record<string, string> = {
  tensorrt: 'text-crimson border-crimson/40', cuda: 'text-mint border-mint/40',
  legacy: 'text-gold border-gold/40', openvino: 'text-azure border-azure/40',
  cpu: 'text-paper-dim border-paper/20', fallback: 'text-gold border-gold/40',
  error: 'text-crimson border-crimson/40', progress: 'text-azure border-azure/40',
};

const DashboardFooterNoir: React.FC<DashboardFooterProps> = (props) => {
  const {
    miniBackendRuntimeState,
    openBugReportModal,
    openProjectExternalLink,
    projectDiscordUrl,
    projectWebsiteUrl,
    openSettingsOnRuntimeTab,
    memoryStats,
  } = props;
  const [runtimeTooltipOpen, setRuntimeTooltipOpen] = useState(false);
  const {
    t,
    setTonedStatus,
    statusMessageTone,
    processing,
    batchPauseActive,
    progressStore,
    workspaceStatus,
    workspaceStatusDetail,
    runtimeExecutionNotice,
    aioFooterProcessingLabel,
    footerMessage,
    normalizeMessage,
    lastSavedLabel,
    runtimeSourceLabel,
    gpuInfoLabel,
    effectiveFallbackReason,
    runtimeBadge,
    showConfigCta,
  } = useDashboardFooterData(props);

  useEffect(() => { setRuntimeTooltipOpen(!!runtimeExecutionNotice); }, [runtimeExecutionNotice]);
  const handleRuntimeTooltipOpenChange = (next: boolean) => setRuntimeTooltipOpen(runtimeExecutionNotice ? true : next);

  return (
    <footer className="relative flex h-9 shrink-0 items-center gap-3 border-t-2 border-crimson/25 bg-ink-2/90 px-3 backdrop-blur-xl">
      <div className="halftone pointer-events-none absolute inset-0 opacity-30" aria-hidden="true" />

      <div className="relative flex min-w-0 flex-1 items-center gap-2">
        <span className={cn('h-1.5 w-1.5 shrink-0', processing ? 'bg-azure blink-noir' : statusMessageTone === 'error' ? 'bg-crimson blink-noir' : 'bg-mint')} aria-hidden="true" />
        <FooterStatusMessage
          message={footerMessage}
          tone={statusMessageTone}
          textClassName={cn(
            'truncate font-mono text-[11px]',
            processing && aioFooterProcessingLabel
              ? 'text-azure'
              : TONE_TEXT[statusMessageTone] ?? 'text-paper',
          )}
        />
      </div>

      <div className="relative flex shrink-0 items-center gap-2">
        {(processing || batchPauseActive) && (
          <>
            <FooterAioBatchBadge
              className="panel-cut-sm flex max-w-[260px] items-center gap-1.5 border border-azure/40 bg-ink-3/60 px-2 py-1 text-azure"
              labelClassName="truncate font-mono text-[10px] font-semibold uppercase tracking-wider"
            />
            <AioBatchPausedBadge className="panel-cut-sm border border-gold/40 bg-ink-3/60 px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-gold" />
            {processing && (
              <>
                <div className="panel-cut-sm relative flex h-4 w-28 items-center overflow-hidden bg-ink-3">
                  <m.div
                    className="halftone-red absolute inset-y-0 left-0 w-full origin-left bg-crimson"
                    initial={false}
                    animate={{ scaleX: Math.max(0, Math.min(100, progressStore)) / 100 }}
                    transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
                  />
                  <span className="relative z-10 w-full text-center font-mono text-[9px] font-bold text-paper mix-blend-difference">{Math.round(progressStore)}%</span>
                </div>
              </>
            )}
            <AioStageTimingPanel variant="noir" />
            <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-paper/15" />
          </>
        )}
        <TooltipProvider delayDuration={120}>
          <Tooltip>
            <TooltipTrigger asChild>
              <div role="status" aria-live="polite"
                className={cn('panel-cut-sm flex items-center gap-1.5 border bg-ink-3/60 px-2 py-1', WS_TONE[workspaceStatus])}>
                <span className={cn('h-1.5 w-1.5', workspaceStatus === 'saving' && 'blink-noir', {
                  idle: 'bg-paper-dim', saving: 'bg-azure', saved: 'bg-mint', error: 'bg-crimson',
                }[workspaceStatus])} aria-hidden="true" />
                <span className="font-mono text-[10px] font-semibold uppercase tracking-wider">
                  {workspaceStatus === 'saving' ? t('dashboard.footer.workspace.saving')
                    : workspaceStatus === 'saved' ? t('dashboard.footer.workspace.saved')
                      : workspaceStatus === 'error' ? t('dashboard.footer.workspace.error')
                        : t('dashboard.footer.workspace.pending')}
                </span>
              </div>
            </TooltipTrigger>
            <TooltipContent side="top" align="end" className="glass panel-cut-sm border-crimson/30 max-w-xs">
              <div className="kicker mb-1">{t('dashboard.footer.workspace.title')}</div>
              <p className="font-mono text-[11px] text-paper-dim">{normalizeMessage(workspaceStatusDetail)}</p>
              <p className="font-mono text-[11px] text-paper-dim">{t('dashboard.footer.lastSave.label', { time: lastSavedLabel })}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        {runtimeBadge && (
          <TooltipProvider delayDuration={120}>
            <Tooltip open={runtimeTooltipOpen} onOpenChange={handleRuntimeTooltipOpenChange}>
              <TooltipTrigger asChild>
                <div role="status" aria-live="polite" data-testid="dashboard-footer-runtime-badge"
                  className={cn('panel-cut-sm flex items-center gap-1.5 border bg-ink-3/60 px-2 py-1', RT_TONE[runtimeExecutionNotice?.tone ?? runtimeBadge.tone])}>
                  <runtimeBadge.icon size={11} aria-hidden="true" />
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-wider">{runtimeBadge.label}</span>
                </div>
              </TooltipTrigger>
              <TooltipContent side="top" align="end" sideOffset={4} className="glass panel-cut-sm border-crimson/30 max-w-xs">
                <div className="kicker mb-1">{runtimeBadge.title}</div>
                {runtimeExecutionNotice && (
                  <>
                    <p className="font-mono text-[11px] font-bold text-paper">{runtimeExecutionNotice.title}</p>
                    <p className="font-mono text-[11px] text-paper-dim">{runtimeExecutionNotice.detail}</p>
                    {canOpenLogsFolder() && (
                      <button type="button" onClick={() => void openLogsFolderOrReport(() => setTonedStatus(t('diagnostics.openLogsFolderError'), 'error'))}
                        className="font-mono text-[10px] uppercase tracking-wider text-azure underline decoration-azure/40 underline-offset-2 hover:decoration-azure">
                        {t('diagnostics.openLogsFolder')}
                      </button>
                    )}
                    <div className="my-1 border-t border-paper/10" />
                  </>
                )}
                {gpuInfoLabel && <p className="font-mono text-[11px] font-medium text-azure">{gpuInfoLabel}</p>}
                <p className="font-mono text-[11px] text-paper-dim">{runtimeBadge.detail}</p>
                {miniBackendRuntimeState && <p className="font-mono text-[10px] text-paper-dim">{t('dashboard.footer.runtime.source', { value: runtimeSourceLabel(miniBackendRuntimeState.source) })}</p>}
                {miniBackendRuntimeState?.runtimeArchiveUrl && <p className="font-mono text-[10px] text-paper-dim">{t('dashboard.footer.runtime.remoteAvailable')}</p>}
                {effectiveFallbackReason && <p className="font-mono text-[10px] text-crimson">{t('dashboard.footer.runtime.errorReason', { value: effectiveFallbackReason })}</p>}
                {miniBackendRuntimeState?.progress && (
                  <p className="font-mono text-[10px] text-azure">
                    {`${Math.round(miniBackendRuntimeState.progress.percent)}% · ${formatRuntimeBytes(miniBackendRuntimeState.progress.transferredBytes)} / ${formatRuntimeBytes(miniBackendRuntimeState.progress.totalBytes)}`}
                  </p>
                )}
                {miniBackendRuntimeState && miniBackendRuntimeState.maxAttempts > 1 && miniBackendRuntimeState.attempt > 0 && (
                  <p className="font-mono text-[10px] text-paper-dim">{`Attempt ${miniBackendRuntimeState.attempt}/${miniBackendRuntimeState.maxAttempts}`}</p>
                )}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {showConfigCta && (
          <button type="button" onClick={() => openSettingsOnRuntimeTab?.()}
            className="panel-cut-sm border border-gold/40 bg-ink-3/60 px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-gold hover:bg-gold hover:text-ink">
            {t('dashboard.footer.runtime.cpuAlert.cta')}
          </button>
        )}
        {memoryStats && <FooterMemoryMeter {...memoryStats} />}
        <span aria-hidden className="mx-0.5 select-none font-mono text-[10px] text-paper-faint">/</span>
        <TooltipProvider delayDuration={120}>
          <div className="flex items-center gap-1" aria-label={t('dashboard.footer.quickLinks')}>
            <Tooltip>
              <TooltipTrigger asChild>
                <FooterAction onClick={openBugReportModal} aria-label={t('dashboard.footer.bugReport.title')} hoverColor="hover:bg-gold">
                  <Bug size={13} />
                </FooterAction>
              </TooltipTrigger>
              <TooltipContent side="top" align="end" className="glass panel-cut-sm border-gold/30">
                <div className="kicker !text-gold mb-1">{t('dashboard.footer.bugReport.title')}</div>
                <p className="font-mono text-[11px] text-paper-dim">{t('dashboard.footer.bugReport.desc')}</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <FooterAction onClick={(e) => void openProjectExternalLink(e, projectDiscordUrl)} aria-label={t('dashboard.footer.discord.aria')} hoverColor="hover:bg-azure">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true">
                    <path d="M20.317 4.37a19.791 19.791 0 00-4.885-1.515.074.074 0 00-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 00-5.487 0 12.64 12.64 0 00-.617-1.25.077.077 0 00-.079-.037A19.736 19.736 0 003.677 4.37a.07.07 0 00-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 00.031.057 19.9 19.9 0 005.993 3.03.078.078 0 00.084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 00-.041-.106 13.107 13.107 0 01-1.872-.892.077.077 0 01-.008-.128 10.2 10.2 0 00.372-.292.074.074 0 01.077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 01.078.01c.12.098.246.198.373.292a.077.077 0 01-.006.127 12.299 12.299 0 01-1.873.892.077.077 0 00-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 00.084.028 19.839 19.839 0 006.002-3.03.077.077 0 00.032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 00-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
                  </svg>
                </FooterAction>
              </TooltipTrigger>
              <TooltipContent side="top" align="end" className="glass panel-cut-sm border-azure/30">
                <div className="kicker !text-azure mb-1">{t('dashboard.footer.discord.title')}</div>
                <p className="font-mono text-[11px] text-paper-dim">{t('dashboard.footer.discord.desc')}</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <FooterAction onClick={(e) => void openProjectExternalLink(e, projectWebsiteUrl)} aria-label={t('dashboard.footer.website.aria')} hoverColor="hover:bg-crimson">
                  <Globe size={13} />
                </FooterAction>
              </TooltipTrigger>
              <TooltipContent side="top" align="end" className="glass panel-cut-sm border-crimson/30">
                <div className="kicker mb-1">{t('dashboard.footer.website.title')}</div>
                <p className="font-mono text-[11px] text-paper-dim">{t('dashboard.footer.website.desc')}</p>
              </TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>
      </div>
    </footer>
  );
};

const FooterAction = React.forwardRef<HTMLButtonElement, {
  children: React.ReactNode; onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  'aria-label': string; hoverColor: string;
}>(({ children, onClick, hoverColor, ...rest }, ref) => (
  <button
    ref={ref} type="button" onClick={onClick} {...rest}
    className={cn('panel-cut-sm grid h-6 w-6 place-items-center bg-ink-3/60 text-paper-dim transition-colors hover:text-ink', hoverColor)}
  >
    {children}
  </button>
));
FooterAction.displayName = 'FooterAction';

interface FooterAioBatchBadgeProps {
  className?: string;
  labelClassName?: string;
}

function FooterAioBatchBadge({ className, labelClassName }: FooterAioBatchBadgeProps) {
  const aioBatchProgress = useAioPipelineStore((s) => s.aioBatchProgress);
  if (!aioBatchProgress) return null;
  return <AioBatchProgressBadge progress={aioBatchProgress} className={className} labelClassName={labelClassName} />;
}

export default DashboardFooterNoir;
