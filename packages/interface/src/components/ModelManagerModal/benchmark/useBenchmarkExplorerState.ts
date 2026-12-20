import { useCallback, useMemo, useState } from "react";
import {
  BENCHMARK_METADATA,
  getBenchmarkRecordsByStage,
} from "../../../models/benchmark-dataset";
import type { BenchmarkModelRecord } from "../../../models/benchmark-dataset.types";
import type {
  AioLocalModelStage,
  ModelBenchmarkScope,
  ModelInstallState,
  ModelQualityRating,
} from "../../../models/types";
import { scoreToQualityRating } from "../../../models/untested-models";
import type { AioStageKey, AioStageSelection } from "../../../types/aioModelPresets";
import {
  createPreset,
  loadPresetState,
  setActivePresetForLanguage,
  updatePreset,
} from "../../../utils/aioModelPresets";
import { useAioPipelineStore } from "../../../pages/dashboard/stores/aio-pipeline-store";
import { useEffectiveHardware } from "../../../hooks/useEffectiveHardware";
import { getRecommendedModelIdsForStage } from "../recommendedInstall";

export type BenchmarkExplorerViewTab = "overview" | "visuals" | "presets";
export type BenchmarkSortKey = "score_desc" | "latency_asc" | "name";
export type BenchmarkExecutorFilter = "all" | "individual" | "composition" | "remote";

export interface ScopedBenchmarkRow {
  readonly record: BenchmarkModelRecord;
  readonly effectiveScore: number | null;
  readonly effectiveRating: ModelQualityRating | null;
  readonly effectivePages: number;
  readonly effectiveFailedPages: number;
  readonly effectiveTuneScore: number | null;
  readonly effectiveValScore: number | null;
  readonly scopeTag: string | null;
  readonly testedInScope: boolean;
}

export const BENCHMARK_STAGE_ORDER: readonly ModelBenchmarkScope[] = [
  "detectText",
  "recognizeText",
  "translation",
  "segmentText",
  "cleanImage",
];

export function benchmarkScopeToAioStage(scope: ModelBenchmarkScope): AioStageKey {
  return scope === "translation" ? "getTranslations" : scope;
}

export function localStageToBenchmarkScope(
  stage: AioLocalModelStage | null | undefined,
): ModelBenchmarkScope {
  switch (stage) {
    case "detectText":
    case "recognizeText":
    case "translation":
    case "segmentText":
    case "cleanImage":
      return stage;
    default:
      return "recognizeText";
  }
}

export function computeScopedBenchmarkRow(
  record: BenchmarkModelRecord,
  languageFilter: string,
  pairFilter: string,
): ScopedBenchmarkRow {
  if (record.status !== "measured" || record.score === null) {
    return {
      record,
      effectiveScore: null,
      effectiveRating: null,
      effectivePages: 0,
      effectiveFailedPages: 0,
      effectiveTuneScore: null,
      effectiveValScore: null,
      scopeTag: null,
      testedInScope: false,
    };
  }

  if (record.stage === "translation" && pairFilter !== "all") {
    const pairEntry = record.byPair[pairFilter];
    if (pairEntry) {
      return {
        record,
        effectiveScore: pairEntry.score,
        effectiveRating: scoreToQualityRating(pairEntry.score),
        effectivePages: pairEntry.pages,
        effectiveFailedPages: 0,
        effectiveTuneScore: pairEntry.tuneScore,
        effectiveValScore: pairEntry.valScore,
        scopeTag: `${pairEntry.source.toUpperCase()}→${pairEntry.target.toUpperCase()}`,
        testedInScope: true,
      };
    }
    return {
      record,
      effectiveScore: null,
      effectiveRating: null,
      effectivePages: 0,
      effectiveFailedPages: 0,
      effectiveTuneScore: null,
      effectiveValScore: null,
      scopeTag: pairFilter.toUpperCase().replace("->", "→"),
      testedInScope: false,
    };
  }

  if (languageFilter !== "all") {
    const langEntry = record.byLanguage[languageFilter];
    if (langEntry) {
      return {
        record,
        effectiveScore: langEntry.score,
        effectiveRating: scoreToQualityRating(langEntry.score),
        effectivePages: langEntry.pages,
        effectiveFailedPages: langEntry.failedPages,
        effectiveTuneScore: langEntry.tuneScore,
        effectiveValScore: langEntry.valScore,
        scopeTag: languageFilter.toUpperCase(),
        testedInScope: true,
      };
    }
    return {
      record,
      effectiveScore: null,
      effectiveRating: null,
      effectivePages: 0,
      effectiveFailedPages: 0,
      effectiveTuneScore: null,
      effectiveValScore: null,
      scopeTag: languageFilter.toUpperCase(),
      testedInScope: false,
    };
  }

  return {
    record,
    effectiveScore: record.score,
    effectiveRating: record.rating,
    effectivePages: record.coveredPages,
    effectiveFailedPages: record.failedPages,
    effectiveTuneScore: record.tuneScore,
    effectiveValScore: record.valScore,
    scopeTag: null,
    testedInScope: true,
  };
}

export interface UseBenchmarkExplorerOptions {
  readonly initialStage?: AioLocalModelStage | null;
  readonly initialLanguage?: string;
  readonly initialTargetLanguage?: string;
  readonly entries: Record<string, ModelInstallState>;
  readonly onSelectModel?: (modelKey: string) => void;
}

export function useBenchmarkExplorerState({
  initialStage,
  initialLanguage,
  initialTargetLanguage,
  onSelectModel,
}: UseBenchmarkExplorerOptions) {
  const { effectiveHardware } = useEffectiveHardware();
  const aioStageSelection = useAioPipelineStore((s) => s.aioStageSelection);
  const setAioStageSelection = useAioPipelineStore((s) => s.setAioStageSelection);
  const setAioPresetState = useAioPipelineStore((s) => s.setAioPresetState);
  const setAioSrcLang = useAioPipelineStore((s) => s.setAioSrcLang);
  const setAioMaskDilation = useAioPipelineStore((s) => s.setAioMaskDilation);
  const setAioHdStrategy = useAioPipelineStore((s) => s.setAioHdStrategy);
  const setAioHdCropMargin = useAioPipelineStore((s) => s.setAioHdCropMargin);
  const setAioHdCropTriggerSize = useAioPipelineStore((s) => s.setAioHdCropTriggerSize);
  const aioPresetState = useAioPipelineStore((s) => s.aioPresetState);

  const normalizedInitialLang = useMemo(() => {
    const clean = (initialLanguage ?? "").trim().toLowerCase();
    return BENCHMARK_METADATA.primaryLanguages.includes(clean) ? clean : "all";
  }, [initialLanguage]);

  const [activeStage, setActiveStage] = useState<ModelBenchmarkScope>(
    localStageToBenchmarkScope(initialStage),
  );
  const [viewTab, setViewTab] = useState<BenchmarkExplorerViewTab>("overview");
  const [languageFilter, setLanguageFilter] = useState<string>(normalizedInitialLang);
  const [pairFilter, setPairFilter] = useState<string>("all");
  const [measuredOnly, setMeasuredOnly] = useState<boolean>(false);
  const [executorFilter, setExecutorFilter] = useState<BenchmarkExecutorFilter>("all");
  const [search, setSearch] = useState<string>("");
  const [sortBy, setSortBy] = useState<BenchmarkSortKey>("score_desc");
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);

  const [presetTargetId, setPresetTargetId] = useState<string>("__new__");
  const [presetSourceLang, setPresetSourceLang] = useState<string>(
    normalizedInitialLang !== "all" ? normalizedInitialLang : "ja",
  );
  const [presetName, setPresetName] = useState<string>("Benchmark Custom");
  const [presetDescription, setPresetDescription] = useState<string>("");
  const [draftStages, setDraftStages] = useState<AioStageSelection>({
    ...aioStageSelection,
  });
  const [applyCleanDefaults, setApplyCleanDefaults] = useState<boolean>(true);
  const [feedback, setFeedback] = useState<string | null>(null);

  const stageRecords = useMemo(
    () => getBenchmarkRecordsByStage(activeStage, { includeBackendOnly: false }),
    [activeStage],
  );

  const availablePairs = useMemo(() => {
    if (activeStage !== "translation") return [];
    const set = new Set<string>();
    for (const rec of stageRecords) {
      for (const pair of Object.keys(rec.byPair)) {
        set.add(pair);
      }
    }
    return [...set].sort();
  }, [activeStage, stageRecords]);

  const scopedRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return stageRecords
      .map((rec) => computeScopedBenchmarkRow(rec, languageFilter, pairFilter))
      .filter((row) => {
        if (measuredOnly && !row.testedInScope) return false;
        if (executorFilter !== "all" && row.record.executorKind !== executorFilter) {
          return false;
        }
        if (query && !row.record.id.toLowerCase().includes(query)) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "name") return a.record.id.localeCompare(b.record.id);
        if (sortBy === "latency_asc") {
          const la = a.record.elapsedMs ?? Number.POSITIVE_INFINITY;
          const lb = b.record.elapsedMs ?? Number.POSITIVE_INFINITY;
          if (la !== lb) return la - lb;
          return (b.effectiveScore ?? -1) - (a.effectiveScore ?? -1);
        }
        const sa = a.effectiveScore ?? -1;
        const sb = b.effectiveScore ?? -1;
        if (sb !== sa) return sb - sa;
        return a.record.id.localeCompare(b.record.id);
      });
  }, [executorFilter, languageFilter, measuredOnly, pairFilter, search, sortBy, stageRecords]);

  const measuredChartRows = useMemo(
    () => scopedRows.filter((row) => row.testedInScope && row.effectiveScore !== null),
    [scopedRows],
  );

  const handleStageChange = useCallback((nextStage: ModelBenchmarkScope) => {
    setActiveStage(nextStage);
    setPairFilter("all");
    setSelectedModelId(null);
  }, []);

  const stageModelIntoPreset = useCallback(
    (stage: ModelBenchmarkScope, modelId: string) => {
      const aioStage = benchmarkScopeToAioStage(stage);
      setDraftStages((prev) => ({ ...prev, [aioStage]: modelId }));
      setFeedback(`Staged ${modelId} into ${aioStage}`);
    },
    [],
  );

  const selectExistingPreset = useCallback(
    (targetId: string) => {
      setPresetTargetId(targetId);
      setFeedback(null);
      if (targetId === "__new__") return;
      const preset = aioPresetState.presets.find((item) => item.id === targetId);
      if (!preset) return;
      setPresetSourceLang(preset.sourceLanguage);
      setPresetName(preset.name);
      setPresetDescription(preset.description);
      setDraftStages({ ...preset.stageModels });
    },
    [aioPresetState.presets],
  );

  const fillBenchmarkWinners = useCallback(
    (lang: string, preferLocalTranslation = false) => {
      const targetLang = (initialTargetLanguage ?? "en").trim().toLowerCase() || "en";
      const ocrPick =
        getRecommendedModelIdsForStage("recognizeText", lang, targetLang, effectiveHardware)?.[0] ??
        "baberu_ocr_v1_2";
      const localTrPick =
        getRecommendedModelIdsForStage("translation", lang, targetLang, effectiveHardware)?.[0] ??
        "hy_mt3_1_8b";
      setPresetSourceLang(lang);
      setDraftStages({
        detectText: "font_rtdetr_v2",
        recognizeText: ocrPick,
        getTranslations: preferLocalTranslation ? localTrPick : "google_translate",
        segmentText: "ctd_text_seg",
        cleanImage: "lama_manga",
      });
      setApplyCleanDefaults(true);
      setFeedback(`Filled verified benchmark winners for ${lang.toUpperCase()}`);
    },
    [effectiveHardware, initialTargetLanguage],
  );

  const savePreset = useCallback(() => {
    const currentState = loadPresetState();
    if (presetTargetId === "__new__") {
      const { state: createdState, preset } = createPreset(
        {
          name: presetName.trim() || `Benchmark ${presetSourceLang.toUpperCase()}`,
          description: presetDescription.trim(),
          sourceLanguage: presetSourceLang,
          stageModels: draftStages,
        },
        currentState,
      );
      const activated = setActivePresetForLanguage(
        preset.sourceLanguage,
        preset.id,
        createdState,
      );
      setAioPresetState(activated);
      setPresetTargetId(preset.id);
      setFeedback(`Created & activated preset "${preset.name}"`);
      return preset;
    }

    const { state: updatedState, preset } = updatePreset(
      presetTargetId,
      {
        name: presetName.trim() || undefined,
        description: presetDescription.trim(),
        sourceLanguage: presetSourceLang,
        stageModels: draftStages,
      },
      currentState,
    );
    if (!preset) return null;
    const activated = setActivePresetForLanguage(
      preset.sourceLanguage,
      preset.id,
      updatedState,
    );
    setAioPresetState(activated);
    setFeedback(`Updated preset "${preset.name}"`);
    return preset;
  }, [
    draftStages,
    presetDescription,
    presetName,
    presetSourceLang,
    presetTargetId,
    setAioPresetState,
  ]);

  const applyVerifiedCleanSettings = useCallback(() => {
    setAioMaskDilation(3);
    setAioHdStrategy("crop");
    setAioHdCropMargin(192);
    setAioHdCropTriggerSize(512);
    setFeedback("Applied verified Clean config (crop · dilation=3 · margin=192 · trigger=512)");
  }, [setAioHdCropMargin, setAioHdCropTriggerSize, setAioHdStrategy, setAioMaskDilation]);

  const applyDraftToPipeline = useCallback(() => {
    setAioSrcLang(presetSourceLang);
    setAioStageSelection({ ...draftStages });
    if (applyCleanDefaults) {
      setAioMaskDilation(3);
      setAioHdStrategy("crop");
      setAioHdCropMargin(192);
      setAioHdCropTriggerSize(512);
    }
    const activeStageModel = draftStages[benchmarkScopeToAioStage(activeStage)];
    if (activeStageModel && onSelectModel) {
      onSelectModel(activeStageModel);
    }
    setFeedback("Applied stage selection and configuration to active AIO pipeline");
  }, [
    activeStage,
    applyCleanDefaults,
    draftStages,
    onSelectModel,
    presetSourceLang,
    setAioHdCropMargin,
    setAioHdCropTriggerSize,
    setAioHdStrategy,
    setAioMaskDilation,
    setAioSrcLang,
    setAioStageSelection,
  ]);

  return {
    activeStage,
    handleStageChange,
    viewTab,
    setViewTab,
    languageFilter,
    setLanguageFilter,
    pairFilter,
    setPairFilter,
    measuredOnly,
    setMeasuredOnly,
    executorFilter,
    setExecutorFilter,
    search,
    setSearch,
    sortBy,
    setSortBy,
    selectedModelId,
    setSelectedModelId,
    stageRecords,
    availablePairs,
    scopedRows,
    measuredChartRows,
    presets: aioPresetState.presets,
    presetTargetId,
    selectExistingPreset,
    presetSourceLang,
    setPresetSourceLang,
    presetName,
    setPresetName,
    presetDescription,
    setPresetDescription,
    draftStages,
    setDraftStages,
    applyCleanDefaults,
    setApplyCleanDefaults,
    feedback,
    setFeedback,
    stageModelIntoPreset,
    fillBenchmarkWinners,
    savePreset,
    applyVerifiedCleanSettings,
    applyDraftToPipeline,
  };
}
