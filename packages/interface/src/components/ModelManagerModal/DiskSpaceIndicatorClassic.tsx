import { AlertTriangle, FolderOpen, HardDrive, RotateCcw } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useModelStorageLocation } from '../../hooks/useModelManager';

import { formatBytes } from '../../models/model-storage';
import type { DiskSpaceInfo } from '../../models/types';
import styles from './styles.module.css';

export interface DiskSpaceIndicatorProps {
  diskSpace: DiskSpaceInfo | null;
  installedCount: number;
  totalCount: number;
  installedSizeBytes: number;
}

export const DiskSpaceIndicatorClassic = ({
  diskSpace,
  installedCount,
  totalCount,
  installedSizeBytes,
}: DiskSpaceIndicatorProps) => {
  const { t } = useI18n();
  const storage = useModelStorageLocation();
  const usagePercent = diskSpace
    ? ((diskSpace.totalBytes - diskSpace.freeBytes) / diskSpace.totalBytes) *
      100
    : 0;
  const isDanger = usagePercent > 90;
  const isWarning = usagePercent > 75 && !isDanger;
  const fillClass = isDanger
    ? styles.diskBarFillDanger
    : isWarning
      ? styles.diskBarFillWarning
      : styles.diskBarFill;

  return (
    <div className={styles.diskIndicator}>
      <div className={styles.diskLine}>
        <HardDrive size={12} />
        <span>
          {t('modelManager.disk.free', { space: diskSpace ? formatBytes(diskSpace.freeBytes) : '—' })}
          {' · '}
          {t('modelManager.disk.models', { installed: installedCount, total: totalCount, size: formatBytes(installedSizeBytes) })}
        </span>
      </div>

      {diskSpace && (
        <div className={styles.diskBar} aria-hidden="true">
          <div className={fillClass} style={{ width: `${usagePercent}%` }} />
        </div>
      )}

      {!diskSpace && (
        <div className={styles.diskWarning}>
          <AlertTriangle size={11} />
          <span>{t('modelManager.disk.notVerified')}</span>
        </div>
      )}

      {storage.canChangeLocation && (
        <div className={styles.storageWrap}>
          <div className={styles.storageRow}>
            <FolderOpen size={11} className={styles.storageIcon} />
            <span
              className={styles.storagePath}
              title={storage.activePath ?? undefined}
            >
              {storage.activePath ?? t('modelManager.storage.label')}
            </span>
            {storage.isCustom && (
              <span className={styles.storageBadge}>
                {t('modelManager.storage.customBadge')}
              </span>
            )}
            <div className={styles.storageActions}>
              <button
                type="button"
                className={styles.storageBtn}
                onClick={() => void storage.chooseFolder()}
                disabled={storage.changingStorageDir || storage.hasActiveDownload}
                title={t('modelManager.storage.hint')}
              >
                {storage.changingStorageDir
                  ? t('modelManager.storage.changing')
                  : t('modelManager.storage.change')}
              </button>
              {storage.isCustom && (
                <button
                  type="button"
                  className={styles.storageBtn}
                  onClick={() => void storage.resetFolder()}
                  disabled={storage.changingStorageDir || storage.hasActiveDownload}
                  aria-label={t('modelManager.storage.reset')}
                >
                  <RotateCcw size={10} />
                  <span>{t('modelManager.storage.reset')}</span>
                </button>
              )}
              {storage.canOpenFolder && (
                <button
                  type="button"
                  className={styles.storageIconBtn}
                  onClick={storage.openFolder}
                  aria-label={t('modelManager.storage.openFolderAria')}
                  title={t('modelManager.storage.openFolderAria')}
                >
                  <FolderOpen size={11} />
                </button>
              )}
            </div>
          </div>

          {storage.storageDirError && (
            <div className={styles.storageError} role="alert">
              <AlertTriangle size={10} />
              <span>{storage.storageDirError}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default DiskSpaceIndicatorClassic;

