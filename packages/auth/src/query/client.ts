import { QueryClient } from "@tanstack/react-query";

export const appQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
    mutations: {
      retry: 0,
    },
  },
});

export const appQueryKeys = {
  auth: {
    session: ["auth", "session"] as const,
  },
  authConfig: ["auth-config"] as const,
  modelReviews: {
    leaderboard: (userId: string, filtersKey: string) =>
      ["model-reviews", "leaderboard", userId, filtersKey] as const,
    detail: (userId: string, modelId: string, page: number, pageSize: number) =>
      ["model-reviews", "detail", userId, modelId, page, pageSize] as const,
  },
  scanlationFeed: {
    data: (userId: string, tab: string, canModerate: boolean) =>
      ["scanlation-feed", "data", userId, tab, canModerate] as const,
  },
};
