import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { appQueryKeys } from "./client";
import type {
  ModelLeaderboardFilters,
  ModelLeaderboardResponse,
  ModelReviewDetailResponse,
  ModelReviewFormPayload,
} from "../services/modelReviews";

interface ModelReviewsClientLike {
  fetchLeaderboard: (
    filters: ModelLeaderboardFilters,
    signal?: AbortSignal,
  ) => Promise<ModelLeaderboardResponse>;
  fetchModelDetail: (
    modelId: string,
    page?: number,
    pageSize?: number,
    signal?: AbortSignal,
  ) => Promise<ModelReviewDetailResponse>;
  upsertMyReview: (modelId: string, payload: ModelReviewFormPayload) => Promise<unknown>;
  deleteMyReview: (modelId: string) => Promise<unknown>;
}

export const useModelReviewsLeaderboardQuery = (
  client: ModelReviewsClientLike,
  userId: string,
  filters: ModelLeaderboardFilters,
  filtersKey: string,
) =>
  useQuery({
    queryKey: appQueryKeys.modelReviews.leaderboard(userId, filtersKey),
    queryFn: ({ signal }) => client.fetchLeaderboard(filters, signal),
  });

export const useModelReviewDetailQuery = (
  client: ModelReviewsClientLike,
  userId: string,
  modelId: string | null,
  page: number,
  pageSize: number,
) =>
  useQuery({
    queryKey: modelId
      ? appQueryKeys.modelReviews.detail(userId, modelId, page, pageSize)
      : ["model-reviews", "detail", userId, "idle"],
    queryFn: ({ signal }) => client.fetchModelDetail(modelId as string, page, pageSize, signal),
    enabled: Boolean(modelId),
  });

export const useModelReviewMutations = (
  client: ModelReviewsClientLike,
  userId: string,
  modelId: string | null,
  filtersKey: string,
) => {
  const queryClient = useQueryClient();

  const refreshCurrentModel = async (targetId: string, page = 1, pageSize = 10) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: appQueryKeys.modelReviews.leaderboard(userId, filtersKey),
      }),
      queryClient.invalidateQueries({
        queryKey: appQueryKeys.modelReviews.detail(userId, targetId, page, pageSize),
      }),
    ]);
  };

  const upsertReviewMutation = useMutation({
    mutationFn: (payload: ModelReviewFormPayload) =>
      client.upsertMyReview(modelId as string, payload),
  });

  const deleteReviewMutation = useMutation({
    mutationFn: () => client.deleteMyReview(modelId as string),
  });

  return {
    upsertReviewMutation,
    deleteReviewMutation,
    refreshCurrentModel,
  };
};
