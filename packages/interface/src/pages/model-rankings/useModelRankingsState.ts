import { useDeferredValue, useEffect, useMemo, useState } from 'react';

import {
  findOfficialModelCatalogEntry,
  listOfficialCatalogLanguages,
  OFFICIAL_MODEL_CATALOG,
  officialModelMatchesLanguage,
  type OfficialModelCatalogEntry,
} from '../../models/officialModelCatalog';
import { useAuth } from '../../hooks/useAuth';
import {
  createModelReviewsClient,
  type ModelLeaderboardFilters,
  type ModelReviewFormPayload,
} from '../../services/modelReviews';
import {
  useModelReviewDetailQuery,
  useModelReviewMutations,
  useModelReviewsLeaderboardQuery,
} from '../../query/modelReviews';
import { useI18n } from '../../i18n';

const DEFAULT_FILTERS: ModelLeaderboardFilters = {
  ranking: 'overall', stage: 'all', source: 'all', language: 'all', search: '', minReviews: 2, limit: 25,
};

const readSelectedModelFromHash = (): string | null => {
  if (typeof window === 'undefined') return null;
  const hashQuery = window.location.hash.split('?')[1] ?? '';
  return new URLSearchParams(hashQuery).get('model')?.trim() || null;
};

const writeSelectedModelToHash = (modelId: string | null): void => {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
  if (modelId) params.set('model', modelId);
  else params.delete('model');
  const query = params.toString();
  window.location.hash = query ? `/model-rankings?${query}` : '/model-rankings';
};

const matchesCatalogFilters = (
  model: OfficialModelCatalogEntry,
  filters: ModelLeaderboardFilters,
  search: string,
): boolean => {
  if (filters.stage !== 'all' && model.stage !== filters.stage) return false;
  if (filters.source !== 'all' && model.sourceType !== filters.source) return false;
  if (filters.language !== 'all' && !officialModelMatchesLanguage(model, filters.language)) return false;
  if (search.length > 0) {
    const haystack = `${model.name} ${model.description} ${model.id}`.toLowerCase();
    if (!haystack.includes(search)) return false;
  }
  return true;
};

export const useModelRankingsState = () => {
  const { user, getAuthToken, refreshSession, sendVerificationEmail } =
    useAuth();
  const { t } = useI18n();
  const client = useMemo(
    () => createModelReviewsClient({ getAuthToken, refreshSession }),
    [getAuthToken, refreshSession],
  );

  const [filters, setFilters] =
    useState<ModelLeaderboardFilters>(DEFAULT_FILTERS);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(() =>
    readSelectedModelFromHash(),
  );
  const [leaderboardError, setLeaderboardError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [reviewMutationError, setReviewMutationError] = useState<string | null>(
    null,
  );
  const [verificationSending, setVerificationSending] = useState(false);
  const [composerMode, setComposerMode] = useState<
    'closed' | 'create' | 'edit'
  >('closed');
  const [detailPage, setDetailPage] = useState(1);

  const deferredSearch = useDeferredValue(filters.search);
  const languageOptions = useMemo(() => listOfficialCatalogLanguages(), []);

  const effectiveFilters = useMemo(
    () => ({ ...filters, search: deferredSearch }),
    [deferredSearch, filters],
  );
  const filtersKey = useMemo(
    () => JSON.stringify(effectiveFilters),
    [effectiveFilters],
  );

  const selectedModel = useMemo(
    () =>
      selectedModelId ? findOfficialModelCatalogEntry(selectedModelId) : null,
    [selectedModelId],
  );

  const currentUserId = user?.id ?? 'anonymous';

  const leaderboardQuery = useModelReviewsLeaderboardQuery(
    client,
    currentUserId,
    effectiveFilters,
    filtersKey,
  );

  const detailQuery = useModelReviewDetailQuery(
    client,
    currentUserId,
    selectedModelId,
    detailPage,
    10,
  );

  const leaderboardData = leaderboardQuery.data ?? null;
  const detailData = detailQuery.data ?? null;
  const leaderboardLoading =
    leaderboardQuery.isLoading || leaderboardQuery.isFetching;
  const detailLoading = detailQuery.isLoading || detailQuery.isFetching;

  useEffect(() => {
    if (!leaderboardQuery.error) {
      setLeaderboardError(null);
      return;
    }
    setLeaderboardError(
      leaderboardQuery.error instanceof Error
        ? leaderboardQuery.error.message
        : t('ranking.error.loadFailed'),
    );
  }, [leaderboardQuery.error, t]);

  useEffect(() => {
    if (!detailQuery.error) {
      setDetailError(null);
      return;
    }
    setDetailError(
      detailQuery.error instanceof Error
        ? detailQuery.error.message
        : t('ranking.error.loadDetailFailed'),
    );
  }, [detailQuery.error, t]);

  useEffect(() => {
    if (!leaderboardData) return;
    const hashSelected = readSelectedModelFromHash();
    const preferredId =
      (hashSelected && findOfficialModelCatalogEntry(hashSelected)
        ? hashSelected
        : null) ??
      (selectedModelId && findOfficialModelCatalogEntry(selectedModelId)
        ? selectedModelId
        : null) ??
      leaderboardData.leaderboard[0]?.modelId ??
      OFFICIAL_MODEL_CATALOG[0]?.id ??
      null;
    if (preferredId !== selectedModelId) {
      setSelectedModelId(preferredId);
      setDetailPage(1);
      setComposerMode('closed');
      setReviewMutationError(null);
    }
  }, [leaderboardData, selectedModelId]);

  useEffect(() => {
    const sync = () => {
      const id = readSelectedModelFromHash();
      if (id && findOfficialModelCatalogEntry(id)) {
        setSelectedModelId(id);
        setDetailPage(1);
        setComposerMode('closed');
        setReviewMutationError(null);
      }
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const reviewedModelIds = useMemo(
    () => new Set(leaderboardData?.reviewedModelIds ?? []),
    [leaderboardData?.reviewedModelIds],
  );

  const normalizedSearch = deferredSearch.trim().toLowerCase();
  const modelsWithoutReviews = useMemo(
    () =>
      OFFICIAL_MODEL_CATALOG.filter(
        (m) =>
          !reviewedModelIds.has(m.id) &&
          matchesCatalogFilters(m, filters, normalizedSearch),
      ),
    [filters, normalizedSearch, reviewedModelIds],
  );

  const handleSelectModel = (modelId: string) => {
    setSelectedModelId(modelId);
    setDetailPage(1);
    setComposerMode('closed');
    setReviewMutationError(null);
    writeSelectedModelToHash(modelId);
  };

  const {
    upsertReviewMutation,
    deleteReviewMutation,
    refreshCurrentModel,
  } = useModelReviewMutations(
    client,
    currentUserId,
    selectedModelId,
    filtersKey,
  );

  const handleSubmitReview = async (payload: ModelReviewFormPayload) => {
    if (!selectedModelId) return;
    setReviewMutationError(null);
    try {
      await upsertReviewMutation.mutateAsync(payload);
      await refreshCurrentModel(selectedModelId, 1);
      setDetailPage(1);
      setComposerMode('closed');
    } catch (error) {
      setReviewMutationError(
        error instanceof Error
          ? error.message
          : t('ranking.error.saveReviewFailed'),
      );
    }
  };

  const handleDeleteReview = async () => {
    if (!selectedModelId) return;
    setReviewMutationError(null);
    try {
      await deleteReviewMutation.mutateAsync();
      await refreshCurrentModel(selectedModelId, 1);
      setDetailPage(1);
      setComposerMode('closed');
    } catch (error) {
      setReviewMutationError(
        error instanceof Error
          ? error.message
          : t('ranking.error.deleteReviewFailed'),
      );
    }
  };

  const handleSendVerification = async () => {
    setVerificationSending(true);
    try {
      await sendVerificationEmail();
    } finally {
      setVerificationSending(false);
    }
  };

  const bestOverall = leaderboardData?.globalStats.bestOverallModelId
    ? findOfficialModelCatalogEntry(
        leaderboardData.globalStats.bestOverallModelId,
      )
    : null;
  const bestCost = leaderboardData?.globalStats.bestCostBenefitModelId
    ? findOfficialModelCatalogEntry(
        leaderboardData.globalStats.bestCostBenefitModelId,
      )
    : null;

  return {
    t, user, filters, setFilters, languageOptions,
    selectedModelId, selectedModel, leaderboardData, detailData,
    leaderboardLoading, detailLoading, leaderboardError, detailError,
    reviewMutationError, verificationSending, composerMode, setComposerMode,
    setDetailPage, modelsWithoutReviews, bestOverall, bestCost,
    mutationPending: upsertReviewMutation.isPending || deleteReviewMutation.isPending,
    handleSelectModel, handleSubmitReview, handleDeleteReview, handleSendVerification,
  };
};
