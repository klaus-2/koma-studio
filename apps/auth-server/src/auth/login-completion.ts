import { and, eq, or } from "drizzle-orm";

import type { AuthUserResponsePayload } from "../routes/_shared.js";
import { appendHeaders, asObject, resolveSessionId, type ResponseHeaderWriter } from "../routes/_shared.js";
import { db } from "../db/client.js";
import { session } from "../db/schema.js";
import type { AnomalyCheck } from "../security/anomaly.js";
import { logger } from "../utils/logger.js";

export interface CriticalLoginBlockBody {
  error: string;
  requiresVerification: true;
  retryAfterSeconds: number;
  verificationHint: string;
}

export interface SuccessfulLoginBody {
  success: true;
  message: string;
  user: AuthUserResponsePayload | null;
  accessToken: string | null;
}

export type EmailLoginCompletion =
  | {
      status: 403;
      forwardSignInHeaders: false;
      body: CriticalLoginBlockBody;
    }
  | {
      status: 200;
      forwardSignInHeaders: boolean;
      body: SuccessfulLoginBody;
    };

export interface AuthenticatedEmailLoginInput {
  email: string;
  ipAddress: string;
  userAgent: string;
  payload: unknown;
  userId: string | null;
  suspiciousError: string;
  suspiciousHint: string;
  successMessage: string;
  requestLocale: string | null;
}

export interface LoginSuccessBody {
  user: AuthUserResponsePayload | null;
  accessToken: string | null;
}

export interface AuthenticatedEmailLoginDeps {
  detectLoginAnomaly: (
    userId: string,
    ipAddress: string,
    userAgent: string,
  ) => Promise<AnomalyCheck>;
  clearFailedLoginAttempts: (email: string, ipAddress: string) => Promise<void>;
  clearUserLock: (userId: string) => Promise<void>;
  updateUserLoginMeta: (userId: string, ipAddress: string, successful: boolean) => Promise<void>;
  revokeCreatedAuthSession: (sessionPayload: unknown, userId: string) => Promise<void>;
  logError?: (message: string, metadata: Record<string, unknown>) => void;
  buildSuccessBody: (input: {
    userId: string;
    payload: unknown;
    requestLocale: string | null;
  }) => Promise<LoginSuccessBody>;
}

const CRITICAL_ANOMALY_FALLBACK_RETRY_SECONDS = 600;

/**
 * Better Auth `signInEmail` returns `{ token, user }` where `token` is
 * `session.token`, not `session.id`. `resolveSessionId` only reads
 * `session.id`, so revocation must also match the token column.
 */
export const resolveSignInSessionToken = (sessionPayload: unknown): string | null => {
  const root = asObject(sessionPayload);
  const data = asObject(root?.data) ?? root;
  const directToken = typeof data?.token === "string" ? data.token.trim() : "";
  if (directToken.length > 0) {
    return directToken;
  }

  const sessionData = asObject(data?.session);
  const nestedToken = typeof sessionData?.token === "string" ? sessionData.token.trim() : "";
  return nestedToken.length > 0 ? nestedToken : null;
};

export type SessionRevocationPlan =
  | { kind: "none" }
  | { kind: "by-id"; userId: string; sessionId: string }
  | { kind: "by-token"; userId: string; sessionToken: string }
  | { kind: "by-id-or-token"; userId: string; sessionId: string; sessionToken: string }
  | { kind: "by-user"; userId: string };

export const planCreatedSessionRevocation = (
  sessionPayload: unknown,
  userId: string | null,
): SessionRevocationPlan => {
  const normalizedUserId = typeof userId === "string" ? userId.trim() : "";
  if (!normalizedUserId) {
    return { kind: "none" };
  }

  const sessionId = resolveSessionId(sessionPayload);
  const sessionToken = resolveSignInSessionToken(sessionPayload);

  if (sessionId && sessionToken) {
    return { kind: "by-id-or-token", userId: normalizedUserId, sessionId, sessionToken };
  }
  if (sessionId) {
    return { kind: "by-id", userId: normalizedUserId, sessionId };
  }
  if (sessionToken) {
    return { kind: "by-token", userId: normalizedUserId, sessionToken };
  }
  return { kind: "by-user", userId: normalizedUserId };
};

export interface SessionRevocationExecutor {
  deleteById: (userId: string, sessionId: string) => Promise<void>;
  deleteByToken: (userId: string, sessionToken: string) => Promise<void>;
  deleteByIdOrToken: (userId: string, sessionId: string, sessionToken: string) => Promise<void>;
  deleteByUserId: (userId: string) => Promise<void>;
}

export const executeSessionRevocationPlan = async (
  plan: SessionRevocationPlan,
  executor: SessionRevocationExecutor,
): Promise<void> => {
  switch (plan.kind) {
    case "none":
      return;
    case "by-id":
      await executor.deleteById(plan.userId, plan.sessionId);
      return;
    case "by-token":
      await executor.deleteByToken(plan.userId, plan.sessionToken);
      return;
    case "by-id-or-token":
      await executor.deleteByIdOrToken(plan.userId, plan.sessionId, plan.sessionToken);
      return;
    case "by-user":
      await executor.deleteByUserId(plan.userId);
      return;
    default: {
      const unreachable: never = plan;
      return unreachable;
    }
  }
};

const dbSessionRevocation: SessionRevocationExecutor = {
  deleteById: async (userId, sessionId) => {
    await db.delete(session).where(and(eq(session.userId, userId), eq(session.id, sessionId)));
  },
  deleteByToken: async (userId, sessionToken) => {
    await db.delete(session).where(and(eq(session.userId, userId), eq(session.token, sessionToken)));
  },
  deleteByIdOrToken: async (userId, sessionId, sessionToken) => {
    await db.delete(session).where(
      and(
        eq(session.userId, userId),
        or(eq(session.id, sessionId), eq(session.token, sessionToken)),
      ),
    );
  },
  deleteByUserId: async (userId) => {
    await db.delete(session).where(eq(session.userId, userId));
  },
};

export const revokeCreatedAuthSession = async (
  sessionPayload: unknown,
  userId: string | null,
): Promise<void> => {
  await executeSessionRevocationPlan(
    planCreatedSessionRevocation(sessionPayload, userId),
    dbSessionRevocation,
  );
};

export const commitSignInHeaders = (
  forwardSignInHeaders: boolean,
  source: Headers,
  target: ResponseHeaderWriter,
): void => {
  if (!forwardSignInHeaders) {
    return;
  }

  appendHeaders(source, target);
};

const successCompletion = (
  forwardSignInHeaders: boolean,
  successMessage: string,
  login: LoginSuccessBody,
): EmailLoginCompletion => ({
  status: 200,
  forwardSignInHeaders,
  body: {
    success: true,
    message: successMessage,
    user: login.user,
    accessToken: login.accessToken,
  },
});

export const finalizeAuthenticatedEmailLogin = async (
  input: AuthenticatedEmailLoginInput,
  deps: AuthenticatedEmailLoginDeps,
): Promise<EmailLoginCompletion> => {
  const normalizedUserId = typeof input.userId === "string" ? input.userId.trim() : "";
  if (!normalizedUserId) {
    return successCompletion(false, input.successMessage, {
      user: null,
      accessToken: null,
    });
  }

  const anomaly = await deps.detectLoginAnomaly(normalizedUserId, input.ipAddress, input.userAgent);
  if (anomaly.isAnomalous && anomaly.severity === "critical") {
    try {
      await deps.revokeCreatedAuthSession(input.payload, normalizedUserId);
    } catch (error) {
      const logError = deps.logError ?? ((message, metadata) => logger.error(message, metadata));
      logError("failed_to_revoke_session_after_critical_login_anomaly", {
        userId: normalizedUserId,
        ipAddress: input.ipAddress,
        error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
      });
    }

    return {
      status: 403,
      forwardSignInHeaders: false,
      body: {
        error: input.suspiciousError,
        requiresVerification: true,
        retryAfterSeconds: anomaly.retryAfterSeconds ?? CRITICAL_ANOMALY_FALLBACK_RETRY_SECONDS,
        verificationHint: input.suspiciousHint,
      },
    };
  }

  await deps.clearFailedLoginAttempts(input.email, input.ipAddress);
  await deps.clearUserLock(normalizedUserId);
  await deps.updateUserLoginMeta(normalizedUserId, input.ipAddress, true);
  const login = await deps.buildSuccessBody({
    userId: normalizedUserId,
    payload: input.payload,
    requestLocale: input.requestLocale,
  });

  return successCompletion(true, input.successMessage, login);
};
