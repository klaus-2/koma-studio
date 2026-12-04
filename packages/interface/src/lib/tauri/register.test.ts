import { describe, expect, it, vi } from "vitest";
import { localApiSessionHeader } from "@shared/desktop-api";
import {
  invalidateLocalApiSessionSecret,
  loadMemoizedLocalApiSessionSecret,
} from "./local-api-session-secret";
import { createLocalApiSessionFetch, type FetchFn } from "./register";

describe("createLocalApiSessionFetch", () => {
  it("tracks dynamic localApiUrl updates and attaches the session secret header only to matching origins", async () => {
    const calls: Array<{ url: string; sessionHeader: string | null }> = [];
    const underlyingFetch: FetchFn = vi.fn(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      calls.push({ url, sessionHeader: headers.get(localApiSessionHeader) });
      return new Response("{}", { status: 200 });
    });

    let currentBase = "http://127.0.0.1:8001";
    const wrappedFetch = createLocalApiSessionFetch(
      underlyingFetch,
      () => currentBase,
      async () => "secret-token-123",
    );

    await wrappedFetch("http://127.0.0.1:8001/health");
    await wrappedFetch("https://example.com/public");

    // Simulate desktop:runtime-config:updated moving the sidecar to an ephemeral port.
    currentBase = "http://127.0.0.1:51606";
    await wrappedFetch("http://127.0.0.1:51606/pipeline/batch");
    await wrappedFetch("http://127.0.0.1:8001/health");

    expect(calls).toEqual([
      { url: "http://127.0.0.1:8001/health", sessionHeader: "secret-token-123" },
      { url: "https://example.com/public", sessionHeader: null },
      { url: "http://127.0.0.1:51606/pipeline/batch", sessionHeader: "secret-token-123" },
      { url: "http://127.0.0.1:8001/health", sessionHeader: null },
    ]);
  });

  it("memoizes concurrent session secret loads and reloads after invalidation or error", async () => {
    invalidateLocalApiSessionSecret();
    const fetcher = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("secret-1")
      .mockRejectedValueOnce(new Error("sidecar restarting"))
      .mockResolvedValueOnce("secret-2");

    const firstBatch = await Promise.all([
      loadMemoizedLocalApiSessionSecret(fetcher),
      loadMemoizedLocalApiSessionSecret(fetcher),
      loadMemoizedLocalApiSessionSecret(fetcher),
      loadMemoizedLocalApiSessionSecret(fetcher),
      loadMemoizedLocalApiSessionSecret(fetcher),
    ]);
    expect(firstBatch).toEqual([
      "secret-1",
      "secret-1",
      "secret-1",
      "secret-1",
      "secret-1",
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);

    invalidateLocalApiSessionSecret();
    const failed = await loadMemoizedLocalApiSessionSecret(fetcher);
    expect(failed).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);

    const recovered = await loadMemoizedLocalApiSessionSecret(fetcher);
    expect(recovered).toBe("secret-2");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
