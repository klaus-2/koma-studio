import assert from "node:assert/strict";
import test from "node:test";

import { env } from "../src/config/env.js";
import { withLoopbackApp } from "./http-test-app.js";

const allowedOrigin = env.allowedOrigins[0] ?? "http://127.0.0.1:5173";
const disallowedOrigin = "https://not-allowed.example";

const headerIncludes = (value: string | null, expected: string): boolean =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .includes(expected.toLowerCase());

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRecord = async (response: globalThis.Response): Promise<Record<string, unknown>> => {
  const payload: unknown = await response.json();
  if (!isRecord(payload)) {
    assert.fail("Expected JSON object response payload");
  }
  return payload;
};

test("GET /api/auth/config exposes runtime flags with sensitive response headers and no x-powered-by", async () => {
  await withLoopbackApp(async (app) => {
    const response = await fetch(`${app.baseUrl}/api/auth/config`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    assert.equal(response.headers.get("pragma"), "no-cache");
    assert.ok(headerIncludes(response.headers.get("vary"), "authorization"));

    const payload = await readRecord(response);
    assert.equal(typeof payload.captchaEnabled, "boolean");
    assert.equal(typeof payload.emailDeliveryEnabled, "boolean");
    assert.equal(typeof payload.desktopClientEnforced, "boolean");
  });
});

test("CORS middleware allows configured origins, answers preflight, and blocks disallowed origins", async () => {
  await withLoopbackApp(async (app) => {
    const adminCors = await fetch(`${app.baseUrl}/api/admin/bootstrap`, {
      headers: { origin: allowedOrigin },
    });
    assert.equal(adminCors.status, 401);
    assert.equal(adminCors.headers.get("cache-control"), "no-store, max-age=0");
    assert.equal(adminCors.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal(adminCors.headers.get("x-powered-by"), null);
    await adminCors.body?.cancel();

    const deniedCors = await fetch(`${app.baseUrl}/api/auth/config`, {
      headers: { origin: disallowedOrigin },
    });
    assert.equal(deniedCors.status, 200);
    assert.equal(deniedCors.headers.get("access-control-allow-origin"), null);
    await deniedCors.body?.cancel();

    const preflight = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "OPTIONS",
      headers: {
        origin: allowedOrigin,
        "access-control-request-method": "POST",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
    await preflight.body?.cancel();
  });
});

test("protected routes reject unauthenticated requests with 401 AUTH_SESSION_REQUIRED", async () => {
  await withLoopbackApp(async (app) => {
    const unauthenticatedRequests: Array<{ path: string; method: "GET" | "POST" | "PUT"; body?: string }> = [
      { path: "/api/admin/bootstrap", method: "GET" },
      { path: "/api/auth/verify", method: "GET" },
      { path: "/api/auth/verify-email", method: "POST", body: "{}" },
      { path: "/api/auth/locale", method: "POST", body: "{}" },
      { path: "/api/model-reviews/models/demo/my-review", method: "PUT", body: "{}" },
      { path: "/api/feed/posts", method: "GET" },
      { path: "/api/feed/posts", method: "POST", body: "{}" },
    ];

    for (const request of unauthenticatedRequests) {
      const response = await fetch(`${app.baseUrl}${request.path}`, {
        method: request.method,
        headers: { "content-type": "application/json" },
        body: request.body,
      });
      assert.equal(response.status, 401, `${request.method} ${request.path}`);
      const payload = await readRecord(response);
      assert.equal(payload.code, "AUTH_SESSION_REQUIRED", `${request.method} ${request.path}`);
    }
  });
});

test("validation, path-traversal guard, and 404 fallback enforce request contracts", async () => {
  await withLoopbackApp(async (app) => {
    const invalidLogin = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", password: "" }),
    });
    assert.equal(invalidLogin.status, 400);
    const loginPayload = await readRecord(invalidLogin);
    assert.equal(typeof loginPayload.error, "string");

    const invalidForgotPassword = await fetch(`${app.baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(invalidForgotPassword.status, 400);
    const forgotPayload = await readRecord(invalidForgotPassword);
    assert.equal(typeof forgotPayload.error, "string");

    const traversal = await fetch(`${app.baseUrl}/api/auth/..%2Fsecret`);
    assert.equal(traversal.status, 400);
    const traversalPayload = await readRecord(traversal);
    assert.equal(typeof traversalPayload.error, "string");

    const unknownRoute = await fetch(`${app.baseUrl}/api/does-not-exist`);
    assert.equal(unknownRoute.status, 404);
    assert.equal(unknownRoute.headers.get("x-powered-by"), null);
    await unknownRoute.body?.cancel();
  });
});
