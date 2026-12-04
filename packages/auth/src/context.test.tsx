import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AuthProvider, useAuthContext, type AuthUser } from "./context";
import { appQueryKeys } from "./query/client";
import { setRuntimeAdapter, type KomaRuntimeAdapter } from "./runtime-adapter";
import { setUiI18n } from "@koma/ui/i18n-port";
import type {
  DesktopApiEnvelope,
  DesktopAuthApiPort,
  DesktopAuthSessionSnapshot,
} from "@koma/types/desktop-api";

const SESSION_USER: AuthUser = {
  id: "user-1",
  email: "user@example.test",
  emailVerified: true,
};

const sessionEnvelope = (
  accessToken: string,
): DesktopApiEnvelope<DesktopAuthSessionSnapshot | null> => ({
  ok: true,
  status: 200,
  payload: { user: { ...SESSION_USER }, accessToken },
});

const buildDesktopAuthApi = (
  sessionImpl: () => Promise<DesktopApiEnvelope<DesktopAuthSessionSnapshot | null>>,
): DesktopAuthApiPort => ({
  config: async () => ({ ok: true, status: 200, payload: null }),
  session: sessionImpl,
  refreshSession: async () => ({ ok: true, status: 200, payload: { refreshed: false } }),
  login: async () => ({
    ok: true,
    status: 200,
    payload: { user: { ...SESSION_USER }, accessToken: "" },
  }),
  register: async () => ({
    ok: true,
    status: 200,
    payload: { user: { ...SESSION_USER }, accessToken: "" },
  }),
  setTravelToken: async () => ({ ok: true, status: 200, payload: null }),
  createTravelToken: async () => ({ ok: true, status: 200, payload: null }),
  verifyEmail: async () => ({ ok: true, status: 200, payload: null }),
  confirmEmail: async () => ({ ok: true, status: 200, payload: null }),
  forgotPassword: async () => ({ ok: true, status: 200, payload: null }),
  resetPassword: async () => ({ ok: true, status: 200, payload: null }),
  signOut: async () => undefined,
});

const buildAdapter = (
  desktopAuthApi: DesktopAuthApiPort,
  options?: { authDisabled?: boolean },
): KomaRuntimeAdapter => ({
  isDesktopRuntime: () => true,
  getDesktopAuthApi: () => desktopAuthApi,
  isAuthDisabled: () => options?.authDisabled ?? false,
  buildUrl: (_base, routePath) => `https://auth.test${routePath}`,
  getDesktopUpdatePolicyHeaders: () => ({}),
  useUpdaterBlocking: () => false,
});

let probeRenders = 0;
let latestUser: AuthUser | null = null;
let latestRefresh: (() => Promise<string | null>) | null = null;
let latestGetToken: (() => string | null) | null = null;
let latestAuthenticated = false;
let latestAuthDisabled = false;
let latestLoading = false;
let latestLogout: (() => Promise<void>) | null = null;

const Probe = () => {
  probeRenders += 1;
  const { user, refreshSession, getAuthToken, isAuthenticated, isAuthDisabled, isLoading, logout } =
    useAuthContext();
  latestUser = user;
  latestRefresh = refreshSession;
  latestGetToken = getAuthToken;
  latestAuthenticated = isAuthenticated;
  latestAuthDisabled = isAuthDisabled;
  latestLoading = isLoading;
  latestLogout = logout;
  return null;
};

const renderProbe = (
  sessionImpl: () => Promise<DesktopApiEnvelope<DesktopAuthSessionSnapshot | null>>,
  options?: { authDisabled?: boolean },
) => {
  setRuntimeAdapter(buildAdapter(buildDesktopAuthApi(sessionImpl), options));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </QueryClientProvider>,
  );
  return queryClient;
};

describe("AuthProvider session snapshot identity", () => {
  beforeEach(() => {
    setUiI18n(() => ({ t: (key: string) => key, locale: "en" }));
    probeRenders = 0;
    latestUser = null;
    latestRefresh = null;
    latestGetToken = null;
    latestAuthenticated = false;
    latestAuthDisabled = false;
    latestLoading = false;
  });

  it("keeps the user identity across structurally equal refreshes", async () => {
    const sessionImpl = vi.fn(async () => sessionEnvelope("token-1"));
    renderProbe(sessionImpl);

    await waitFor(() => expect(latestUser).not.toBeNull());
    const settledRenders = probeRenders;
    const firstUser = latestUser;
    expect(firstUser).not.toBeNull();

    await act(async () => {
      await latestRefresh?.();
    });

    expect(latestUser).toBe(firstUser);
    expect(probeRenders).toBe(settledRenders);
  });

  it("shares the user branch when only the access token rotates", async () => {
    const sessionImpl = vi.fn(async () => sessionEnvelope("token-1"));
    renderProbe(sessionImpl);

    await waitFor(() => expect(latestUser).not.toBeNull());
    const firstUser = latestUser;
    expect(latestGetToken?.()).toBe("token-1");

    sessionImpl.mockImplementation(async () => sessionEnvelope("token-2"));
    await act(async () => {
      await latestRefresh?.();
    });

    await waitFor(() => expect(latestGetToken?.()).toBe("token-2"));
    expect(latestUser).toBe(firstUser);
  });

  it("skips desktop session fetch on mount when auth is disabled", async () => {
    const sessionImpl = vi.fn(async () => sessionEnvelope("token-1"));
    renderProbe(sessionImpl, { authDisabled: true });

    await act(async () => {
      await Promise.resolve();
    });

    expect(sessionImpl).not.toHaveBeenCalled();
    expect(latestAuthenticated).toBe(true);
    expect(latestAuthDisabled).toBe(true);
    expect(latestLoading).toBe(false);
    expect(latestUser).toBeNull();
  });

  it("purges user-scoped feed and model review caches on logout", async () => {
    const sessionImpl = vi.fn(async () => sessionEnvelope("token-1"));
    const queryClient = renderProbe(sessionImpl);

    await waitFor(() => expect(latestUser).not.toBeNull());

    const feedKey = appQueryKeys.scanlationFeed.data("user-1", "recruitment", false);
    const reviewsKey = appQueryKeys.modelReviews.leaderboard("user-1", "all");
    queryClient.setQueryData(feedKey, { posts: ["secret"] });
    queryClient.setQueryData(reviewsKey, { leaderboard: ["secret"] });

    await act(async () => {
      await latestLogout?.();
    });

    expect(queryClient.getQueryData(feedKey)).toBeUndefined();
    expect(queryClient.getQueryData(reviewsKey)).toBeUndefined();
  });
});
