import { useState } from "react";
import { useI18n } from "../../../i18n";
import { getLocalAioModelById } from "../../../models/translation-models-registry";
import type { ModelQualityRating } from "../../../models/types";
import { formatLatencyMs } from "../modelCardMeta";
import type { ScopedBenchmarkRow } from "./useBenchmarkExplorerState";

interface BenchmarkScatterChartProps {
  readonly rows: readonly ScopedBenchmarkRow[];
  readonly selectedModelId: string | null;
  readonly onSelectModelId: (modelId: string) => void;
  readonly skin: "classic" | "noir";
}

const DOT_COLORS: Readonly<Record<ModelQualityRating, string>> = {
  excellent: "#22c55e",
  good: "#38bdf8",
  ok: "#f59e0b",
  bad: "#ef4444",
};

const WIDTH = 460;
const HEIGHT = 230;
const PAD_L = 42;
const PAD_R = 16;
const PAD_T = 14;
const PAD_B = 34;

export const BenchmarkScatterChart = ({
  rows,
  selectedModelId,
  onSelectModelId,
  skin,
}: BenchmarkScatterChartProps) => {
  const { t } = useI18n();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const noir = skin === "noir";

  const points = rows.filter(
    (r) =>
      r.effectiveScore !== null &&
      r.record.elapsedMs !== null &&
      r.record.elapsedMs > 0,
  );

  if (points.length === 0) {
    return (
      <p className={noir ? "font-mono text-[11px] text-paper/50" : "text-xs opacity-70"}>
        {t("benchmark.charts.noMeasuredData")}
      </p>
    );
  }

  const logMin = Math.log10(Math.min(200, ...points.map((p) => p.record.elapsedMs ?? 200)));
  const logMax = Math.log10(Math.max(5000, ...points.map((p) => p.record.elapsedMs ?? 5000)));
  const logSpan = Math.max(0.5, logMax - logMin);

  const mapX = (ms: number): number =>
    PAD_L + ((Math.log10(Math.max(100, ms)) - logMin) / logSpan) * (WIDTH - PAD_L - PAD_R);
  const mapY = (score: number): number =>
    HEIGHT - PAD_B - Math.max(0, Math.min(1, score)) * (HEIGHT - PAD_T - PAD_B);

  const y70 = mapY(0.7);
  const y85 = mapY(0.85);
  const sweetX = mapX(3000);

  const activePoint =
    points.find((p) => p.record.id === (hoveredId ?? selectedModelId)) ?? null;

  const ticksMs = [250, 1000, 3000, 10000, 30000, 100000].filter(
    (ms) => Math.log10(ms) >= logMin - 0.1 && Math.log10(ms) <= logMax + 0.1,
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between text-[10px] opacity-75">
        <span>{t("benchmark.charts.scatterSubtitle")}</span>
        <span className="font-mono">{t("benchmark.charts.sweetSpotLabel")}</span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={t("benchmark.charts.scatterTitle")}
        className="w-full max-w-full overflow-visible"
      >
        <rect
          x={PAD_L}
          y={PAD_T}
          width={Math.max(0, Math.min(WIDTH - PAD_R, sweetX) - PAD_L)}
          height={Math.max(0, y70 - PAD_T)}
          fill={noir ? "rgba(62, 242, 176, 0.07)" : "rgba(16, 185, 129, 0.08)"}
        />

        {[0, 0.25, 0.5, 0.7, 0.85, 1].map((val) => {
          const y = mapY(val);
          const isThreshold = val === 0.7 || val === 0.85;
          return (
            <g key={val}>
              <line
                x1={PAD_L}
                x2={WIDTH - PAD_R}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeOpacity={isThreshold ? 0.32 : 0.12}
                strokeDasharray={isThreshold ? "4 3" : undefined}
              />
              <text
                x={PAD_L - 6}
                y={y + 3}
                textAnchor="end"
                fill="currentColor"
                fillOpacity={0.65}
                fontSize={9}
                fontFamily="ui-monospace, monospace"
              >
                {val.toFixed(2)}
              </text>
            </g>
          );
        })}

        {ticksMs.map((ms) => {
          const x = mapX(ms);
          return (
            <g key={ms}>
              <line
                x1={x}
                x2={x}
                y1={PAD_T}
                y2={HEIGHT - PAD_B}
                stroke="currentColor"
                strokeOpacity={0.12}
              />
              <text
                x={x}
                y={HEIGHT - PAD_B + 14}
                textAnchor="middle"
                fill="currentColor"
                fillOpacity={0.65}
                fontSize={9}
                fontFamily="ui-monospace, monospace"
              >
                {formatLatencyMs(ms)}
              </text>
            </g>
          );
        })}

        <text
          x={(PAD_L + WIDTH - PAD_R) / 2}
          y={HEIGHT - 4}
          textAnchor="middle"
          fill="currentColor"
          fillOpacity={0.6}
          fontSize={9.5}
        >
          {t("benchmark.charts.axisLatency")}
        </text>
        <text
          x={WIDTH - PAD_R - 4}
          y={y85 - 4}
          textAnchor="end"
          fill="#38bdf8"
          fillOpacity={0.85}
          fontSize={8.5}
          fontFamily="ui-monospace, monospace"
        >
          0.85 Good
        </text>

        {points.map((row) => {
          const x = mapX(row.record.elapsedMs ?? 1000);
          const y = mapY(row.effectiveScore ?? 0);
          const rating = row.effectiveRating ?? "bad";
          const color = DOT_COLORS[rating];
          const isSelected = selectedModelId === row.record.id || hoveredId === row.record.id;
          const label = getLocalAioModelById(row.record.id)?.name ?? row.record.id;

          return (
            <g
              key={row.record.id}
              tabIndex={0}
              role="button"
              aria-label={`${label}: ${(row.effectiveScore ?? 0).toFixed(2)}, ${formatLatencyMs(row.record.elapsedMs) ?? ""}`}
              onMouseEnter={() => setHoveredId(row.record.id)}
              onMouseLeave={() => setHoveredId(null)}
              onFocus={() => setHoveredId(row.record.id)}
              onBlur={() => setHoveredId(null)}
              onClick={() => onSelectModelId(row.record.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectModelId(row.record.id);
                }
              }}
              style={{ cursor: "pointer" }}
            >
              <circle
                cx={x}
                cy={y}
                r={isSelected ? 7.5 : 5.5}
                fill={color}
                fillOpacity={isSelected ? 0.95 : 0.8}
                stroke={isSelected ? "#ffffff" : "rgba(0,0,0,0.45)"}
                strokeWidth={isSelected ? 2 : 1}
              />
            </g>
          );
        })}
      </svg>

      {activePoint && (
        <div
          className={
            noir
              ? "flex flex-wrap items-center justify-between gap-2 border border-paper/15 bg-ink/60 px-2.5 py-1.5 font-mono text-[10px]"
              : "flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-500/25 px-2.5 py-1.5 text-[11px]"
          }
        >
          <strong>
            {getLocalAioModelById(activePoint.record.id)?.name ?? activePoint.record.id}
          </strong>
          <span className="font-mono tabular-nums opacity-85">
            {(activePoint.effectiveScore ?? 0).toFixed(2)} ·{" "}
            {formatLatencyMs(activePoint.record.elapsedMs) ?? "—"} ·{" "}
            {activePoint.effectivePages}p
          </span>
        </div>
      )}
    </div>
  );
};
