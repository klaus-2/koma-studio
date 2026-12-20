import { useMemo } from "react";
import { useI18n } from "../../i18n";
import {
  computeRequiredBytesWithSlack,
  estimateModelRequiredDiskBytes,
  formatBytes,
} from "../../models/model-storage";
import { listRegistryLanguages } from "../../models/translation-models-registry";
import type {
  AioLocalModelStage,
  DiskSpaceInfo,
  ModelFilterState,
  ModelInstallState,
} from "../../models/types";
import {
  evaluateAndRankStageModels,
  type CompatibilityFilter,
  type HardwareInfo,
  type ModelSortOrder,
} from "../../models/hardware-compatibility";
import {
  compatibilityMatchesFilter,
  languageMatchesFilter,
  sortEntriesByOrder,
  statusMatchesFilter,
} from "./modelFilterHelpers";
import { ALL_AIO_LOCAL_STAGES, buildMultiStageInstallSummary } from "./recommendedInstall";

interface UseModelManagerCatalogStateInput {
  readonly entries: Record<string, ModelInstallState>;
  readonly diskSpace: DiskSpaceInfo | null;
  readonly effectiveSource: ModelFilterState["source"];
  readonly languageFilter: string;
  readonly defaultTargetLanguage?: string;
  readonly localStageFilter: AioLocalModelStage | null;
  readonly statusFilter: ModelFilterState["status"];
  readonly compatibilityFilter: CompatibilityFilter;
  readonly sortOrder: ModelSortOrder;
  readonly effectiveHardware: HardwareInfo;
}

export function useModelManagerCatalogState({
  entries,
  diskSpace,
  effectiveSource,
  languageFilter,
  defaultTargetLanguage,
  localStageFilter,
  statusFilter,
  compatibilityFilter,
  sortOrder,
  effectiveHardware,
}: UseModelManagerCatalogStateInput) {
  const { t } = useI18n();
  const languageOptions = useMemo(() => listRegistryLanguages(), []);

  const stageLocalEntries = useMemo(() => {
    if (effectiveSource === "cloud") return [];
    const targetFilter =
      localStageFilter === "translation" && defaultTargetLanguage
        ? defaultTargetLanguage
        : "all";
    return Object.values(entries).filter((entry) => {
      if (localStageFilter && entry.model.stage !== localStageFilter) return false;
      if (!languageMatchesFilter(entry, languageFilter, targetFilter)) return false;
      return true;
    });
  }, [defaultTargetLanguage, effectiveSource, entries, languageFilter, localStageFilter]);

  const stageEvaluations = useMemo(
    () =>
      evaluateAndRankStageModels(
        stageLocalEntries.map((entry) => entry.model),
        effectiveHardware,
        {
          sourceLanguage: languageFilter,
          targetLanguage: defaultTargetLanguage,
        },
      ),
    [defaultTargetLanguage, effectiveHardware, languageFilter, stageLocalEntries],
  );

  const filteredLocal = useMemo(() => {
    const matched = stageLocalEntries.filter(
      (entry) =>
        statusMatchesFilter(entry, statusFilter) &&
        compatibilityMatchesFilter(
          stageEvaluations.get(entry.model.id),
          compatibilityFilter,
        ),
    );
    return sortEntriesByOrder(matched, stageEvaluations, sortOrder);
  }, [compatibilityFilter, sortOrder, stageEvaluations, stageLocalEntries, statusFilter]);

  const extensionEntries = useMemo(
    () => filteredLocal.filter((entry) => entry.model.modelRole === "extension"),
    [filteredLocal],
  );
  const primaryEntries = useMemo(
    () => filteredLocal.filter((entry) => entry.model.modelRole !== "extension"),
    [filteredLocal],
  );

  const multiStageSummary = useMemo(
    () =>
      buildMultiStageInstallSummary(
        entries,
        ALL_AIO_LOCAL_STAGES,
        languageFilter,
        defaultTargetLanguage,
        estimateModelRequiredDiskBytes,
        effectiveHardware,
      ),
    [defaultTargetLanguage, effectiveHardware, entries, languageFilter],
  );

  const eligibleStages = useMemo(
    () =>
      ALL_AIO_LOCAL_STAGES.filter((stage) =>
        multiStageSummary.eligibleModelIds.some((id) => entries[id]?.model.stage === stage),
      ),
    [entries, multiStageSummary.eligibleModelIds],
  );

  const blockedReason = useMemo(() => {
    if (!multiStageSummary.eligibleModelIds.length) {
      return t("modelManager.modal.noEligible");
    }
    const requiredBytes = computeRequiredBytesWithSlack(multiStageSummary.requiredBytes);
    if (diskSpace && diskSpace.freeBytes < requiredBytes) {
      return t("modelManager.modal.notEnoughSpace", { space: formatBytes(requiredBytes) });
    }
    return null;
  }, [diskSpace, multiStageSummary, t]);

  return {
    languageOptions,
    stageEvaluations,
    filteredLocal,
    extensionEntries,
    primaryEntries,
    hasLocal: filteredLocal.length > 0,
    multiStageSummary,
    eligibleStages,
    blockedReason,
  };
}
