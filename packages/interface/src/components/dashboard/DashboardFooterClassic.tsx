import React, { useState } from 'react';
import { Bug, Globe } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@koma/ui/components/tooltip";
import { FooterStatusMessage } from './FooterStatusMessage';
import AioBatchProgressBadge from './AioBatchProgressBadge';
import AioBatchPausedBadge from './AioBatchPausedBadge';
import AioStageTimingPanel from './AioStageTimingPanel';
import { canOpenLogsFolder, openLogsFolderOrReport } from '../../lib/open-logs-folder';
import FooterMemoryMeter from './footer/FooterMemoryMeter';
import {
  formatRuntimeBytes,
  useDashboardFooterData,
  type DashboardFooterProps,
} from './useDashboardFooterData';
import { useAioPipelineStore } from '../../pages/dashboard/stores/aio-pipeline-store';

const DashboardFooterClassic: React.FC<DashboardFooterProps> = (props) => {
  const {
    miniBackendRuntimeState,
    openBugReportModal,
    openProjectExternalLink,
    projectDiscordUrl,
    projectWebsiteUrl,
    openSettingsOnRuntimeTab,
    memoryStats,
  } = props;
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
    runtimeBadge,
    showConfigCta,
  } = useDashboardFooterData(props);

  const [runtimeTooltipOpen, setRuntimeTooltipOpen] = useState(false);

  const [prevNotice, setPrevNotice] = useState(runtimeExecutionNotice);
  if (prevNotice !== runtimeExecutionNotice) {
    setPrevNotice(runtimeExecutionNotice);
    if (!runtimeExecutionNotice) setRuntimeTooltipOpen(false);
  }
  const tooltipOpen = runtimeExecutionNotice
    ? true
    : runtimeTooltipOpen;

  const handleRuntimeTooltipOpenChange = (nextOpen: boolean) => {
    if (runtimeExecutionNotice) {
      return;
    }
    setRuntimeTooltipOpen(nextOpen);
  };

  return (
    <footer className="koma-footerbar">
      <FooterStatusMessage
        message={footerMessage}
        tone={statusMessageTone}
        textClassName={`koma-footerbar__msg ${processing && aioFooterProcessingLabel ? 'koma-footerbar__msg--processing' : `koma-footerbar__msg--${statusMessageTone}`}`}
      />
      <div className="koma-footerbar__right">
        {(processing || batchPauseActive) && (
          <>
            <FooterAioBatchBadge
              className="koma-footerbar__workspace koma-footerbar__stage"
              labelClassName="koma-footerbar__workspaceLabel koma-footerbar__stageLabel"
            />
            <AioBatchPausedBadge className="koma-footerbar__workspace koma-footerbar__workspace--saving koma-footerbar__workspaceLabel" />
            {processing && (
              <div className="koma-footerbar__progress">
                <div
                  className="koma-footerbar__progressBar"
                  style={{ "--p": Math.round(progressStore) / 100 } as React.CSSProperties}
                />
                <span className="koma-footerbar__meta">{Math.round(progressStore)}%</span>
              </div>
            )}
            <AioStageTimingPanel />
            <span aria-hidden="true" className="koma-footerbar__divider" />
          </>
        )}
        <TooltipProvider delayDuration={120}>
          <Tooltip>
            <TooltipTrigger asChild>
              <div
                className={`koma-footerbar__workspace koma-footerbar__workspace--${workspaceStatus}`}
                role="status"
                aria-live="polite"
              >
                <span className="koma-footerbar__workspaceDot" aria-hidden="true" />
                <span className="koma-footerbar__workspaceLabel">
                  {workspaceStatus === 'saving'
                    ? t('dashboard.footer.workspace.saving')
                    : workspaceStatus === 'saved'
                      ? t('dashboard.footer.workspace.saved')
                      : workspaceStatus === 'error'
                        ? t('dashboard.footer.workspace.error')
                        : t('dashboard.footer.workspace.pending')}
                </span>
              </div>
            </TooltipTrigger>
            <TooltipContent
              side="top"
              align="end"
              className="koma-footerbar__tooltip"
            >
              <div className="koma-footerbar__tooltipTitle">
                {t('dashboard.footer.workspace.title')}
              </div>
              <p>{normalizeMessage(workspaceStatusDetail)}</p>
              <p>{t('dashboard.footer.lastSave.label', { time: lastSavedLabel })}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        {runtimeBadge && (
          <TooltipProvider delayDuration={120}>
            <Tooltip
              open={tooltipOpen}
              onOpenChange={handleRuntimeTooltipOpenChange}
            >
              <TooltipTrigger asChild>
                <div
                  className={`koma-footerbar__workspace koma-footerbar__runtime koma-footerbar__runtime--${runtimeExecutionNotice?.tone ?? runtimeBadge.tone}`}
                  role="status"
                  aria-live="polite"
                  data-testid="dashboard-footer-runtime-badge"
                >
                  <span
                    className="koma-footerbar__runtimeIcon"
                    aria-hidden="true"
                  >
                    <runtimeBadge.icon size={12} />
                  </span>
                  <span className="koma-footerbar__workspaceLabel">
                    {runtimeBadge.label}
                  </span>
                </div>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                align="end"
                sideOffset={4}
                className="koma-footerbar__tooltip"
              >
                <div className="koma-footerbar__tooltipTitle">{runtimeBadge.title}</div>
                {runtimeExecutionNotice ? (
                  <>
                    <p style={{ fontWeight: 700 }}>{runtimeExecutionNotice.title}</p>
                    <p>{runtimeExecutionNotice.detail}</p>
                    {canOpenLogsFolder() && (
                      <button
                        type="button"
                        className="koma-btn koma-btn--ghost koma-btn--sm"
                        onClick={() => {
                          void openLogsFolderOrReport(() => {
                            setTonedStatus(t('diagnostics.openLogsFolderError'), 'error');
                          });
                        }}
                      >
                        {t('diagnostics.openLogsFolder')}
                      </button>
                    )}
                    <div className="koma-footerbar__tooltipDivider" />
                  </>
                ) : null}
                {gpuInfoLabel && <p style={{ fontWeight: 500 }}>{gpuInfoLabel}</p>}
                <p>{runtimeBadge.detail}</p>
                {miniBackendRuntimeState ? (
                  <p>{t('dashboard.footer.runtime.source', { value: runtimeSourceLabel(miniBackendRuntimeState.source) })}</p>
                ) : null}
                {miniBackendRuntimeState?.runtimeArchiveUrl && (
                  <p>{t('dashboard.footer.runtime.remoteAvailable')}</p>
                )}
                {miniBackendRuntimeState?.lastError && (
                  <p>{t('dashboard.footer.runtime.errorReason', { value: miniBackendRuntimeState.lastError })}</p>
                )}
                {miniBackendRuntimeState?.progress && (
                  <p>
                    {`${Math.round(miniBackendRuntimeState.progress.percent)}% · ${formatRuntimeBytes(miniBackendRuntimeState.progress.transferredBytes)} / ${formatRuntimeBytes(miniBackendRuntimeState.progress.totalBytes)}`}
                  </p>
                )}
                {miniBackendRuntimeState && miniBackendRuntimeState.maxAttempts > 1 && miniBackendRuntimeState.attempt > 0 && (
                  <p>{`Attempt ${miniBackendRuntimeState.attempt}/${miniBackendRuntimeState.maxAttempts}`}</p>
                )}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {showConfigCta && (
          <button
            type="button"
            className="koma-btn koma-btn--ghost koma-btn--sm"
            onClick={() => openSettingsOnRuntimeTab?.()}
          >
            {t('dashboard.footer.runtime.cpuAlert.cta')}
          </button>
        )}
        {memoryStats && <FooterMemoryMeter {...memoryStats} />}
        <TooltipProvider delayDuration={120}>
          <div className="koma-footerbar__actions" aria-label={t('dashboard.footer.quickLinks')}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="koma-footerbar__link koma-footerbar__action koma-footerbar__action--bug koma-iconbtn koma-iconbtn--xs"
                  onClick={openBugReportModal}
                  aria-label={t('dashboard.footer.bugReport.title')}
                >
                  <Bug size={14} />
                </button>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                align="end"
                className="koma-footerbar__tooltip"
              >
                <div className="koma-footerbar__tooltipTitle">{t('dashboard.footer.bugReport.title')}</div>
                <p>{t('dashboard.footer.bugReport.desc')}</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="koma-footerbar__link koma-footerbar__action koma-footerbar__action--discord koma-iconbtn koma-iconbtn--xs"
                  onClick={(event) =>
                    void openProjectExternalLink(event, projectDiscordUrl)
                  }
                  aria-label={t('dashboard.footer.discord.aria')}
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="14"
                    height="14"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <path d="M20.317 4.37a19.791 19.791 0 00-4.885-1.515.074.074 0 00-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 00-5.487 0 12.64 12.64 0 00-.617-1.25.077.077 0 00-.079-.037A19.736 19.736 0 003.677 4.37a.07.07 0 00-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 00.031.057 19.9 19.9 0 005.993 3.03.078.078 0 00.084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 00-.041-.106 13.107 13.107 0 01-1.872-.892.077.077 0 01-.008-.128 10.2 10.2 0 00.372-.292.074.074 0 01.077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 01.078.01c.12.098.246.198.373.292a.077.077 0 01-.006.127 12.299 12.299 0 01-1.873.892.077.077 0 00-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 00.084.028 19.839 19.839 0 006.002-3.03.077.077 0 00.032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 00-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.095 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
                  </svg>
                </button>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                align="end"
                className="koma-footerbar__tooltip"
              >
                <div className="koma-footerbar__tooltipTitle">
                  {t('dashboard.footer.discord.title')}
                </div>
                <p>{t('dashboard.footer.discord.desc')}</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="koma-footerbar__link koma-footerbar__action koma-footerbar__action--website koma-iconbtn koma-iconbtn--xs"
                  onClick={(event) =>
                    void openProjectExternalLink(event, projectWebsiteUrl)
                  }
                  aria-label={t('dashboard.footer.website.aria')}
                >
                  <Globe size={14} />
                </button>
              </TooltipTrigger>
              <TooltipContent
                side="top"
                align="end"
                className="koma-footerbar__tooltip"
              >
                <div className="koma-footerbar__tooltipTitle">
                  {t('dashboard.footer.website.title')}
                </div>
                <p>{t('dashboard.footer.website.desc')}</p>
              </TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>
      </div>
    </footer>
  );
};

interface FooterAioBatchBadgeProps {
  className?: string;
  labelClassName?: string;
}

function FooterAioBatchBadge({ className, labelClassName }: FooterAioBatchBadgeProps) {
  const aioBatchProgress = useAioPipelineStore((s) => s.aioBatchProgress);
  if (!aioBatchProgress) return null;
  return <AioBatchProgressBadge progress={aioBatchProgress} className={className} labelClassName={labelClassName} />;
}

export default DashboardFooterClassic;
