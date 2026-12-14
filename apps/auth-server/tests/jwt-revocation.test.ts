import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, mock, test } from "node:test";
import express, { type Request, type RequestHandler, type Response } from "express";
import jwt from "jsonwebtoken";

import {
  authenticateBearerToken,
  createAuthenticateBearerToken,
  issueAccessToken,
  verifyAccessToken,
} from "../src/auth/middleware.ts";
import { env } from "../src/config/env.ts";
import {
  isAccessTokenIssuedBeforePasswordChange,
  isBindableSessionId,
  LEGACY_COOKIE_SESSION_ID,
  resolveBoundSessionIdWithLookup,
  revokeDeletedAuthSession,
  revokeUserForUpdatedCredentialAccount,
  runBanRevocation,
  runCredentialRevocation,
  type CredentialRevocationDeps,
  type SessionByTokenLookup,
} from "../src/auth/session-binding.ts";
import { redisClient } from "../src/services/redis.ts";
import {
  isTokenRevoked,
  isUserTokenRevoked,
  revokeAllUserTokens,
  revokeToken,
} from "../src/services/token-blocklist.ts";

const USER_ID = "user-1";
const EMAIL = "reader@example.com";
const SESSION_ID = "session-row-1";
const SESSION_TOKEN = "raw-session-token";
const TEST_ONLY_JWT_SECRET = "test-only-jwt-secret-do-not-use-in-prod";

interface SavedJwtEnv {
  jwtAlgorithm: typeof env.jwtAlgorithm;
  jwtSecret: string;
  jwtPreviousSecrets: string[];
}

let savedJwtEnv: SavedJwtEnv | undefined;

before(() => {
  savedJwtEnv = {
    jwtAlgorithm: env.jwtAlgorithm,
    jwtSecret: env.jwtSecret,
    jwtPreviousSecrets: [...env.jwtPreviousSecrets],
  };
  env.jwtAlgorithm = "HS256";
  env.jwtSecret = TEST_ONLY_JWT_SECRET;
  env.jwtPreviousSecrets = [];
});

after(() => {
  if (savedJwtEnv === undefined) {
    return;
  }
  env.jwtAlgorithm = savedJwtEnv.jwtAlgorithm;
  env.jwtSecret = savedJwtEnv.jwtSecret;
  env.jwtPreviousSecrets = savedJwtEnv.jwtPreviousSecrets;
  savedJwtEnv = undefined;
});

interface AuthTestResponse {
  status: number;
  body: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const withBearerMiddleware = async (
  middleware: RequestHandler,
  run: (requestWithToken: (token: string) => Promise<AuthTestResponse>) => Promise<void>,
): Promise<void> => {
  const app = express();
  app.get("/protected", middleware, (req: Request, res: Response) => {
    res.status(200).json({ ok: true, sessionId: req.authUser?.sessionId ?? null });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => resolve());
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Unexpected test server address");
  }
  const info: AddressInfo = address;
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    await run(async (token: string): Promise<AuthTestResponse> => {
      const response = await fetch(`${baseUrl}/protected`, {
        headers: {
          authorization: `Bearer ${token}`,
        },
      });
      const parsed: unknown = await response.json();
      assert.equal(isRecord(parsed), true, "expected JSON object response");
      return {
        status: response.status,
        body: isRecord(parsed) ? parsed : {},
      };
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
      server.closeIdleConnections();
    });
  }
};

interface MockRedisHandle {
  connectCalls: () => number;
  setCalls: () => number;
  restore: () => void;
}

const withMockRedisState = (
  flags: { isReady: boolean; isOpen: boolean },
  store?: Map<string, string>,
): MockRedisHandle => {
  const isReadyDescriptor = Object.getOwnPropertyDescriptor(redisClient, "isReady");
  const isOpenDescriptor = Object.getOwnPropertyDescriptor(redisClient, "isOpen");
  Object.defineProperty(redisClient, "isReady", { configurable: true, get: () => flags.isReady });
  Object.defineProperty(redisClient, "isOpen", { configurable: true, get: () => flags.isOpen });

  const get = mock.method(redisClient, "get", async (key: string): Promise<string | null> => {
    return store?.get(key) ?? null;
  });
  const set = mock.method(
    redisClient,
    "set",
    async (key: string, value: string): Promise<string> => {
      store?.set(key, value);
      return "OK";
    },
  );
  const connect = mock.method(redisClient, "connect", async (): Promise<never> => {
    throw new Error("unit tests must not open a Redis connection");
  });

  return {
    connectCalls: () => connect.mock.callCount(),
    setCalls: () => set.mock.callCount(),
    restore: () => {
      get.mock.restore();
      set.mock.restore();
      connect.mock.restore();
      if (isReadyDescriptor) {
        Object.defineProperty(redisClient, "isReady", isReadyDescriptor);
      } else {
        Reflect.deleteProperty(redisClient, "isReady");
      }
      if (isOpenDescriptor) {
        Object.defineProperty(redisClient, "isOpen", isOpenDescriptor);
      } else {
        Reflect.deleteProperty(redisClient, "isOpen");
      }
    },
  };
};

const signLegacyAccessToken = (sessionId: string, iatSeconds?: number): string =>
  jwt.sign(
    {
      sub: USER_ID,
      email: EMAIL,
      emailVerified: true,
      sessionId,
      ...(iatSeconds !== undefined ? { iat: iatSeconds } : {}),
    },
    env.jwtSecret,
    {
      algorithm: "HS256",
      expiresIn: 600,
      issuer: "koma-studio-auth-server",
      audience: "koma-studio-backend",
    },
  );

test("cookie-session and blank session ids are not bindable and cannot be minted", () => {
  assert.equal(isBindableSessionId(LEGACY_COOKIE_SESSION_ID), false);
  assert.equal(isBindableSessionId(""), false);
  assert.equal(isBindableSessionId("   "), false);
  assert.equal(isBindableSessionId(null), false);
  assert.equal(isBindableSessionId(SESSION_ID), true);

  assert.throws(() =>
    issueAccessToken({
      sub: USER_ID,
      email: EMAIL,
      emailVerified: true,
      sessionId: LEGACY_COOKIE_SESSION_ID,
    }),
  );
  assert.throws(() =>
    issueAccessToken({
      sub: USER_ID,
      email: EMAIL,
      emailVerified: true,
      sessionId: "",
    }),
  );
});

test("a previously issued cookie-session or blank sessionId JWT is rejected with 401 AUTH_SESSION_REVOKED", async () => {
  await withBearerMiddleware(authenticateBearerToken, async (requestWithToken) => {
    for (const sessionId of [LEGACY_COOKIE_SESSION_ID, "   "]) {
      const token = signLegacyAccessToken(sessionId);
      const response = await requestWithToken(token);
      assert.equal(response.status, 401);
      assert.equal(response.body.code, "AUTH_SESSION_REVOKED");
    }
  });
});

test("session-level revocation and deleted-session hook reject bearer tokens with 401 AUTH_SESSION_REVOKED", async () => {
  const store = new Map<string, string>();
  const redis = withMockRedisState({ isReady: true, isOpen: true }, store);
  try {
    const token = issueAccessToken({
      sub: USER_ID,
      email: EMAIL,
      emailVerified: true,
      sessionId: SESSION_ID,
    });

    await revokeDeletedAuthSession({ id: SESSION_ID });
    assert.equal(await isTokenRevoked(SESSION_ID), true);

    await withBearerMiddleware(authenticateBearerToken, async (requestWithToken) => {
      const response = await requestWithToken(token);
      assert.equal(response.status, 401);
      assert.equal(response.body.code, "AUTH_SESSION_REVOKED");
    });

    await revokeDeletedAuthSession({ id: LEGACY_COOKIE_SESSION_ID });
    assert.equal(store.has(`bl:token:${LEGACY_COOKIE_SESSION_ID}`), false);
  } finally {
    redis.restore();
  }
});

test("user-level cutoff revocation rejects pre-revocation tokens and allows newly issued same-second post-reset logins", async () => {
  const store = new Map<string, string>();
  const redis = withMockRedisState({ isReady: true, isOpen: true }, store);
  const userId = "user-post-reset";
  const baseSec = Math.floor(Date.now() / 1000);
  const oldIssuedAtMs = baseSec * 1000 + 100;
  const passwordChangedMs = baseSec * 1000 + 400;
  const newIssuedAtMs = baseSec * 1000 + 600;
  const passwordChangedAt = new Date(passwordChangedMs);

  try {
    const oldToken = issueAccessToken(
      {
        sub: userId,
        email: EMAIL,
        emailVerified: true,
        sessionId: "session-before-reset",
      },
      oldIssuedAtMs,
    );
    const newToken = issueAccessToken(
      {
        sub: userId,
        email: EMAIL,
        emailVerified: true,
        sessionId: "session-after-reset",
      },
      newIssuedAtMs,
    );

    const verifiedOld = verifyAccessToken(oldToken);
    const verifiedNew = verifyAccessToken(newToken);
    assert.equal(verifiedOld.iat, baseSec);
    assert.equal(verifiedNew.iat, baseSec);
    assert.equal(verifiedOld.iatMs, oldIssuedAtMs);
    assert.equal(verifiedNew.iatMs, newIssuedAtMs);

    await revokeAllUserTokens(userId, 600, passwordChangedMs);
    assert.equal(await isUserTokenRevoked(userId), true);
    assert.equal(await isUserTokenRevoked(userId, oldIssuedAtMs), true);
    assert.equal(await isUserTokenRevoked(userId, newIssuedAtMs), false);

    const middleware = createAuthenticateBearerToken({
      isSessionRevoked: isTokenRevoked,
      isUserRevoked: isUserTokenRevoked,
      findPasswordChangedAt: async () => passwordChangedAt,
    });

    await withBearerMiddleware(middleware, async (requestWithToken) => {
      const oldResponse = await requestWithToken(oldToken);
      assert.equal(oldResponse.status, 401);
      assert.equal(oldResponse.body.code, "AUTH_SESSION_REVOKED");

      const newResponse = await requestWithToken(newToken);
      assert.equal(newResponse.status, 200);
      assert.equal(newResponse.body.ok, true);
      assert.equal(newResponse.body.sessionId, "session-after-reset");
    });

    // Legacy boolean `"1"` marker in Redis still revokes all tokens unconditionally.
    const legacyUserId = "user-legacy-marker";
    store.set(`bl:token:user:${legacyUserId}`, "1");
    assert.equal(await isUserTokenRevoked(legacyUserId, newIssuedAtMs), true);
  } finally {
    redis.restore();
  }
});

test("passwordChangedAt checks millisecond iatMs when present and whole-second iat for legacy tokens", () => {
  const changedAt = new Date("2026-08-14T12:00:00.400Z");
  const changeSecond = Math.floor(changedAt.getTime() / 1000);

  // Tokens minted with iatMs: exact same-second separation.
  assert.equal(
    isAccessTokenIssuedBeforePasswordChange(
      { iat: changeSecond, iatMs: changeSecond * 1000 + 100 },
      changedAt,
    ),
    true,
  );
  assert.equal(
    isAccessTokenIssuedBeforePasswordChange(
      { iat: changeSecond, iatMs: changeSecond * 1000 + 400 },
      changedAt,
    ),
    true,
  );
  assert.equal(
    isAccessTokenIssuedBeforePasswordChange(
      { iat: changeSecond, iatMs: changeSecond * 1000 + 600 },
      changedAt,
    ),
    false,
  );

  // Legacy tokens without iatMs: conservative strict fallback.
  assert.equal(isAccessTokenIssuedBeforePasswordChange({ iat: changeSecond - 1 }, changedAt), true);
  assert.equal(isAccessTokenIssuedBeforePasswordChange({ iat: changeSecond }, changedAt), true);
  assert.equal(isAccessTokenIssuedBeforePasswordChange({ iat: changeSecond + 1 }, changedAt), false);
});

test("sign-in payload resolves the real session id from the DB and never falls back to cookie-session", async () => {
  const signInPayload = {
    token: SESSION_TOKEN,
    user: { id: USER_ID, email: EMAIL },
  };
  const lookedUp: Array<{ sessionToken: string; userId: string }> = [];
  const lookup: SessionByTokenLookup = {
    findActiveSessionIdByToken: async (sessionToken, userId) => {
      lookedUp.push({ sessionToken, userId });
      return sessionToken === SESSION_TOKEN ? SESSION_ID : null;
    },
  };

  assert.equal(await resolveBoundSessionIdWithLookup(signInPayload, USER_ID, lookup), SESSION_ID);
  assert.deepEqual(lookedUp, [{ sessionToken: SESSION_TOKEN, userId: USER_ID }]);
  assert.equal(
    await resolveBoundSessionIdWithLookup({ token: "missing-token", user: { id: USER_ID } }, USER_ID, lookup),
    null,
  );
  assert.equal(
    await resolveBoundSessionIdWithLookup(
      { session: { id: LEGACY_COOKIE_SESSION_ID }, token: "missing-token" },
      USER_ID,
      lookup,
    ),
    null,
  );
  assert.equal(
    await resolveBoundSessionIdWithLookup({ session: { id: "session-from-get-session" } }, USER_ID, lookup),
    "session-from-get-session",
  );
  assert.equal(lookedUp.some((entry) => entry.sessionToken === LEGACY_COOKIE_SESSION_ID), false);
});

const recordingRevocationDeps = (
  calls: string[],
  sessionIds: readonly string[],
): CredentialRevocationDeps => ({
  stampPasswordChangedAt: async (userId, changedAt) => {
    calls.push(`password-changed:${userId}:${changedAt.getTime()}`);
  },
  listSessionIds: async (userId) => {
    calls.push(`list-sessions:${userId}`);
    return sessionIds;
  },
  revokeSession: async (sessionId, ttlSeconds) => {
    calls.push(`revoke-session:${sessionId}:${ttlSeconds}`);
  },
  revokeUser: async (userId, ttlSeconds, revokedAtMs) => {
    calls.push(`revoke-user:${userId}:${ttlSeconds}:${revokedAtMs}`);
  },
  deleteSessions: async (userId) => {
    calls.push(`delete-sessions:${userId}`);
  },
  purgeDesktopSessions: (userId) => {
    calls.push(`purge-desktop:${userId}`);
  },
});

test("credential revocation stamps passwordChangedAt, blocklists sessions and user cutoff, deletes sessions, and purges desktop sessions", async () => {
  const calls: string[] = [];
  const changedAt = new Date("2026-08-14T12:00:01.000Z");
  const changedAtMs = changedAt.getTime();
  const revoked = await runCredentialRevocation(
    `  ${USER_ID}  `,
    recordingRevocationDeps(calls, [SESSION_ID, "session-row-2"]),
    changedAt,
  );

  assert.equal(revoked, true);
  assert.deepEqual(calls, [
    `list-sessions:${USER_ID}`,
    `password-changed:${USER_ID}:${changedAtMs}`,
    `revoke-session:${SESSION_ID}:600`,
    "revoke-session:session-row-2:600",
    `revoke-user:${USER_ID}:600:${changedAtMs}`,
    `delete-sessions:${USER_ID}`,
    `purge-desktop:${USER_ID}`,
  ]);
});

test("credential revocation still stamps passwordChangedAt and purges desktop sessions when Better Auth already deleted DB sessions", async () => {
  const calls: string[] = [];
  const changedAt = new Date("2026-08-14T12:00:02.500Z");
  const changedAtMs = changedAt.getTime();
  const revoked = await runCredentialRevocation(
    USER_ID,
    recordingRevocationDeps(calls, []),
    changedAt,
  );

  assert.equal(revoked, true);
  assert.deepEqual(calls, [
    `list-sessions:${USER_ID}`,
    `password-changed:${USER_ID}:${changedAtMs}`,
    `revoke-user:${USER_ID}:600:${changedAtMs}`,
    `delete-sessions:${USER_ID}`,
    `purge-desktop:${USER_ID}`,
  ]);
});

test("ban revocation blocklists live sessions and the user cutoff before deleting sessions and purging desktop sessions", async () => {
  const calls: string[] = [];
  const revokedAt = new Date("2026-08-14T12:05:00.000Z");
  await runBanRevocation(`  ${USER_ID}  `, recordingRevocationDeps(calls, [SESSION_ID]), revokedAt);

  assert.deepEqual(calls, [
    `list-sessions:${USER_ID}`,
    `revoke-session:${SESSION_ID}:600`,
    `revoke-user:${USER_ID}:600:${revokedAt.getTime()}`,
    `delete-sessions:${USER_ID}`,
    `purge-desktop:${USER_ID}`,
  ]);
  assert.equal(calls.some((call) => call.startsWith("password-changed:")), false);
});

test("account.update.after helper safely ignores row counts, nulls, and non-credential accounts", async () => {
  await assert.doesNotReject(() => revokeUserForUpdatedCredentialAccount(1));
  await assert.doesNotReject(() => revokeUserForUpdatedCredentialAccount(null));
  await assert.doesNotReject(() => revokeUserForUpdatedCredentialAccount(undefined));
  await assert.doesNotReject(() =>
    revokeUserForUpdatedCredentialAccount({
      providerId: "google",
      userId: USER_ID,
      password: "ignored",
    }),
  );
  await assert.doesNotReject(() =>
    revokeUserForUpdatedCredentialAccount({
      providerId: "credential",
      userId: USER_ID,
      password: null,
    }),
  );
});

test("revocation writes no-op while Redis is not open and never connect", async () => {
  const store = new Map<string, string>();
  const redis = withMockRedisState({ isReady: false, isOpen: false }, store);

  try {
    await revokeToken(SESSION_ID, 600);
    await revokeAllUserTokens(USER_ID, 600);
    assert.equal(redis.connectCalls(), 0);
    assert.equal(redis.setCalls(), 0);
    assert.equal(store.size, 0);
  } finally {
    redis.restore();
  }
});
