import type {
  ModelBenchmarkReviewStatus,
  ModelBenchmarkScope,
  ModelQualityRating,
} from "./types";

export type BenchmarkExecutorKind =
  | "individual"
  | "composition"
  | "remote"
  | "unimplemented";

export interface BenchmarkLangScore {
  readonly lang: string;
  readonly score: number;
  readonly pages: number;
  readonly failedPages: number;
  readonly tuneScore: number | null;
  readonly valScore: number | null;
}

export interface BenchmarkPairScore {
  readonly pair: string;
  readonly source: string;
  readonly target: string;
  readonly profile: "group_primary" | "group_en_control";
  readonly score: number;
  readonly pages: number;
  readonly tuneScore: number | null;
  readonly valScore: number | null;
}

export interface BenchmarkModelRecord {
  readonly id: string;
  readonly stage: ModelBenchmarkScope;
  readonly executorKind: BenchmarkExecutorKind;
  readonly status: "measured" | "untested";
  readonly rating: ModelQualityRating | null;
  readonly score: number | null;
  readonly tuneScore: number | null;
  readonly valScore: number | null;
  readonly metricName: string;
  readonly profile: string;
  readonly device: string;
  readonly elapsedMs: number | null;
  readonly coveredPages: number;
  readonly failedPages: number;
  readonly coveredLanguages: readonly string[];
  readonly reviewStatus: ModelBenchmarkReviewStatus;
  readonly reason: string | null;
  readonly caveat: string | null;
  readonly byLanguage: Readonly<Record<string, BenchmarkLangScore>>;
  readonly byPair: Readonly<Record<string, BenchmarkPairScore>>;
  readonly groupEnControlScore: number | null;
  readonly allToEnScore: number | null;
  readonly backendOnly?: boolean;
}

export interface BenchmarkDetectSliceRow {
  readonly modelId: string;
  readonly regularScore: number;
  readonly stripScore: number;
  readonly failedStrips: number;
  readonly elapsedMs: number;
}

export interface BenchmarkCleanSweepRow {
  readonly configId:
    | "crop3"
    | "crop5"
    | "crop7"
    | "margin128"
    | "original"
    | "resize"
    | "baka_crop3"
    | "baka_original";
  readonly modelId: string;
  readonly score: number;
  readonly criticalFailures: number;
  readonly medianMs: number;
  readonly pages: number;
}

export interface BenchmarkHibiProfileRow {
  readonly profileId:
    | "manual_auto_gpu"
    | "page_auto_gpu"
    | "detector_auto_gpu"
    | "manual_hint_gpu"
    | "detector_hint_gpu"
    | "page_hint_gpu";
  readonly score: number;
  readonly failedPages: number;
  readonly medianMs: number | null;
}

export interface BenchmarkMetadata {
  readonly corpusPages: number;
  readonly tunePages: number;
  readonly valPages: number;
  readonly primaryLanguages: readonly string[];
  readonly pagesByLanguage: Readonly<Record<string, number>>;
  readonly hardwareLabel: string;
  readonly totalCatalogModels: number;
  readonly measuredModels: number;
  readonly untestedModels: number;
  readonly hibiWinrtBaseline: {
    readonly score26NonStrip: number;
    readonly stripFailuresOver10k: number;
    readonly hostInstalledPacks: readonly string[];
  };
}

export interface BenchmarkVisualItem {
  readonly id: string;
  readonly stage: ModelBenchmarkScope | "pipeline";
  readonly src: string;
  readonly titleKey: string;
  readonly captionKey: string;
  readonly tradeoffKey: string;
  readonly featuredModels: readonly string[];
  readonly historicalNoteKey?: string;
}
