import { useI18n } from "../../../i18n";
import { BENCHMARK_METADATA } from "../../../models/benchmark-dataset";
import type { ModelBenchmarkScope } from "../../../models/types";
import type {
  BenchmarkExecutorFilter,
  BenchmarkSortKey,
} from "./useBenchmarkExplorerState";
import styles from "./benchmarkStyles.module.css";

interface BenchmarkOverviewFiltersProps {
  readonly activeStage: ModelBenchmarkScope;
  readonly languageFilter: string;
  readonly onChangeLanguage: (lang: string) => void;
  readonly pairFilter: string;
  readonly availablePairs: readonly string[];
  readonly onChangePair: (pair: string) => void;
  readonly executorFilter: BenchmarkExecutorFilter;
  readonly onChangeExecutor: (filter: BenchmarkExecutorFilter) => void;
  readonly sortBy: BenchmarkSortKey;
  readonly onChangeSort: (sort: BenchmarkSortKey) => void;
  readonly search: string;
  readonly onChangeSearch: (query: string) => void;
  readonly measuredOnly: boolean;
  readonly onChangeMeasuredOnly: (checked: boolean) => void;
  readonly skin: "classic" | "noir";
}

export const BenchmarkOverviewFilters = ({
  activeStage,
  languageFilter,
  onChangeLanguage,
  pairFilter,
  availablePairs,
  onChangePair,
  executorFilter,
  onChangeExecutor,
  sortBy,
  onChangeSort,
  search,
  onChangeSearch,
  measuredOnly,
  onChangeMeasuredOnly,
  skin,
}: BenchmarkOverviewFiltersProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  const selectCls = noir
    ? "panel-cut-sm border border-paper/20 bg-ink px-2.5 py-1 font-mono text-[10.5px] text-paper"
    : styles.select;
  const inputCls = noir
    ? "panel-cut-sm border border-paper/20 bg-ink px-2.5 py-1 font-mono text-[10.5px] text-paper"
    : styles.input;

  return (
    <div className={noir ? "flex flex-wrap items-center gap-2" : styles.filterRow}>
      {activeStage === "translation" ? (
        <select
          aria-label={t("benchmark.filters.pair")}
          value={pairFilter}
          onChange={(e) => onChangePair(e.target.value)}
          className={selectCls}
        >
          <option value="all">{t("benchmark.filters.allPairs")}</option>
          {availablePairs.map((pair) => (
            <option key={pair} value={pair}>
              {pair.toUpperCase().replace("->", " → ")}
            </option>
          ))}
        </select>
      ) : (
        <select
          aria-label={t("benchmark.filters.language")}
          value={languageFilter}
          onChange={(e) => onChangeLanguage(e.target.value)}
          className={selectCls}
        >
          <option value="all">{t("benchmark.filters.allLanguages")}</option>
          {BENCHMARK_METADATA.primaryLanguages.map((lang) => (
            <option key={lang} value={lang}>
              {lang.toUpperCase()} ({BENCHMARK_METADATA.pagesByLanguage[lang] ?? 0}p)
            </option>
          ))}
        </select>
      )}

      <select
        aria-label={t("benchmark.filters.executor")}
        value={executorFilter}
        onChange={(e) => onChangeExecutor(e.target.value as BenchmarkExecutorFilter)}
        className={selectCls}
      >
        <option value="all">{t("benchmark.filters.executorAll")}</option>
        <option value="individual">{t("benchmark.filters.executorIndividual")}</option>
        <option value="composition">{t("benchmark.filters.executorComposition")}</option>
        <option value="remote">{t("benchmark.filters.executorRemote")}</option>
      </select>

      <select
        aria-label={t("benchmark.filters.sort")}
        value={sortBy}
        onChange={(e) => onChangeSort(e.target.value as BenchmarkSortKey)}
        className={selectCls}
      >
        <option value="score_desc">{t("benchmark.filters.sortScore")}</option>
        <option value="latency_asc">{t("benchmark.filters.sortLatency")}</option>
        <option value="name">{t("benchmark.filters.sortName")}</option>
      </select>

      <input
        type="search"
        aria-label={t("benchmark.filters.search")}
        placeholder={t("benchmark.filters.search")}
        value={search}
        onChange={(e) => onChangeSearch(e.target.value)}
        className={inputCls}
      />

      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px]">
        <input
          type="checkbox"
          checked={measuredOnly}
          onChange={(e) => onChangeMeasuredOnly(e.target.checked)}
        />
        <span>{t("benchmark.filters.measuredOnly")}</span>
      </label>
    </div>
  );
};
