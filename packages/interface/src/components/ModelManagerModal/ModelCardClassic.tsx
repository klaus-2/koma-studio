import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  RefreshCcw,
  Star,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../../i18n';

import type { ModelInstallState } from '../../models/types';
import {
  isDownloadOnlyModel,
  modelStageLabel,
} from '../../models/translation-models-registry';
import { useEffectiveHardware } from '../../hooks/useEffectiveHardware';
import {
  evaluateKomaModel,
  usesUnifiedMemory,
  type ModelEvaluation,
} from '../../models/hardware-compatibility';
import { buildCardBenchmarkSummary } from './modelCardMeta';
import { ClassicHardwareFitStrip } from './ModelCardClassicParts';
import { ModelCardQualityBadge } from './ModelQualityBadge';
import { getHighlightChipClass } from './qualityBadgeTokens';
import { ModelInfoTooltipClassic } from './ModelInfoTooltipClassic';
import { ModelProgressBarClassic } from './ModelProgressBarClassic';
import styles from './styles.module.css';

export interface ModelCardProps {
  entry: ModelInstallState;
  evaluation?: ModelEvaluation;
  sourceLanguage?: string | null;
  targetLanguage?: string | null;
  focused?: boolean;
  selected?: boolean;
  selectable?: boolean;
  onInstall: (modelId: string) => Promise<void>;
  onUpdate: (modelId: string) => Promise<void>;
  onUninstall: (modelId: string) => Promise<void>;
  onRetry: (modelId: string) => Promise<void>;
  onCancel: (modelId: string) => Promise<void>;
  onSelect?: (modelId: string) => void;
}

export const ModelCardClassic = ({
  entry,
  evaluation: passedEvaluation,
  sourceLanguage,
  targetLanguage,
  focused = false,
  selected = false,
  selectable = true,
  onInstall,
  onUpdate,
  onUninstall,
  onRetry,
  onCancel,
  onSelect,
}: ModelCardProps) => {
  const { t, translateDynamic } = useI18n();
  const { model } = entry;
  const { effectiveHardware } = useEffectiveHardware();
  const evaluation =
    passedEvaluation ??
    evaluateKomaModel(model, effectiveHardware, { sourceLanguage, targetLanguage });
  const aboveHardware = evaluation.aboveHardware;
  const isRecommended = evaluation.recommendedForHardware && !aboveHardware;
  const usesRamPool =
    usesUnifiedMemory(effectiveHardware) || effectiveHardware.estimatedVRAM === null;
  const bench = buildCardBenchmarkSummary(model, sourceLanguage, targetLanguage);

  const isActive =
    entry.status === 'downloading' ||
    entry.status === 'queued' ||
    entry.status === 'verifying';
  const isExtension = model.modelRole === 'extension';
  const isInstalledStatus =
    entry.status === 'installed' || entry.status === 'update_available';
  const canSelect = selectable && !isExtension && isInstalledStatus;

  const statusBadge = (() => {
    if (selected && isInstalledStatus) {
      return (
        <span className={styles.statusInstalled}>
          <CheckCircle2 size={11} aria-hidden="true" /> {t('modelCard.status.selected')}
        </span>
      );
    }
    if (entry.status === 'installed') {
      return (
        <span className={styles.statusInstalled}>
          v{entry.installedVersion ?? model.version}
        </span>
      );
    }
    if (entry.status === 'update_available') {
      return (
        <span className={styles.statusUpdate}>
          <AlertTriangle size={11} aria-hidden="true" /> v{model.version}
        </span>
      );
    }
    if (entry.status === 'failed') {
      return (
        <span className={styles.statusFailed}>
          <XCircle size={11} aria-hidden="true" /> {t('modelCard.status.failed')}
        </span>
      );
    }
    if (entry.status === 'verifying')
      return <span className={styles.statusPending}>{t('modelCard.status.verifying')}</span>;
    if (entry.status === 'queued')
      return <span className={styles.statusPending}>{t('modelCard.status.queued')}</span>;
    if (entry.status === 'downloading') {
      const done = (entry.progress?.percent ?? 0) >= 100;
      return (
        <span className={styles.statusPending}>
          {t(done ? 'modelCard.status.installing' : 'modelCard.status.downloading')}
        </span>
      );
    }
    if (entry.status === 'cancelled')
      return <span className={styles.statusNeutral}>{t('modelCard.status.cancelled')}</span>;
    if (entry.status === 'incomplete') {
      const progressText =
        entry.presentFiles != null && entry.expectedFiles != null
          ? ` (${t('modelCard.status.incompleteProgress', {
              present: entry.presentFiles,
              total: entry.expectedFiles,
            })})`
          : '';
      return (
        <span className={styles.statusFailed} title={entry.failureReason ?? undefined}>
          {t('modelCard.status.incomplete')}
          {progressText}
        </span>
      );
    }
    return <span className={styles.statusNeutral}>{t('modelCard.status.notInstalled')}</span>;
  })();

  const actionButton = (() => {
    if (isActive) {
      return (
        <button type="button" className={styles.warningButton} onClick={() => void onCancel(model.id)}>
          {t('modelCard.action.cancel')}
        </button>
      );
    }
    if (entry.status === 'installed') {
      return (
        <button type="button" className={styles.ghostButton} onClick={() => void onUninstall(model.id)}>
          <Trash2 size={12} aria-hidden="true" /> {t('modelCard.action.remove')}
        </button>
      );
    }
    if (entry.status === 'update_available') {
      return (
        <button type="button" className={styles.primaryButton} onClick={() => void onUpdate(model.id)}>
          <RefreshCcw size={12} aria-hidden="true" /> {t('modelCard.action.update')}
        </button>
      );
    }
    if (entry.status === 'incomplete') {
      return (
        <>
          <button type="button" className={styles.primaryButton} onClick={() => void onInstall(model.id)}>
            <RefreshCcw size={12} aria-hidden="true" /> {t('modelCard.action.resume')}
          </button>
          <button type="button" className={styles.ghostButton} onClick={() => void onUninstall(model.id)}>
            <Trash2 size={12} aria-hidden="true" /> {t('modelCard.action.remove')}
          </button>
        </>
      );
    }
    if (entry.status === 'failed' || entry.status === 'cancelled') {
      return (
        <button type="button" className={styles.primaryButton} onClick={() => void onRetry(model.id)}>
          <RefreshCcw size={12} aria-hidden="true" /> {t('modelCard.action.retry')}
        </button>
      );
    }
    return (
      <button type="button" className={styles.primaryButton} onClick={() => void onInstall(model.id)}>
        <Download size={12} aria-hidden="true" /> {t('modelCard.action.install')}
      </button>
    );
  })();

  return (
    <article
      className={[styles.modelCard, focused ? styles.modelCardFocused : '']
        .filter(Boolean)
        .join(' ')}
    >
      <header className={styles.modelCardHeader}>
        <div className={styles.modelCardIdentity}>
          <div className={styles.modelCardTitleRow}>
            <h4 className={styles.modelCardTitle}>{model.name}</h4>
            {isRecommended && (
              <span className={styles.recommendedBadge}>
                <Star size={8} aria-hidden="true" /> {t('modelCard.recommended')}
              </span>
            )}
            {isExtension && (
              <span className={styles.flagChip} title={t('modelManager.sections.extensionsSubtitle')}>
                {t('modelCard.badge.autoExtension')}
              </span>
            )}
            {isDownloadOnlyModel(model) && (
              <span className={styles.flagChip} title={t('modelCard.badge.downloadOnly')}>
                {t('modelCard.badge.downloadOnly')}
              </span>
            )}
            {model.nonCommercial && (
              <span className={styles.flagChipWarn} title={t('modelCard.badge.nonCommercialHint')}>
                {t('modelCard.badge.nonCommercial')}
              </span>
            )}
          </div>
          <p className={styles.modelCardMeta}>
            <span>{modelStageLabel(model.stage)}</span>
            <span className={styles.metaDot} aria-hidden="true" />
            <span>{model.requirements.gpu ? t('modelCard.hardware.gpu') : t('modelCard.hardware.cpu')}</span>
            <span className={styles.metaDot} aria-hidden="true" />
            <span>{model.fileSize}</span>
          </p>
        </div>
      </header>

      {bench.badge && (
        <div className={styles.benchmarkStrip}>
          <div className={styles.benchmarkRow}>
            <ModelCardQualityBadge
              model={model}
              skin="classic"
              sourceLanguage={sourceLanguage}
              targetLanguage={targetLanguage}
            />
            {bench.latencyText && (
              <span className={styles.benchmarkMetaItem}>
                <Clock size={10} aria-hidden="true" /> {bench.latencyText}
              </span>
            )}
            {bench.hasFailedPages && bench.badge.failedPages && bench.badge.coveredPages && (
              <span className={styles.benchmarkFailChip}>
                <AlertTriangle size={10} aria-hidden="true" />
                {t('modelCard.benchmark.failedPagesShort', {
                  failed: bench.badge.failedPages,
                  total: bench.badge.coveredPages,
                })}
              </span>
            )}
            {bench.pendingHumanReview && (
              <span className={styles.benchmarkReviewChip}>
                {t('modelCard.benchmark.pendingReviewShort')}
              </span>
            )}
            {bench.overallFallbackScore !== null && (
              <span className={styles.benchmarkMetaItem}>
                {t('modelCard.benchmark.overallRef', {
                  score: bench.overallFallbackScore.toFixed(2),
                })}
              </span>
            )}
          </div>

          {bench.languageHighlights.length > 0 && (
            <div className={styles.langChipRow} aria-label={t('modelCard.benchmark.byLanguageTitle')}>
              {bench.languageHighlights.map((item) => (
                <span
                  key={item.code}
                  className={getHighlightChipClass('classic', item.rating)}
                  title={`${item.label}: ${item.score.toFixed(2)} (${item.pages}p)`}
                >
                  {item.label} {item.score.toFixed(2)}
                </span>
              ))}
              {bench.hiddenHighlightsCount > 0 && (
                <span className={styles.langChipMore}>
                  {t('modelCard.benchmark.moreLanguages', { count: bench.hiddenHighlightsCount })}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <ClassicHardwareFitStrip evaluation={evaluation} usesRamPool={usesRamPool} />

      <p className={styles.modelCardDescription}>{translateDynamic(model.description)}</p>

      {entry.progress && isActive && (
        <ModelProgressBarClassic
          progress={entry.progress}
          onCancel={() => void onCancel(model.id)}
        />
      )}

      <div className={styles.modelCardFooter}>
        <div className={styles.statusSlot}>{statusBadge}</div>
        <div className={styles.actionsSlot}>
          {isExtension && isInstalledStatus && (
            <span className={styles.headerChipInstalled}>
              <CheckCircle2 size={10} aria-hidden="true" /> {t('modelCard.status.activeAutomatically')}
            </span>
          )}
          {canSelect && (
            <button
              type="button"
              className={styles.ghostButton}
              onClick={() => onSelect?.(model.id)}
              disabled={selected}
            >
              {selected ? (
                <>
                  <CheckCircle2 size={11} aria-hidden="true" /> {t('modelCard.action.active')}
                </>
              ) : (
                t('modelCard.action.use')
              )}
            </button>
          )}
          {actionButton}
          <ModelInfoTooltipClassic
            model={model}
            sourceLanguage={sourceLanguage}
            targetLanguage={targetLanguage}
          />
        </div>
      </div>

      {entry.error && (
        <p className={styles.errorText}>
          {entry.errorCode
            ? t(`modelManager.downloadError.${entry.errorCode}`)
            : translateDynamic(entry.error)}
        </p>
      )}
    </article>
  );
};

export default ModelCardClassic;
