import { useI18n } from "../../../i18n";
import { BENCHMARK_METADATA } from "../../../models/benchmark-dataset";
import type { BenchmarkModelRecord } from "../../../models/benchmark-dataset.types";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelBenchmarkScope } from "../../../models/types";
import { scoreToQualityRating } from "../../../models/untested-models";

interface BenchmarkHeatmapProps {
  readonly stage: ModelBenchmarkScope;
  readonly records: readonly BenchmarkModelRecord[];
  readonly activeLanguage: string;
  readonly activePair: string;
  readonly selectedModelId: string | null;
  readonly onSelectLanguage: (lang: string) => void;
  readonly onSelectPair: (pair: string) => void;
  readonly onSelectModelId: (modelId: string) => void;
  readonly skin: "classic" | "noir";
}

function cellBg(score: number): string {
  const rating = scoreToQualityRating(score);
  switch (rating) {
    case "excellent":
      return "rgba(34, 197, 94, 0.30)";
    case "good":
      return "rgba(56, 189, 248, 0.28)";
    case "ok":
      return "rgba(245, 158, 11, 0.26)";
    default:
      return "rgba(239, 68, 68, 0.24)";
  }
}

export const BenchmarkHeatmap = ({
  stage,
  records,
  activeLanguage,
  activePair,
  selectedModelId,
  onSelectLanguage,
  onSelectPair,
  onSelectModelId,
  skin,
}: BenchmarkHeatmapProps) => {
  const { t } = useI18n();
  const noir = skin === "noir";

  const measured = records
    .filter((r) => r.status === "measured")
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (measured.length === 0) return null;

  const isTranslation = stage === "translation";
  const columns: readonly string[] = isTranslation
    ? [
        ...new Set(
          measured.flatMap((rec) => Object.keys(rec.byPair)),
        ),
      ].sort()
    : BENCHMARK_METADATA.primaryLanguages;

  return (
    <div className="flex flex-col gap-2" role="region" aria-label={t("benchmark.heatmap.title")}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] opacity-75">
        <span>{t("benchmark.heatmap.subtitle")}</span>
        <span className="font-mono">{t("benchmark.heatmap.clickHint")}</span>
      </div>

      <div className={`overflow-x-auto ${noir ? "koma-noir-scrollbar" : ""}`}>
        <table className="w-full border-collapse font-mono text-[10px] tabular-nums">
          <thead>
            <tr>
              <th className="sticky left-0 z-10 border-b border-current/15 px-2 py-1.5 text-left font-semibold">
                {t("benchmark.table.model")}
              </th>
              <th className="border-b border-current/15 px-2 py-1.5 text-center font-semibold">
                {t("benchmark.heatmap.overallCol")}
              </th>
              {columns.map((col) => {
                const isActive = isTranslation
                  ? activePair === col
                  : activeLanguage === col;
                return (
                  <th key={col} className="border-b border-current/15 px-1 py-1 text-center">
                    <button
                      type="button"
                      onClick={() =>
                        isTranslation
                          ? onSelectPair(isActive ? "all" : col)
                          : onSelectLanguage(isActive ? "all" : col)
                      }
                      aria-pressed={isActive}
                      className={`rounded px-1.5 py-0.5 text-[9.5px] font-bold uppercase transition-colors ${
                        isActive
                          ? noir
                            ? "bg-crimson text-ink"
                            : "bg-purple-600 text-white"
                          : "hover:bg-current/10"
                      }`}
                    >
                      {col.replace("->", "→")}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {measured.map((rec) => {
              const name = getLocalAioModelById(rec.id)?.name ?? rec.id;
              const isRowSelected = selectedModelId === rec.id;
              return (
                <tr
                  key={rec.id}
                  className={
                    isRowSelected
                      ? noir
                        ? "bg-crimson/10"
                        : "bg-purple-500/12"
                      : undefined
                  }
                >
                  <td className="max-w-[180px] truncate border-b border-current/10 px-2 py-1 font-sans text-[11px] font-medium">
                    <button
                      type="button"
                      onClick={() => onSelectModelId(rec.id)}
                      className="truncate text-left hover:underline"
                    >
                      {name}
                    </button>
                  </td>
                  <td
                    className="border-b border-current/10 px-2 py-1 text-center font-bold"
                    style={rec.score !== null ? { backgroundColor: cellBg(rec.score) } : undefined}
                  >
                    {rec.score !== null ? rec.score.toFixed(2) : "—"}
                  </td>
                  {columns.map((col) => {
                    const entry = isTranslation
                      ? rec.byPair[col]
                      : rec.byLanguage[col];
                    const score = entry?.score;
                    return (
                      <td
                        key={col}
                        className="border-b border-current/10 p-0.5 text-center"
                      >
                        {score !== undefined ? (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectModelId(rec.id);
                              if (isTranslation) onSelectPair(col);
                              else onSelectLanguage(col);
                            }}
                            title={`${name} · ${col.replace("->", "→")}: ${score.toFixed(4)} (${entry?.pages ?? 0}p)`}
                            style={{ backgroundColor: cellBg(score) }}
                            className="w-full rounded px-1 py-1 text-[10px] font-semibold transition-transform hover:scale-105"
                          >
                            {score.toFixed(2)}
                          </button>
                        ) : (
                          <span className="opacity-30">—</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
