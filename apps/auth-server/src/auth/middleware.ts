import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { Algorithm, Secret } from "jsonwebtoken";

import { asyncHandler, type ExpressAsyncMiddleware } from "../http/async-handler.js";

import { env } from "../config/env.js";
import { db } from "../db/client.js";
import { user } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { resolveLocaleFromHeaders, tServer } from "../services/server-i18n.js";
import { isTokenRevoked, isUserTokenRevoked } from "../services/token-blocklist.js";
import {
  isAccessTokenIssuedBeforePasswordChange,
  isBindableSessionId,
  resolveAccessTokenIssuedAtMs,
} from "./session-binding.js";
import type {
  AuthServerErrorCode,
  AuthServerErrorPayload,
} from "@koma/types/desktopSession";

export interface AuthTokenPayload {
  sub: string;
  email: string;
  emailVerified: boolean;
  sessionId: string;
}

const TOKEN_TTL_SECONDS = 60 * 10;
const TOKEN_ISSUER = "koma-studio-auth-server";
const TOKEN_AUDIENCE = "koma-studio-backend";

export interface VerifiedAccessToken extends AuthTokenPayload {
  iat: number;
  iatMs?: number;
}

const isVerifiedAccessToken = (value: unknown): value is VerifiedAccessToken => {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const sub: unknown = Reflect.get(value, "sub");
  const email: unknown = Reflect.get(value, "email");
  const emailVerified: unknown = Reflect.get(value, "emailVerified");
  const sessionId: unknown = Reflect.get(value, "sessionId");
  const iat: unknown = Reflect.get(value, "iat");
  const iatMs: unknown = Reflect.get(value, "iatMs");

  return (
    typeof sub === "string" &&
    sub.length > 0 &&
    typeof email === "string" &&
    typeof emailVerified === "boolean" &&
    typeof sessionId === "string" &&
    typeof iat === "number" &&
    Number.isFinite(iat) &&
    (iatMs === undefined || (typeof iatMs === "number" && Number.isFinite(iatMs)))
  );
};

const resolveJwtSigningKey = (): Secret => {
  if (env.jwtAlgorithm === "RS256") {
    if (!env.jwtPrivateKey) {
      throw new Error(tServer("en", "auth.config.jwtPrivateKeyMissing"));
    }
    return env.jwtPrivateKey;
  }

  return env.jwtSecret;
};

const resolveJwtVerificationKeys = (): Secret[] => {
  if (env.jwtAlgorithm === "RS256") {
    if (!env.jwtPublicKey) {
      throw new Error(tServer("en", "auth.config.jwtPublicKeyMissing"));
    }

    return [env.jwtPublicKey, ...env.jwtPreviousPublicKeys];
  }

  return [env.jwtSecret, ...env.jwtPreviousSecrets];
};

const sendAuthError = (
  res: Response,
  status: number,
  error: string,
  code: AuthServerErrorCode,
): Response =>
  res.status(status).json({ error, code } satisfies AuthServerErrorPayload);

export const issueAccessToken = (
  payload: AuthTokenPayload,
  issuedAtMs: number = Date.now(),
): string => {
  if (!isBindableSessionId(payload.sessionId)) {
    throw new Error(tServer("en", "auth.error.sessionRequired"));
  }

  const normalizedIssuedAtMs = Number.isFinite(issuedAtMs) ? Math.trunc(issuedAtMs) : Date.now();
  return jwt.sign(
    {
      ...payload,
      iat: Math.floor(normalizedIssuedAtMs / 1000),
      iatMs: normalizedIssuedAtMs,
    },
    resolveJwtSigningKey(),
    {
      algorithm: env.jwtAlgorithm as Algorithm,
      expiresIn: TOKEN_TTL_SECONDS,
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
      keyid: env.jwtKeyId,
    },
  );
};

export const verifyAccessToken = (token: string): VerifiedAccessToken => {
  const verificationKeys = resolveJwtVerificationKeys();
  let lastError: unknown = null;

  for (const key of verificationKeys) {
    try {
      const verified: unknown = jwt.verify(token, key, {
        algorithms: [env.jwtAlgorithm as Algorithm],
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
      });
      if (!isVerifiedAccessToken(verified)) {
        throw new Error(tServer("en", "auth.error.invalidToken"));
      }
      return verified;
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError instanceof Error) {
    throw lastError;
  }

  throw new Error(tServer("en", "auth.error.invalidToken"));
};

export interface BearerAuthMiddlewareDeps {
  isSessionRevoked: (sessionId: string) => Promise<boolean>;
  isUserRevoked: (userId: string, tokenIssuedAtMs: number) => Promise<boolean>;
  findPasswordChangedAt: (userId: string) => Promise<Date | null>;
}

const findPasswordChangedAtFromDb = async (userId: string): Promise<Date | null> => {
  const [row] = await db
    .select({ passwordChangedAt: user.passwordChangedAt })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.passwordChangedAt ?? null;
};

export const createAuthenticateBearerToken =
  (deps: BearerAuthMiddlewareDeps): ExpressAsyncMiddleware =>
  asyncHandler(async (req: Request, res: Response, next: NextFunction): Promise<void | Response> => {
    const locale = resolveLocaleFromHeaders(req.headers);
    const raw = req.headers.authorization;
    if (!raw?.startsWith("Bearer ")) {
      return sendAuthError(res, 401, tServer(locale, "auth.error.tokenMissing"), "AUTH_SESSION_REQUIRED");
    }

    const token = raw.replace("Bearer ", "").trim();
    if (!token) {
      return sendAuthError(res, 401, tServer(locale, "auth.error.tokenMissing"), "AUTH_SESSION_REQUIRED");
    }

    let verified: VerifiedAccessToken;
    try {
      verified = verifyAccessToken(token);
    } catch {
      return sendAuthError(res, 401, tServer(locale, "auth.error.invalidToken"), "AUTH_INVALID_TOKEN");
    }

    if (!isBindableSessionId(verified.sessionId)) {
      return sendAuthError(res, 401, tServer(locale, "auth.error.sessionRevoked"), "AUTH_SESSION_REVOKED");
    }

    req.authUser = {
      sub: verified.sub,
      email: verified.email,
      emailVerified: verified.emailVerified,
      sessionId: verified.sessionId,
    };

    const sessionRevoked = await deps.isSessionRevoked(req.authUser.sessionId);
    if (sessionRevoked) {
      return sendAuthError(res, 401, tServer(locale, "auth.error.sessionRevoked"), "AUTH_SESSION_REVOKED");
    }

    const tokenIssuedAtMs = resolveAccessTokenIssuedAtMs(verified);
    const userRevoked = await deps.isUserRevoked(req.authUser.sub, tokenIssuedAtMs);
    if (userRevoked) {
      return sendAuthError(res, 401, tServer(locale, "auth.error.sessionRevoked"), "AUTH_SESSION_REVOKED");
    }

    try {
      const passwordChangedAt = await deps.findPasswordChangedAt(req.authUser.sub);
      if (passwordChangedAt && isAccessTokenIssuedBeforePasswordChange(verified, passwordChangedAt)) {
        return sendAuthError(
          res,
          401,
          tServer(locale, "auth.error.sessionRevoked"),
          "AUTH_SESSION_REVOKED",
        );
      }
    } catch {
      // DB unavailable — allow token through (password change is rare;
      // fail-open is acceptable here since JWT TTL is only 10 minutes)
    }

    next();
  });

export const authenticateBearerToken = createAuthenticateBearerToken({
  isSessionRevoked: isTokenRevoked,
  isUserRevoked: isUserTokenRevoked,
  findPasswordChangedAt: findPasswordChangedAtFromDb,
});
