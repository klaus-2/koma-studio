import assert from "node:assert/strict";
import test from "node:test";

import { env } from "../src/config/env.js";
import { createGeneralLimiter } from "../src/security/rate-limiter.js";
import type { EmailLocale } from "../src/services/locale.js";
import { tServer } from "../src/services/server-i18n.js";
import { withLoopbackApp } from "./http-test-app.js";

const allowedOrigin = env.allowedOrigins[0] ?? "http://127.0.0.1:5173";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readError = async (response: globalThis.Response): Promise<string> => {
  const payload: unknown = await response.json();
  if (!isRecord(payload) || typeof payload.error !== "string") {
    assert.fail("Expected JSON object with a string error");
  }
  return payload.error;
};

const assertHelmetHeaders = (response: globalThis.Response): void => {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.match(response.headers.get("content-security-policy") ?? "", /default-src/);
  assert.match(response.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
  assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin");
};

const assertRateLimitHeaders = (response: globalThis.Response, limit: number): void => {
  assert.equal(response.headers.get("ratelimit-limit"), String(limit));
  assert.match(response.headers.get("ratelimit-remaining") ?? "", /^\d+$/);
  assert.match(response.headers.get("ratelimit-reset") ?? "", /^\d+$/);
};

test("wafHelmet sets security headers on createApp responses", async () => {
  await withLoopbackApp(async (app) => {
    const response = await fetch(`${app.baseUrl}/api/auth/config`, {
      headers: { origin: allowedOrigin },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), allowedOrigin);
    assertHelmetHeaders(response);
    await response.body?.cancel();
  });
});

const stubDbHealthy = async (): Promise<boolean> => true;

test("generalLimiter sets RateLimit headers on /api routes but not on /health", async () => {
  await withLoopbackApp(async (app) => {
    const paths = [
      "/api/auth/config",
      "/api/admin/bootstrap",
      "/api/auth/verify",
      "/api/feed/posts",
    ];
    for (const path of paths) {
      const response = await fetch(`${app.baseUrl}${path}`);
      assert.notEqual(response.status, 429, path);
      assertHelmetHeaders(response);
      assertRateLimitHeaders(response, env.rateLimitMax);
      await response.body?.cancel();
    }

    const health = await fetch(`${app.baseUrl}/health`);
    assert.equal(health.status, 200);
    assertHelmetHeaders(health);
    assert.equal(health.headers.get("ratelimit-limit"), null);
    assert.equal(health.headers.get("ratelimit-remaining"), null);
    assert.equal(health.headers.get("ratelimit-reset"), null);
    await health.body?.cancel();
  }, { checkDbReachable: stubDbHealthy });
});

test("generalLimiter returns a localized 429 without using the shared quota", async () => {
  assert.notEqual(
    tServer("en", "auth.rateLimit.general"),
    tServer("pt-br", "auth.rateLimit.general"),
  );

  const cases: Array<{ locale: EmailLocale; acceptLanguage: string | null }> = [
    { locale: "en", acceptLanguage: null },
    { locale: "pt-br", acceptLanguage: "pt-BR" },
  ];

  for (const current of cases) {
    const headers: Record<string, string> = { origin: allowedOrigin };
    if (current.acceptLanguage) {
      headers["accept-language"] = current.acceptLanguage;
    }

    await withLoopbackApp(async (app) => {
      const allowed = await fetch(`${app.baseUrl}/api/auth/config`, { headers });
      assert.equal(allowed.status, 200);
      assertRateLimitHeaders(allowed, 1);
      await allowed.body?.cancel();

      const limited = await fetch(`${app.baseUrl}/api/auth/config`, { headers });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("access-control-allow-origin"), allowedOrigin);
      assertHelmetHeaders(limited);
      assertRateLimitHeaders(limited, 1);
      assert.equal(await readError(limited), tServer(current.locale, "auth.rateLimit.general"));

      const limitedContent = await fetch(`${app.baseUrl}/api/content/guides`, { headers });
      assert.equal(limitedContent.status, 429);
      assertRateLimitHeaders(limitedContent, 1);
      await limitedContent.body?.cancel();

      const health = await fetch(`${app.baseUrl}/health`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("ratelimit-limit"), null);
      await health.body?.cancel();
    }, { generalLimiter: createGeneralLimiter({ max: 1 }), checkDbReachable: stubDbHealthy });
  }
});

test("CORS preflight stays 204 and is not counted by the general limiter", async () => {
  await withLoopbackApp(async (app) => {
    const preflight = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "OPTIONS",
      headers: {
        origin: allowedOrigin,
        "access-control-request-method": "POST",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal(preflight.headers.get("ratelimit-limit"), null);
    await preflight.body?.cancel();

    const next = await fetch(`${app.baseUrl}/api/auth/config`, {
      headers: { origin: allowedOrigin },
    });
    assert.equal(next.status, 200);
    assert.equal(next.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.equal(next.headers.get("cross-origin-resource-policy"), "cross-origin");
    assertRateLimitHeaders(next, 1);
    await next.body?.cancel();
  }, { generalLimiter: createGeneralLimiter({ max: 1 }) });
});
