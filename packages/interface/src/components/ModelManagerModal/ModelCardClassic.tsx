import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCcw,
  Trash2,
  XCircle,
  Zap,
  Star,
} from 'lucide-react';
import { useI18n } from '../../i18n';

import type { ModelInstallState } from '../../models/types';
import {
  isDownloadOnlyModel,
  modelStageLabel,
} from '../../models/translation-models-registry';
import { useEffectiveHardware } from '../../hooks/useEffectiveHardware';
import {
  GRADES,
  evaluateKomaModel,
  getMemoryUsageStyle,
  getToksStyle,
  usesUnifiedMemory,
  type ModelEvaluation,
} from '../../models/hardware-compatibility';
import { isUntestedModel } from '../../models/untested-models';
import { ModelInfoTooltipClassic } from './ModelInfoTooltipClassic';
import { ModelProgressBarClassic } from './ModelProgressBarClassic';
import styles from './styles.module.css';

export interface ModelCardProps {
  entry: ModelInstallState;
  evaluation?: ModelEvaluation;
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

const SPEED_CONFIG: Record<string, { label: string; class: string }> = {
  fast: { label: 'fast', class: 'speedBadgeFast' },
  ok: { label: 'ok', class: 'speedBadgeOk' },
  good: { label: 'good', class: 'speedBadgeGood' },
  excellent: { label: 'excellent', class: 'speedBadgeExcellent' },
};
const DEFAULT_SPEED_CONFIG = { label: 'ok', class: 'speedBadgeOk' };

export const ModelCardClassic = ({
  entry,
  evaluation: passedEvaluation,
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
    passedEvaluation ?? evaluateKomaModel(model, effectiveHardware);
  const aboveHardware = evaluation.aboveHardware;
  const isRecommended = evaluation.recommendedForHardware && !aboveHardware;
  const gradeInfo = GRADES[evaluation.grade];
  const usesRamPool =
    usesUnifiedMemory(effectiveHardware) || effectiveHardware.estimatedVRAM === null;
  const speedCfg = SPEED_CONFIG[model.speed] ?? DEFAULT_SPEED_CONFIG;

  const isActive =
    entry.status === 'downloading' ||
    entry.status === 'queued' ||
    entry.status === 'verifying';

  const statusBadge = (() => {
    if (
      selected &&
      (entry.status === 'installed' || entry.status === 'update_available')
    ) {
      return (
        <span className={styles.statusInstalled}>
          <CheckCircle2 size={11} /> {t('modelCard.status.selected')}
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
          <AlertTriangle size={11} /> v{model.version}
        </span>
      );
    }
    if (entry.status === 'failed') {
      return (
        <span className={styles.statusFailed}>
          <XCircle size={11} /> {t('modelCard.status.failed')}
        </span>
      );
    }
    if (entry.status === 'verifying')
      return <span className={styles.statusPending}>{t('modelCard.status.verifying')}</span>;
    if (entry.status === 'queued')
      return <span className={styles.statusPending}>{t('modelCard.status.queued')}</span>;
    if (entry.status === 'downloading') {
      const downloadComplete = (entry.progress?.percent ?? 0) >= 100;
      return <span className={styles.statusPending}>{t(downloadComplete ? 'modelCard.status.installing' : 'modelCard.status.downloading')}</span>;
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
        <button
          type="button"
          className={styles.warningButton}
          onClick={() => void onCancel(model.id)}
        >
          {t('modelCard.action.cancel')}
        </button>
      );
    }
    if (entry.status === 'installed') {
      return (
        <button
          type="button"
          className={styles.ghostButton}
          onClick={() => void onUninstall(model.id)}
        >
          <Trash2 size={12} /> {t('modelCard.action.remove')}
        </button>
      );
    }
    if (entry.status === 'update_available') {
      return (
        <button
          type="button"
          className={styles.primaryButton}
          onClick={() => void onUpdate(model.id)}
        >
          <RefreshCcw size={12} /> {t('modelCard.action.update')}
        </button>
      );
    }
    if (entry.status === 'incomplete') {
      return (
        <>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => void onInstall(model.id)}
          >
            <RefreshCcw size={12} /> {t('modelCard.action.resume')}
          </button>
          <button
            type="button"
            className={styles.ghostButton}
            onClick={() => void onUninstall(model.id)}
          >
            <Trash2 size={12} /> {t('modelCard.action.remove')}
          </button>
        </>
      );
    }
    if (entry.status === 'failed' || entry.status === 'cancelled') {
      return (
        <button
          type="button"
          className={styles.primaryButton}
          onClick={() => void onRetry(model.id)}
        >
          <RefreshCcw size={12} /> {t('modelCard.action.retry')}
        </button>
      );
    }
    return (
      <button
        type="button"
        className={styles.primaryButton}
        onClick={() => void onInstall(model.id)}
      >
        <Download size={12} /> {t('modelCard.action.install')}
      </button>
    );
  })();

  const isExtension = model.modelRole === 'extension';
  const isInstalledStatus =
    entry.status === 'installed' || entry.status === 'update_available';
  const canSelect = selectable && !isExtension && isInstalledStatus;

  const speedLabel = speedCfg.label === 'fast' ? t('modelManager.tooltip.speed.fast') :
                     speedCfg.label === 'excellent' ? t('modelManager.tooltip.speed.excellent') :
                     speedCfg.label === 'good' ? t('modelManager.tooltip.speed.good') : t('modelManager.tooltip.speed.ok');

  return (
    <article
      className={[styles.modelCard, focused ? styles.modelCardFocused : '']
        .filter(Boolean)
        .join(' ')}
    >
      <header className={styles.modelCardHeader}>
        <div>
          <h4 className={styles.modelCardTitle}>
            <span className={styles.modelCardEmoji} aria-hidden="true">
              📦
            </span>
            {model.name}
            {isRecommended && (
              <span className={styles.recommendedBadge}>
                <Star size={7} /> {t('modelCard.recommended')}
              </span>
            )}
            {evaluation.grade !== '?' && (
              <span
                className={styles.gradeBadge}
                style={{
                  borderColor: `${gradeInfo.color}66`,
                  backgroundColor: `${gradeInfo.color}1a`,
                  color: gradeInfo.color,
                }}
                title={t('modelCard.compat.scoreTooltip', { score: evaluation.score })}
              >
                <strong>{gradeInfo.letter}</strong> {t(gradeInfo.labelKey)}
              </span>
            )}
          </h4>
          {isExtension && (
            <span
              className={styles.downloadOnlyBadge}
              title={t('modelManager.sections.extensionsSubtitle')}
            >
              {t('modelCard.badge.autoExtension')}
            </span>
          )}
          {isDownloadOnlyModel(model) && (
            <span
              className={styles.downloadOnlyBadge}
              title={t('modelCard.badge.downloadOnly')}
            >
              {t('modelCard.badge.downloadOnly')}
            </span>
          )}
          {aboveHardware && (
            <span
              className={styles.vramBadge}
              title={t('modelCard.badge.aboveHardware')}
            >
              <AlertTriangle size={10} /> {t('modelCard.badge.aboveHardware')}
            </span>
          )}
          {isUntestedModel(model.id) && (
            <span
              className={styles.untestedBadge}
              title={t('modelCard.badge.untested')}
            >
              {t('modelCard.badge.untested')}
            </span>
          )}
          {model.nonCommercial && (
            <span
              className={styles.untestedBadge}
              title={t('modelCard.badge.nonCommercialHint')}
            >
              {t('modelCard.badge.nonCommercial')}
            </span>
          )}
          <p className={styles.modelCardMeta}>
            {modelStageLabel(model.stage)}
            <span className={styles.metaDot} aria-hidden="true" />
            {model.requirements.gpu ? t('modelCard.hardware.gpu') : t('modelCard.hardware.cpu')}
            <span className={styles.metaDot} aria-hidden="true" />
            {model.fileSize}
            <span className={styles.metaDot} aria-hidden="true" />
            <span
              className={[styles.speedBadge, styles[speedCfg.class] ?? ''].join(' ')}
            >
              <Zap size={8} /> {speedLabel}
            </span>
          </p>
          {evaluation.grade !== '?' && (
            <p className={styles.compatMeta}>
              <span>{evaluation.vramNeededGB.toFixed(1)} GB</span>
              {evaluation.memPct !== null && (() => {
                const usageStyle = getMemoryUsageStyle(evaluation.memPct);
                return (
                  <span
                    className={styles.memUsageBadge}
                    style={{
                      borderColor: `${usageStyle.color}66`,
                      backgroundColor: `${usageStyle.color}1a`,
                      color: usageStyle.color,
                    }}
                  >
                    {t(
                      usesRamPool
                        ? 'modelCard.compat.ramUsage'
                        : 'modelCard.compat.vramUsage',
                      { pct: evaluation.memPct },
                    )}
                  </span>
                );
              })()}
              {evaluation.toksPerSec !== null && (() => {
                const offloading =
                  evaluation.status === 'can-run-slow' || (evaluation.memPct ?? 0) > 100;
                const toksStyle = getToksStyle(evaluation.toksPerSec, offloading);
                const range = evaluation.toksPerSecRange;
                const toksLabel =
                  range && range[0] !== range[1]
                    ? `~${range[0]}–${range[1]}`
                    : `~${evaluation.toksPerSec}`;
                return (
                  <>
                    <span className={styles.metaDot} aria-hidden="true" />
                    <span style={{ color: toksStyle.color }}>
                      {toksLabel} {t('modelCard.compat.toksUnit')}
                    </span>
                  </>
                );
              })()}
              {evaluation.ramLimited && (
                <>
                  <span className={styles.metaDot} aria-hidden="true" />
                  <span className={styles.compatRamWarn}>
                    {t('modelCard.compat.needsRam', { ram: evaluation.ramMinGB })}
                  </span>
                </>
              )}
            </p>
          )}
        </div>
      </header>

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
              <CheckCircle2 size={10} /> {t('modelCard.status.activeAutomatically')}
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
                  <CheckCircle2 size={11} /> {t('modelCard.action.active')}
                </>
              ) : (
                t('modelCard.action.use')
              )}
            </button>
          )}
          {actionButton}
          <ModelInfoTooltipClassic model={model} />
        </div>
      </div>

      {entry.error && (
        <p className={styles.errorText}>
          {entry.errorCode
            ? // Friendly message by taxonomy; translateMessage returns the
              // same key if it does not exist.
              t(`modelManager.downloadError.${entry.errorCode}`)
            : translateDynamic(entry.error)}
        </p>
      )}
    </article>
  );
};

export default ModelCardClassic;
