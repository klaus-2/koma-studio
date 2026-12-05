import { useCallback, useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { appQueryKeys } from "./client";
import type {
  FeedApplication,
  FeedBan,
  FeedPost,
  FeedProfile,
  FeedReport,
} from "../services/scanlationFeed";

export interface ScanlationFeedClientLike {
  getProfile: (signal?: AbortSignal) => Promise<FeedProfile>;
  listPosts: (
    params?: { type?: "recruitment" | "showcase" | "all"; mine?: boolean },
    signal?: AbortSignal,
  ) => Promise<{ posts: FeedPost[] }>;
  listSentApplications: (signal?: AbortSignal) => Promise<{ applications: FeedApplication[] }>;
  listReceivedApplications: (signal?: AbortSignal) => Promise<{ applications: FeedApplication[] }>;
  listModerationReports: (signal?: AbortSignal) => Promise<{ reports: FeedReport[] }>;
  listModerationPosts: (
    params?: { type?: "recruitment" | "showcase" | "all" },
    signal?: AbortSignal,
  ) => Promise<{ posts: FeedPost[] }>;
  listBans: (signal?: AbortSignal) => Promise<{ bans: FeedBan[] }>;
  saveProfile: (payload: {
    rulesAccepted?: boolean;
    authorNotificationWebhookEnabled?: boolean;
    authorNotificationWebhookUrl?: string;
  }) => Promise<FeedProfile>;
  createPost: (payload: Record<string, unknown>) => Promise<FeedPost>;
  applyToPost: (postId: string, payload: Record<string, unknown>) => Promise<FeedApplication>;
  createReport: (payload: { postId: string; reasonCode: string; details?: string }) => Promise<FeedReport>;
  updateModerationPost: (payload: Record<string, unknown>) => Promise<FeedPost>;
  updateModerationReport: (payload: Record<string, unknown>) => Promise<FeedReport>;
  createBan: (payload: Record<string, unknown>) => Promise<FeedBan>;
}

export interface ScanlationFeedQueryData {
  profile: FeedProfile;
  posts: FeedPost[];
  sentApplications: FeedApplication[];
  receivedApplications: FeedApplication[];
  reports: FeedReport[];
  bans: FeedBan[];
}

type FeedPostsScope = "recruitment" | "showcase" | "moderation";

const resolvePostsScope = (tab: string, canModerate: boolean): FeedPostsScope =>
  canModerate && tab === "moderation"
    ? "moderation"
    : tab === "showcase"
      ? "showcase"
      : "recruitment";

const EMPTY_POSTS: FeedPost[] = [];
const EMPTY_APPLICATIONS: FeedApplication[] = [];
const EMPTY_REPORTS: FeedReport[] = [];
const EMPTY_BANS: FeedBan[] = [];

export const useScanlationFeedQuery = (
  client: ScanlationFeedClientLike,
  userId: string,
  tab: string,
  canModerate: boolean,
) => {
  const postsScope = resolvePostsScope(tab, canModerate);
  const moderationEnabled = canModerate && tab === "moderation";

  const profileQuery = useQuery({
    queryKey: appQueryKeys.scanlationFeed.profile(userId),
    queryFn: ({ signal }) => client.getProfile(signal),
  });

  const postsQuery = useQuery({
    queryKey: appQueryKeys.scanlationFeed.posts(userId, postsScope),
    queryFn: async ({ signal }) => {
      if (postsScope === "moderation") {
        const result = await client.listModerationPosts(undefined, signal);
        return result.posts;
      }
      const result = await client.listPosts({ type: postsScope }, signal);
      return result.posts;
    },
  });

  const sentAppsQuery = useQuery({
    queryKey: appQueryKeys.scanlationFeed.sentApplications(userId),
    queryFn: async ({ signal }) => (await client.listSentApplications(signal)).applications,
  });

  const receivedAppsQuery = useQuery({
    queryKey: appQueryKeys.scanlationFeed.receivedApplications(userId),
    queryFn: async ({ signal }) => (await client.listReceivedApplications(signal)).applications,
  });

  const reportsQuery = useQuery({
    queryKey: appQueryKeys.scanlationFeed.reports(userId),
    queryFn: async ({ signal }) => (await client.listModerationReports(signal)).reports,
    enabled: moderationEnabled,
  });

  const bansQuery = useQuery({
    queryKey: appQueryKeys.scanlationFeed.bans(userId),
    queryFn: async ({ signal }) => (await client.listBans(signal)).bans,
    enabled: moderationEnabled,
  });

  const data = useMemo<ScanlationFeedQueryData | undefined>(() => {
    if (!profileQuery.data) {
      return undefined;
    }
    return {
      profile: profileQuery.data,
      posts: postsQuery.data ?? EMPTY_POSTS,
      sentApplications: sentAppsQuery.data ?? EMPTY_APPLICATIONS,
      receivedApplications: receivedAppsQuery.data ?? EMPTY_APPLICATIONS,
      reports: moderationEnabled ? (reportsQuery.data ?? EMPTY_REPORTS) : EMPTY_REPORTS,
      bans: moderationEnabled ? (bansQuery.data ?? EMPTY_BANS) : EMPTY_BANS,
    };
  }, [
    bansQuery.data,
    moderationEnabled,
    postsQuery.data,
    profileQuery.data,
    receivedAppsQuery.data,
    reportsQuery.data,
    sentAppsQuery.data,
  ]);

  const isLoading =
    profileQuery.isLoading ||
    postsQuery.isLoading ||
    sentAppsQuery.isLoading ||
    receivedAppsQuery.isLoading ||
    (moderationEnabled && (reportsQuery.isLoading || bansQuery.isLoading));

  const isFetching =
    profileQuery.isFetching ||
    postsQuery.isFetching ||
    sentAppsQuery.isFetching ||
    receivedAppsQuery.isFetching ||
    (moderationEnabled && (reportsQuery.isFetching || bansQuery.isFetching));

  const error =
    profileQuery.error ??
    postsQuery.error ??
    sentAppsQuery.error ??
    receivedAppsQuery.error ??
    (moderationEnabled ? (reportsQuery.error ?? bansQuery.error) : null);

  const refetch = useCallback(async () => {
    const tasks: Array<Promise<unknown>> = [
      profileQuery.refetch(),
      postsQuery.refetch(),
      sentAppsQuery.refetch(),
      receivedAppsQuery.refetch(),
    ];
    if (moderationEnabled) {
      tasks.push(reportsQuery.refetch(), bansQuery.refetch());
    }
    await Promise.all(tasks);
  }, [
    bansQuery,
    moderationEnabled,
    postsQuery,
    profileQuery,
    receivedAppsQuery,
    reportsQuery,
    sentAppsQuery,
  ]);

  return {
    data,
    isLoading,
    isFetching,
    isError: error !== null,
    error,
    refetch,
  };
};

const optimisticFeedPost = (payload: Record<string, unknown>, currentUser: {
  id?: string;
  name?: string;
  email?: string;
}): FeedPost => ({
  id: `temp-post-${Date.now()}`,
  type: (payload.type as FeedPost["type"]) ?? "recruitment",
  title: String(payload.title ?? ""),
  summary: typeof payload.summary === "string" ? payload.summary : null,
  body: String(payload.body ?? ""),
  status: "published",
  moderationStatus: "clean",
  riskScore: 0,
  riskReasons: [],
  externalLinks: [],
  media: Array.isArray(payload.media) ? (payload.media as FeedPost["media"]) : [],
  recruitment: (payload.recruitment as FeedPost["recruitment"]) ?? null,
  showcase: (payload.showcase as FeedPost["showcase"]) ?? null,
  expiresAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  author: {
    id: currentUser.id ?? "me",
    name: currentUser.name ?? "",
    email: currentUser.email ?? "",
  },
});

export const useScanlationFeedMutations = (
  client: ScanlationFeedClientLike,
  tab: string,
  canModerate: boolean,
  currentUser: { id?: string; name?: string; email?: string },
) => {
  const queryClient = useQueryClient();
  const userId = currentUser.id ?? "anonymous";
  const postsScope = resolvePostsScope(tab, canModerate);

  const profileKey = appQueryKeys.scanlationFeed.profile(userId);
  const postsKey = appQueryKeys.scanlationFeed.posts(userId, postsScope);
  const sentAppsKey = appQueryKeys.scanlationFeed.sentApplications(userId);
  const reportsKey = appQueryKeys.scanlationFeed.reports(userId);
  const bansKey = appQueryKeys.scanlationFeed.bans(userId);

  const saveProfileMutation = useMutation({
    mutationFn: (payload: Parameters<ScanlationFeedClientLike["saveProfile"]>[0]) =>
      client.saveProfile(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: profileKey });
      const previous = queryClient.getQueryData<FeedProfile>(profileKey);
      if (previous) {
        queryClient.setQueryData<FeedProfile>(profileKey, {
          ...previous,
          rulesAcceptedAt: payload.rulesAccepted
            ? previous.rulesAcceptedAt ?? new Date().toISOString()
            : previous.rulesAcceptedAt,
          authorNotificationWebhookEnabled:
            payload.authorNotificationWebhookEnabled ?? previous.authorNotificationWebhookEnabled,
          authorNotificationWebhookConfigured:
            typeof payload.authorNotificationWebhookUrl === "string"
              ? payload.authorNotificationWebhookUrl.trim().length > 0
              : previous.authorNotificationWebhookConfigured,
        });
      }
      return { previous };
    },
    onSuccess: (updatedProfile) => {
      queryClient.setQueryData<FeedProfile>(profileKey, updatedProfile);
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(profileKey, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: profileKey });
    },
  });

  const createPostMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => client.createPost(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: postsKey });
      const previous = queryClient.getQueryData<FeedPost[]>(postsKey);
      const optimistic = optimisticFeedPost(payload, currentUser);
      if (previous) {
        queryClient.setQueryData<FeedPost[]>(postsKey, [optimistic, ...previous]);
      }
      return { previous, optimisticId: optimistic.id };
    },
    onSuccess: (createdPost, _payload, context) => {
      queryClient.setQueryData<FeedPost[]>(postsKey, (current) => {
        if (!current) return [createdPost];
        const filtered = context?.optimisticId
          ? current.filter((post) => post.id !== context.optimisticId)
          : current;
        return [createdPost, ...filtered.filter((post) => post.id !== createdPost.id)];
      });
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(postsKey, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: postsKey });
    },
  });

  const applyToPostMutation = useMutation({
    mutationFn: ({ postId, payload }: { postId: string; payload: Record<string, unknown> }) =>
      client.applyToPost(postId, payload),
    onMutate: async ({ postId, payload }) => {
      await queryClient.cancelQueries({ queryKey: sentAppsKey });
      const previous = queryClient.getQueryData<FeedApplication[]>(sentAppsKey);
      const currentPosts = queryClient.getQueryData<FeedPost[]>(postsKey) ?? EMPTY_POSTS;
      const optimistic: FeedApplication = {
        id: `temp-application-${Date.now()}`,
        postId,
        postTitle: currentPosts.find((post) => post.id === postId)?.title ?? "Post",
        applicantUserId: currentUser.id ?? "me",
        applicantName: currentUser.name ?? "",
        applicantEmail: currentUser.email ?? "",
        status: "submitted",
        message: String(payload.message ?? ""),
        experience: typeof payload.experience === "string" ? payload.experience : null,
        availabilityHoursPerWeek:
          typeof payload.availabilityHoursPerWeek === "number"
            ? payload.availabilityHoursPerWeek
            : null,
        availabilityDays: Array.isArray(payload.availabilityDays)
          ? (payload.availabilityDays as string[])
          : [],
        preferredContact:
          (payload.preferredContact as FeedApplication["preferredContact"]) ?? null,
        portfolioLinks: Array.isArray(payload.portfolioLinks)
          ? (payload.portfolioLinks as string[])
          : [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      if (previous) {
        queryClient.setQueryData<FeedApplication[]>(sentAppsKey, [optimistic, ...previous]);
      }
      return { previous, optimisticId: optimistic.id };
    },
    onSuccess: (createdApp, _variables, context) => {
      queryClient.setQueryData<FeedApplication[]>(sentAppsKey, (current) => {
        if (!current) return [createdApp];
        const filtered = context?.optimisticId
          ? current.filter((app) => app.id !== context.optimisticId)
          : current;
        return [createdApp, ...filtered.filter((app) => app.id !== createdApp.id)];
      });
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(sentAppsKey, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: sentAppsKey });
    },
  });

  const createReportMutation = useMutation({
    mutationFn: (payload: { postId: string; reasonCode: string; details?: string }) =>
      client.createReport(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: postsKey });
      const previousPosts = queryClient.getQueryData<FeedPost[]>(postsKey);
      if (previousPosts) {
        queryClient.setQueryData<FeedPost[]>(
          postsKey,
          previousPosts.map((post) =>
            post.id === payload.postId && post.moderationStatus === "clean"
              ? { ...post, moderationStatus: "flagged" as const }
              : post,
          ),
        );
      }
      return { previousPosts };
    },
    onSuccess: (createdReport) => {
      queryClient.setQueryData<FeedReport[]>(reportsKey, (current) =>
        current ? [createdReport, ...current.filter((r) => r.id !== createdReport.id)] : current,
      );
    },
    onError: (_error, _payload, context) => {
      if (context?.previousPosts) {
        queryClient.setQueryData(postsKey, context.previousPosts);
      }
      void queryClient.invalidateQueries({ queryKey: postsKey });
    },
  });

  const updateModerationPostMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => client.updateModerationPost(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: postsKey });
      const previous = queryClient.getQueryData<FeedPost[]>(postsKey);
      if (previous && typeof payload.id === "string") {
        queryClient.setQueryData<FeedPost[]>(
          postsKey,
          previous.map((post) =>
            post.id === payload.id ? ({ ...post, ...payload } as FeedPost) : post,
          ),
        );
      }
      return { previous };
    },
    onSuccess: (updatedPost) => {
      queryClient.setQueryData<FeedPost[]>(postsKey, (current) =>
        current
          ? current.map((post) => (post.id === updatedPost.id ? updatedPost : post))
          : current,
      );
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(postsKey, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: postsKey });
    },
  });

  const updateModerationReportMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => client.updateModerationReport(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: reportsKey });
      const previous = queryClient.getQueryData<FeedReport[]>(reportsKey);
      if (previous && typeof payload.id === "string") {
        queryClient.setQueryData<FeedReport[]>(
          reportsKey,
          previous.map((report) =>
            report.id === payload.id ? ({ ...report, ...payload } as FeedReport) : report,
          ),
        );
      }
      return { previous };
    },
    onSuccess: (updatedReport) => {
      queryClient.setQueryData<FeedReport[]>(reportsKey, (current) =>
        current
          ? current.map((report) => (report.id === updatedReport.id ? updatedReport : report))
          : current,
      );
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(reportsKey, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: reportsKey });
    },
  });

  const createBanMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => client.createBan(payload),
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: bansKey });
      const previous = queryClient.getQueryData<FeedBan[]>(bansKey);
      const optimistic: FeedBan = {
        banId: `temp-ban-${Date.now()}`,
        activeBan: {
          title: "Acesso bloqueado",
          detail: `${String(payload.reason ?? "")} Escopo: ${String(payload.scope ?? "account_only")}.`,
          temporary: false,
          reason: String(payload.reason ?? ""),
          scope: String(payload.scope ?? "account_only") as FeedBan["activeBan"]["scope"],
          expiresAt: null,
        },
        matchedTargets: [],
      };
      if (previous) {
        queryClient.setQueryData<FeedBan[]>(bansKey, [optimistic, ...previous]);
      }
      return { previous, optimisticId: optimistic.banId };
    },
    onSuccess: (createdBan, _payload, context) => {
      queryClient.setQueryData<FeedBan[]>(bansKey, (current) => {
        if (!current) return [createdBan];
        const filtered = context?.optimisticId
          ? current.filter((ban) => ban.banId !== context.optimisticId)
          : current;
        return [createdBan, ...filtered.filter((ban) => ban.banId !== createdBan.banId)];
      });
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(bansKey, context.previous);
      }
      void queryClient.invalidateQueries({ queryKey: bansKey });
    },
  });

  return {
    saveProfileMutation,
    createPostMutation,
    applyToPostMutation,
    createReportMutation,
    updateModerationPostMutation,
    updateModerationReportMutation,
    createBanMutation,
  };
};
