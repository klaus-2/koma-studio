import { afterEach, describe, expect, it } from "vitest";

import { parseHashRoute, resolveInitialPreloadRoute } from "./app-router";

describe("app-router initial route and preload target", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/");
    window.location.hash = "";
  });

  it("defaults to dashboard when no hash or token is present", () => {
    window.history.replaceState({}, "", "/");
    window.location.hash = "";

    expect(parseHashRoute()).toBe("dashboard");
  });

  it("parses reset-password when token query parameter is present", () => {
    window.history.replaceState({}, "", "/?token=abc123");
    window.location.hash = "";

    expect(parseHashRoute()).toBe("reset-password");
  });

  it("preloads login instead of dashboard on cold start default route", () => {
    expect(resolveInitialPreloadRoute("dashboard")).toBe("login");
    expect(resolveInitialPreloadRoute("reset-password")).toBe("reset-password");
    expect(resolveInitialPreloadRoute("register")).toBe("register");
  });
});
