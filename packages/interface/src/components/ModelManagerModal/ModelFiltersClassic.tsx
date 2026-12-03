import type {
  CompatibilityFilter,
  ModelSortOrder,
} from '../../models/hardware-compatibility';
import type { ModelFilterState } from '../../models/types';
import { useI18n } from '../../i18n';
import styles from './styles.module.css';
import { handleTablistArrowKeys } from '@koma/ui/utils/tablist-navigation';

export interface ModelFiltersProps {
  filters: ModelFilterState;
  languages: string[];
  allowCloud?: boolean;
  hideSourceToggle?: boolean;
  hideLanguageFilter?: boolean;
  hideStatusFilter?: boolean;
  compatibilityFilter?: CompatibilityFilter;
  sortOrder?: ModelSortOrder;
  onSourceChange: (source: ModelFilterState['source']) => void;
  onLanguageChange: (language: string) => void;
  onStatusChange: (status: ModelFilterState['status']) => void;
  onCompatibilityFilterChange?: (compat: CompatibilityFilter) => void;
  onSortOrderChange?: (sort: ModelSortOrder) => void;
}

export const ModelFiltersClassic = ({
  filters,
  languages,
  allowCloud = true,
  hideSourceToggle = false,
  hideLanguageFilter = false,
  hideStatusFilter = false,
  compatibilityFilter,
  sortOrder,
  onSourceChange,
  onLanguageChange,
  onStatusChange,
  onCompatibilityFilterChange,
  onSortOrderChange,
}: ModelFiltersProps) => {
  const { t } = useI18n();
  return (
    <div className={styles.filtersRow}>
    {/* Source segmented control */}
    {allowCloud && !hideSourceToggle && (
      <div className={styles.sourceToggle} role="tablist" onKeyDown={handleTablistArrowKeys} aria-label={t("modelManager.filters.catalog")}>
        {(['all', 'local', 'cloud'] as const).map((src) => {
          const label =
            src === 'all' ? t("modelManager.filters.all") : src === 'local' ? t("modelManager.filters.local") : t("modelManager.filters.cloud");
          const isActive = filters.source === src;
          return (
            <button
              key={src}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={
                isActive ? styles.sourceToggleBtnActive : styles.sourceToggleBtn
              }
              onClick={() => onSourceChange(src)}
            >
              {label}
            </button>
          );
        })}
      </div>
    )}

    {!hideLanguageFilter && <label className={styles.filterField}>
      <span>{t("modelManager.filters.language")}</span>
      <select
        value={filters.language}
        onChange={(e) => onLanguageChange(e.target.value)}
      >
        <option value="all">{t("modelManager.filters.all")}</option>
        {languages.map((lang) => (
          <option key={lang} value={lang}>
            {lang.toUpperCase()}
          </option>
        ))}
      </select>
    </label>}

    {!hideStatusFilter && <label className={styles.filterField}>
      <span>{t("modelManager.filters.status")}</span>
      <select
        value={filters.status}
        onChange={(e) =>
          onStatusChange(e.target.value as ModelFilterState['status'])
        }
      >
        <option value="all">{t("modelManager.filters.all")}</option>
        <option value="installed">{t("modelManager.filters.installed")}</option>
        <option value="not_installed">{t("modelManager.filters.notInstalled")}</option>
        <option value="update_available">{t("modelManager.filters.updateAvailable")}</option>
      </select>
    </label>}

    {compatibilityFilter !== undefined && onCompatibilityFilterChange && (
      <label className={styles.filterField}>
        <span>{t("modelManager.hardware.compatFilter.label")}</span>
        <select
          value={compatibilityFilter}
          onChange={(e) =>
            onCompatibilityFilterChange(e.target.value as CompatibilityFilter)
          }
        >
          <option value="all">{t("modelManager.hardware.compatFilter.all")}</option>
          <option value="recommended">{t("modelManager.hardware.compatFilter.recommended")}</option>
          <option value="compatible">{t("modelManager.hardware.compatFilter.compatible")}</option>
        </select>
      </label>
    )}

    {sortOrder !== undefined && onSortOrderChange && (
      <label className={styles.filterField}>
        <span>{t("modelManager.hardware.sort.label")}</span>
        <select
          value={sortOrder}
          onChange={(e) => onSortOrderChange(e.target.value as ModelSortOrder)}
        >
          <option value="recommended">{t("modelManager.hardware.sort.recommended")}</option>
          <option value="grade">{t("modelManager.hardware.sort.grade")}</option>
          <option value="vram_asc">{t("modelManager.hardware.sort.vramAsc")}</option>
          <option value="name">{t("modelManager.hardware.sort.name")}</option>
        </select>
      </label>
    )}
  </div>
  );
};

export default ModelFiltersClassic;
