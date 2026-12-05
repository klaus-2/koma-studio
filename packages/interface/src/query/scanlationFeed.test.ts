import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { FeedProfile } from "../services/scanlationFeed";
import {
  useScanlationFeedMutations,
  useScanlationFeedQuery,
  type ScanlationFeedClientLike,
} from "./scanlationFeed";

const mockProfile: FeedProfile = {
  userId: "user-1",
  status: "active",
  profileCompletedAt: null,
  postingApprovedAt: null,
  postingSuspendedUntil: null,
  rulesAcceptedAt: null,
  authorNotificationWebhookEnabled: false,
  authorNotificationWebhookConfigured: false,
};

function createClient(): ScanlationFeedClientLike {
  return {
    getProfile: vi.fn(async () => mockProfile),
    listPosts: vi.fn(async () => ({ posts: [] })),
    listSentApplications: vi.fn(async () => ({ applications: [] })),
    listReceivedApplications: vi.fn(async () => ({ applications: [] })),
    listModerationReports: vi.fn(async () => ({ reports: [] })),
    listModerationPosts: vi.fn(async () => ({ posts: [] })),
    listBans: vi.fn(async () => ({ bans: [] })),
    saveProfile: vi.fn(async (payload) => ({
      ...mockProfile,
      rulesAcceptedAt: payload.rulesAccepted ? "2026-12-04T00:00:00.000Z" : null,
    })),
    createPost: vi.fn(),
    applyToPost: vi.fn(),
    createReport: vi.fn(),
    updateModerationPost: vi.fn(),
    updateModerationReport: vi.fn(),
    createBan: vi.fn(),
  };
}

describe("useScanlationFeedQuery & useScanlationFeedMutations", () => {
  it("fetches only the new posts scope on tab switch and avoids refetch on mutation success", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);

    const client = createClient();

    const { result, rerender } = renderHook(
      ({ tab }) => ({
        query: useScanlationFeedQuery(client, "user-1", tab, false),
        mutations: useScanlationFeedMutations(client, tab, false, { id: "user-1" }),
      }),
      { initialProps: { tab: "recruitment" }, wrapper },
    );

    await waitFor(() => {
      expect(result.current.query.data?.profile.userId).toBe("user-1");
    });

    expect(client.getProfile).toHaveBeenCalledTimes(1);
    expect(client.listPosts).toHaveBeenCalledTimes(1);
    expect(client.listSentApplications).toHaveBeenCalledTimes(1);
    expect(client.listReceivedApplications).toHaveBeenCalledTimes(1);
    expect(client.listModerationReports).not.toHaveBeenCalled();

    rerender({ tab: "showcase" });
    await waitFor(() => {
      expect(client.listPosts).toHaveBeenCalledTimes(2);
    });
    expect(client.getProfile).toHaveBeenCalledTimes(1);
    expect(client.listSentApplications).toHaveBeenCalledTimes(1);
    expect(client.listReceivedApplications).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.mutations.saveProfileMutation.mutateAsync({ rulesAccepted: true });
    });

    await waitFor(() => {
      expect(result.current.query.data?.profile.rulesAcceptedAt).toBe(
        "2026-12-04T00:00:00.000Z",
      );
    });
    expect(client.getProfile).toHaveBeenCalledTimes(1);
    expect(client.listPosts).toHaveBeenCalledTimes(2);
  });
});
