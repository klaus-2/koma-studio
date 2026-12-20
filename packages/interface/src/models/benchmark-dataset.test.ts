import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BENCHMARK_CLEAN_SWEEP,
  BENCHMARK_DETECT_SLICES,
  BENCHMARK_HIBI_PROFILES,
  BENCHMARK_METADATA,
  BENCHMARK_MODEL_RECORDS,
  getBenchmarkRecordById,
} from "./benchmark-dataset";
import { BENCHMARK_VISUAL_GALLERY } from "./benchmark-visuals";

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

const CSV_STAGE_MAP: Record<string, string> = {
  detect: "detectText",
  ocr: "recognizeText",
  translate: "translation",
  segment: "segmentText",
  clean: "cleanImage",
};

describe("benchmark-dataset alignment with docs/model-benchmarks.csv", () => {
  const csvPath = path.resolve(__dirname, "../../../../docs/model-benchmarks.csv");
  const rawCsv = fs.readFileSync(csvPath, "utf-8").trim().split(/\r?\n/);
  const headers = parseCsvLine(rawCsv[0] ?? "");
  const col = (name: string): number => headers.indexOf(name);

  const summaryRows = rawCsv
    .slice(1)
    .map(parseCsvLine)
    .filter((row) => row[col("record_kind")] === "model_summary");

  it("matches every model_summary row count, status, rating, and score verbatim", () => {
    expect(BENCHMARK_MODEL_RECORDS).toHaveLength(summaryRows.length);
    expect(BENCHMARK_METADATA.totalCatalogModels).toBe(summaryRows.length);

    let measuredCount = 0;
    for (const row of summaryRows) {
      const stageRaw = row[col("stage")] ?? "";
      const stage = CSV_STAGE_MAP[stageRaw];
      const id = row[col("requested_key")] ?? "";
      const status = row[col("status")] ?? "";
      const rec = getBenchmarkRecordById(
        id,
        stage as "detectText" | "recognizeText" | "translation" | "segmentText" | "cleanImage",
      );
      expect(rec, `Missing record ${stage}:${id}`).not.toBeNull();
      if (!rec) continue;
      expect(rec.status).toBe(status);

      if (status === "measured") {
        measuredCount += 1;
        const expectedScore = Number(row[col("score")]);
        expect(rec.score).not.toBeNull();
        expect(Math.abs((rec.score ?? 0) - expectedScore)).toBeLessThan(0.0005);
        expect(rec.rating).toBe(row[col("quality")]);
        expect(rec.coveredPages).toBe(Number(row[col("covered_pages")]));
      } else {
        expect(rec.score).toBeNull();
        expect(rec.rating).toBeNull();
      }
    }
    expect(BENCHMARK_METADATA.measuredModels).toBe(measuredCount);
    expect(BENCHMARK_METADATA.untestedModels).toBe(summaryRows.length - measuredCount);
  });

  it("exposes per-language OCR scores and per-pair translation scores for multilingual models", () => {
    const baberu = getBenchmarkRecordById("baberu_ocr_v1_2", "recognizeText");
    expect(baberu?.byLanguage.en?.score).toBeCloseTo(0.8543, 3);
    expect(baberu?.byLanguage.ja?.score).toBeCloseTo(0.7085, 3);
    expect(baberu?.byLanguage["zh-tw"]?.score).toBeCloseTo(0.6769, 3);

    const latin = getBenchmarkRecordById("paddleocr_latin_v5", "recognizeText");
    expect(latin?.byLanguage.id?.score).toBeCloseTo(0.9223, 3);
    expect(latin?.byLanguage.es?.score).toBeCloseTo(0.7772, 3);
    expect(latin?.byLanguage["pt-br"]?.score).toBeCloseTo(0.7192, 3);
    expect(latin?.byLanguage.de?.score).toBeCloseTo(0.6885, 3);

    const indexTr = getBenchmarkRecordById("index_translate_9b", "translation");
    expect(indexTr?.byPair["id->en"]?.score).toBeCloseTo(1.0, 3);
    expect(indexTr?.byPair["es->en"]?.score).toBeCloseTo(0.9091, 3);
    expect(indexTr?.byPair["ko->en"]?.score).toBeCloseTo(0.5, 3);
    expect(indexTr?.groupEnControlScore).toBeCloseTo(0.7144, 3);

    const hy = getBenchmarkRecordById("hy_mt3_1_8b", "translation");
    expect(hy?.byPair["es->en"]?.score).toBeCloseTo(0.8693, 3);
    expect(hy?.byPair["ko->pt-br"]?.score).toBeCloseTo(0.45, 3);
    expect(hy?.allToEnScore).toBeCloseTo(0.7305, 3);
  });

  it("includes detect regular/strip slices, clean sweep comparisons, hibi profiles, and sanitized visuals", () => {
    expect(BENCHMARK_DETECT_SLICES).toHaveLength(7);
    const fontRt = BENCHMARK_DETECT_SLICES.find((r) => r.modelId === "font_rtdetr_v2");
    expect(fontRt?.regularScore).toBeCloseTo(0.8112, 3);
    expect(fontRt?.stripScore).toBeCloseTo(0.6752, 3);

    const lamaCrop3 = BENCHMARK_CLEAN_SWEEP.find(
      (r) => r.configId === "crop3" && r.modelId === "lama_manga",
    );
    const lamaBaka = BENCHMARK_CLEAN_SWEEP.find(
      (r) => r.configId === "baka_crop3" && r.modelId === "lama_manga",
    );
    expect(lamaCrop3?.criticalFailures).toBe(1);
    expect(lamaBaka?.criticalFailures).toBe(7);

    expect(BENCHMARK_HIBI_PROFILES).toHaveLength(6);
    expect(BENCHMARK_VISUAL_GALLERY).toHaveLength(5);
  });
});
