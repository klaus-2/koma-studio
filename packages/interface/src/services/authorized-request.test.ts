import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeProvider } from "../lib/desktop-bridge";
import { fetchWithTimeoutAndRetry } from "../utils/http";
import { createAuthorizedRequest } from "./authorized-request";

vi.mock("../utils/http", () => ({
  fetchWithTimeoutAndRetry: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchWithTimeoutAndRetry);

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null });
});

describe("createAuthorizedRequest", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });

  it("coalesces concurrent refreshSession calls when token is missing", async () => {
    const pendingRefresh: { resolve: ((value: string | null) => void) | null } = {
      resolve: null,
    };
    const refreshSession = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          pendingRefresh.resolve = resolve;
        }),
    );

    mockedFetch.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const request = createAuthorizedRequest({
      getAuthToken: () => null,
      refreshSession,
    });

    const pending = Promise.all([
      request<{ ok: boolean }>("/api/one"),
      request<{ ok: boolean }>("/api/two"),
      request<{ ok: boolean }>("/api/three"),
      request<{ ok: boolean }>("/api/four"),
    ]);

    pendingRefresh.resolve?.("fresh-token");
    const results = await pending;

    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(4);
  });

  it("retries refreshSession on the next request after a rejection", async () => {
    const refreshSession = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce("recovered-token");

    mockedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const request = createAuthorizedRequest({
      getAuthToken: () => null,
      refreshSession,
    });

    await expect(request("/api/fail")).rejects.toThrow("network down");
    const ok = await request<{ ok: boolean }>("/api/retry");

    expect(refreshSession).toHaveBeenCalledTimes(2);
    expect(ok).toEqual({ ok: true });
  });
});
