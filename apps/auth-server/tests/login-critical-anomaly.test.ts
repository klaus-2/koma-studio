import assert from "node:assert/strict";
import test from "node:test";

import {
  commitSignInHeaders,
  executeSessionRevocationPlan,
  finalizeAuthenticatedEmailLogin,
  planCreatedSessionRevocation,
  resolveSignInSessionToken,
  type AuthenticatedEmailLoginDeps,
  type LoginSuccessBody,
  type SessionRevocationExecutor,
} from "../src/auth/login-completion.ts";
import { resolveSessionId } from "../src/routes/_shared.ts";

const USER_ID = "user-1";
const EMAIL = "reader@example.com";
const IP = "203.0.113.8";
const AGENT = "KomaStudio/1.0";
const SESSION_TOKEN = "raw-session-token";

const signInPayload = {
  redirect: false,
  token: SESSION_TOKEN,
  user: {
    id: USER_ID,
    email: EMAIL,
  },
};

interface LoginSpies {
  calls: string[];
  deps: AuthenticatedEmailLoginDeps;
}

const createSpies = (
  anomaly: { isAnomalous: boolean; severity: "low" | "medium" | "high" | "critical"; retryAfterSeconds?: number },
  success: LoginSuccessBody = { user: null, accessToken: "issued-token" },
): LoginSpies => {
  const calls: string[] = [];
  const deps: AuthenticatedEmailLoginDeps = {
    detectLoginAnomaly: async (userId, ipAddress, userAgent) => {
      calls.push(`detect:${userId}:${ipAddress}:${userAgent}`);
      return anomaly;
    },
    clearFailedLoginAttempts: async (email, ipAddress) => {
      calls.push(`clear-attempts:${email}:${ipAddress}`);
    },
    clearUserLock: async (userId) => {
      calls.push(`clear-lock:${userId}`);
    },
    updateUserLoginMeta: async (userId, ipAddress, successful) => {
      calls.push(`meta:${userId}:${ipAddress}:${successful}`);
    },
    revokeCreatedAuthSession: async (payload, userId) => {
      calls.push(`revoke:${userId}:${resolveSignInSessionToken(payload) ?? ""}`);
    },
    buildSuccessBody: async () => {
      calls.push("build");
      return success;
    },
  };

  return { calls, deps };
};

const loginInput = {
  email: EMAIL,
  ipAddress: IP,
  userAgent: AGENT,
  payload: signInPayload,
  userId: USER_ID,
  suspiciousError: "suspicious",
  suspiciousHint: "hint",
  successMessage: "welcome",
  requestLocale: "en",
};

test("signInEmail payload exposes session.token and not session.id", () => {
  assert.equal(resolveSessionId(signInPayload), null);
  assert.equal(resolveSignInSessionToken(signInPayload), SESSION_TOKEN);
  assert.deepEqual(planCreatedSessionRevocation(signInPayload, USER_ID), {
    kind: "by-token",
    userId: USER_ID,
    sessionToken: SESSION_TOKEN,
  });
  assert.deepEqual(planCreatedSessionRevocation(signInPayload, null), {
    kind: "none",
  });
  assert.deepEqual(planCreatedSessionRevocation(signInPayload, "   "), {
    kind: "none",
  });
});

test("session revocation deletes by token scoped to userId for a signInEmail payload", async () => {
  const deletedTokens: Array<{ userId: string; sessionToken: string }> = [];
  const executor: SessionRevocationExecutor = {
    deleteById: async () => {
      throw new Error("signInEmail session must not be deleted by id");
    },
    deleteByToken: async (userId, sessionToken) => {
      deletedTokens.push({ userId, sessionToken });
    },
    deleteByIdOrToken: async () => {
      throw new Error("signInEmail session must not require both id and token");
    },
    deleteByUserId: async () => {
      throw new Error("signInEmail session must not wipe every user session");
    },
  };

  await executeSessionRevocationPlan(planCreatedSessionRevocation(signInPayload, USER_ID), executor);
  assert.deepEqual(deletedTokens, [{ userId: USER_ID, sessionToken: SESSION_TOKEN }]);
});

test("session revocation scopes by-id, by-id-or-token, and by-user fallback to userId", async () => {
  const calls: string[] = [];
  const executor: SessionRevocationExecutor = {
    deleteById: async (userId, sessionId) => {
      calls.push(`by-id:${userId}:${sessionId}`);
    },
    deleteByToken: async (userId, sessionToken) => {
      calls.push(`by-token:${userId}:${sessionToken}`);
    },
    deleteByIdOrToken: async (userId, sessionId, sessionToken) => {
      calls.push(`by-id-or-token:${userId}:${sessionId}:${sessionToken}`);
    },
    deleteByUserId: async (userId) => {
      calls.push(`by-user:${userId}`);
    },
  };

  await executeSessionRevocationPlan(
    planCreatedSessionRevocation({ session: { id: "sess-1" } }, USER_ID),
    executor,
  );
  await executeSessionRevocationPlan(
    planCreatedSessionRevocation({ token: SESSION_TOKEN, session: { id: "sess-1" } }, USER_ID),
    executor,
  );
  await executeSessionRevocationPlan(
    planCreatedSessionRevocation({ user: { id: USER_ID } }, USER_ID),
    executor,
  );

  assert.deepEqual(calls, [
    `by-id:${USER_ID}:sess-1`,
    `by-id-or-token:${USER_ID}:sess-1:${SESSION_TOKEN}`,
    `by-user:${USER_ID}`,
  ]);
});

test("critical anomaly blocks before lockout cleanup and does not forward Set-Cookie", async () => {
  const spies = createSpies({
    isAnomalous: true,
    severity: "critical",
    retryAfterSeconds: 42,
  });

  const completion = await finalizeAuthenticatedEmailLogin(loginInput, spies.deps);
  assert.equal(completion.status, 403);
  assert.equal(completion.forwardSignInHeaders, false);
  assert.deepEqual(completion.body, {
    error: "suspicious",
    requiresVerification: true,
    retryAfterSeconds: 42,
    verificationHint: "hint",
  });
  assert.deepEqual(spies.calls, [
    `detect:${USER_ID}:${IP}:${AGENT}`,
    `revoke:${USER_ID}:${SESSION_TOKEN}`,
  ]);

  const source = new Headers();
  source.append("set-cookie", "better-auth.session_token=secret; Path=/; HttpOnly");
  const appended: string[] = [];
  commitSignInHeaders(completion.forwardSignInHeaders, source, {
    append: (name, value) => {
      appended.push(`${name}=${value}`);
    },
    setHeader: () => {
      throw new Error("blocked login must not copy sign-in headers");
    },
  });
  assert.deepEqual(appended, []);
});

test("non-critical login clears lockouts, updates meta, and forwards Set-Cookie", async () => {
  const spies = createSpies({ isAnomalous: false, severity: "low" });
  const completion = await finalizeAuthenticatedEmailLogin(loginInput, spies.deps);

  assert.equal(completion.status, 200);
  assert.equal(completion.forwardSignInHeaders, true);
  assert.equal(completion.body.success, true);
  assert.equal(completion.body.accessToken, "issued-token");
  assert.deepEqual(spies.calls, [
    `detect:${USER_ID}:${IP}:${AGENT}`,
    `clear-attempts:${EMAIL}:${IP}`,
    `clear-lock:${USER_ID}`,
    `meta:${USER_ID}:${IP}:true`,
    "build",
  ]);

  const source = new Headers();
  source.append("set-cookie", "better-auth.session_token=secret; Path=/; HttpOnly");
  source.set("x-request-id", "req-1");
  const appended: string[] = [];
  const setHeaders: string[] = [];
  commitSignInHeaders(completion.forwardSignInHeaders, source, {
    append: (name, value) => {
      appended.push(`${name}:${value}`);
    },
    setHeader: (name, value) => {
      setHeaders.push(`${name}:${String(value)}`);
    },
  });
  assert.equal(appended.length, 1);
  assert.match(appended[0] ?? "", /^set-cookie:better-auth\.session_token=/);
  assert.deepEqual(setHeaders, ["x-request-id:req-1"]);
});

test("a non-critical anomaly still completes login", async () => {
  const spies = createSpies({ isAnomalous: true, severity: "medium" });
  const completion = await finalizeAuthenticatedEmailLogin(loginInput, spies.deps);

  assert.equal(completion.status, 200);
  assert.equal(completion.forwardSignInHeaders, true);
  assert.equal(spies.calls.includes(`meta:${USER_ID}:${IP}:true`), true);
  assert.equal(spies.calls.some((call) => call.startsWith("revoke:")), false);
});

test("missing user id does not clear lockouts or forward the new session cookie", async () => {
  const spies = createSpies({ isAnomalous: false, severity: "low" });
  const completion = await finalizeAuthenticatedEmailLogin(
    { ...loginInput, userId: null },
    spies.deps,
  );

  assert.equal(completion.status, 200);
  assert.equal(completion.forwardSignInHeaders, false);
  assert.equal(completion.body.accessToken, null);
  assert.deepEqual(spies.calls, []);
});

test("revocation failure on critical anomaly logs the error and still returns 403 without Set-Cookie", async () => {
  const spies = createSpies({
    isAnomalous: true,
    severity: "critical",
    retryAfterSeconds: 120,
  });
  const loggedErrors: Array<{ message: string; metadata: Record<string, unknown> }> = [];
  const deps: AuthenticatedEmailLoginDeps = {
    ...spies.deps,
    revokeCreatedAuthSession: async () => {
      spies.calls.push("revoke-failed");
      throw new Error("database unavailable");
    },
    logError: (message, metadata) => {
      loggedErrors.push({ message, metadata });
    },
  };

  const completion = await finalizeAuthenticatedEmailLogin(loginInput, deps);
  assert.equal(completion.status, 403);
  assert.equal(completion.forwardSignInHeaders, false);
  assert.deepEqual(completion.body, {
    error: "suspicious",
    requiresVerification: true,
    retryAfterSeconds: 120,
    verificationHint: "hint",
  });
  assert.deepEqual(spies.calls, [
    `detect:${USER_ID}:${IP}:${AGENT}`,
    "revoke-failed",
  ]);
  assert.equal(loggedErrors.length, 1);
  assert.equal(loggedErrors[0]?.message, "failed_to_revoke_session_after_critical_login_anomaly");
  assert.equal(loggedErrors[0]?.metadata.userId, USER_ID);
  assert.equal(loggedErrors[0]?.metadata.ipAddress, IP);

  const source = new Headers();
  source.append("set-cookie", "better-auth.session_token=secret; Path=/; HttpOnly");
  const appended: string[] = [];
  commitSignInHeaders(completion.forwardSignInHeaders, source, {
    append: (name, value) => {
      appended.push(`${name}=${value}`);
    },
    setHeader: () => {
      throw new Error("blocked login must not copy sign-in headers");
    },
  });
  assert.deepEqual(appended, []);
});
