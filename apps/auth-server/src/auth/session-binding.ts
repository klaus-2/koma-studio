import { and, eq, gt } from "drizzle-orm";

import { db } from "../db/client.js";
import { session, user } from "../db/schema.js";
import { purgeDesktopClientSessionsForUser } from "../services/desktop-session.js";
import { revokeAllUserTokens, revokeToken } from "../services/token-blocklist.js";
import { logger } from "../utils/logger.js";

export interface CredentialRevocationDeps {
  stampPasswordChangedAt: (userId: string, changedAt: Date) => Promise<void>;
  listSessionIds: (userId: string) => Promise<readonly string[]>;
  revokeSession: (sessionId: string, ttlSeconds: number) => Promise<void>;
  revokeUser: (userId: string, ttlSeconds: number, revokedAtMs: number) => Promise<void>;
  deleteSessions: (userId: string) => Promise<void>;
  purgeDesktopSessions: (userId: string) => void;
}

const stampPasswordChangedAt = async (userId: string, changedAt: Date): Promise<void> => {
  await db
    .update(user)
    .set({
      passwordChangedAt: changedAt,
      updatedAt: changedAt,
    })
    .where(eq(user.id, userId));
};

const deleteSessionsForUser = async (userId: string): Promise<void> => {
  await db.delete(session).where(eq(session.userId, userId));
};

/**
 * Access tokens are signed for 10 minutes (`issueAccessToken`). Blocklist keys
 * must cover at least that window, so a stolen JWT dies even if the DB session
 * row is already gone.
 */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 10;

export const LEGACY_COOKIE_SESSION_ID = "cookie-session";

export const isBindableSessionId = (sessionId: string | null | undefined): sessionId is string => {
  if (typeof sessionId !== "string") {
    return false;
  }
  const trimmed = sessionId.trim();
  return trimmed.length > 0 && trimmed !== LEGACY_COOKIE_SESSION_ID;
};

const asObjectRecord = (value: unknown): object | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;

const readStringProperty = (obj: object | null, key: string): string => {
  if (!obj) {
    return "";
  }
  const value: unknown = Reflect.get(obj, key);
  return typeof value === "string" ? value.trim() : "";
};

const readObjectProperty = (obj: object | null, key: string): object | null => {
  if (!obj) {
    return null;
  }
  return asObjectRecord(Reflect.get(obj, key));
};

const readSessionId = (sessionPayload: unknown): string | null => {
  const root = asObjectRecord(sessionPayload);
  const data = readObjectProperty(root, "data") ?? root;
  const sessionData = readObjectProperty(data, "session");
  const sessionId = readStringProperty(sessionData, "id");
  return sessionId || null;
};

const readSessionToken = (sessionPayload: unknown): string | null => {
  const root = asObjectRecord(sessionPayload);
  const data = readObjectProperty(root, "data") ?? root;
  const directToken = readStringProperty(data, "token");
  if (directToken.length > 0) {
    return directToken;
  }

  const sessionData = readObjectProperty(data, "session");
  const nestedToken = readStringProperty(sessionData, "token");
  return nestedToken.length > 0 ? nestedToken : null;
};

/**
 * Better Auth `signInEmail` / `signUpEmail` return `{ token, user }` where
 * `token` is `session.token`, not `session.id`. `getSession` returns the real
 * id. Never invent a sentinel when neither is present.
 */
export const resolveBoundSessionId = async (
  sessionPayload: unknown,
  userId: string,
): Promise<string | null> => resolveBoundSessionIdWithLookup(sessionPayload, userId, sessionByTokenLookup);

export interface SessionByTokenLookup {
  findActiveSessionIdByToken: (sessionToken: string, userId: string) => Promise<string | null>;
}

const findActiveSessionIdByToken = async (
  sessionToken: string,
  userId: string,
): Promise<string | null> => {
  const now = new Date();
  const [row] = await db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.token, sessionToken),
        eq(session.userId, userId),
        gt(session.expiresAt, now),
      ),
    )
    .limit(1);

  return row && isBindableSessionId(row.id) ? row.id : null;
};

const sessionByTokenLookup: SessionByTokenLookup = {
  findActiveSessionIdByToken,
};

export const resolveBoundSessionIdWithLookup = async (
  sessionPayload: unknown,
  userId: string,
  lookup: SessionByTokenLookup,
): Promise<string | null> => {
  const directSessionId = readSessionId(sessionPayload);
  if (isBindableSessionId(directSessionId)) {
    return directSessionId;
  }

  const sessionToken = readSessionToken(sessionPayload);
  if (!sessionToken) {
    return null;
  }

  const resolved = await lookup.findActiveSessionIdByToken(sessionToken, userId);
  return isBindableSessionId(resolved) ? resolved : null;
};

export interface DeletedAuthSession {
  id: string;
}

const isDeletedAuthSession = (value: unknown): value is DeletedAuthSession => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return typeof Reflect.get(value, "id") === "string";
};

/**
 * Better Auth `databaseHooks.session.delete.after` receives the row that was
 * just removed. Blocklist that id for the remaining access-token lifetime.
 */
export const revokeDeletedAuthSession = async (deletedSession: unknown): Promise<void> => {
  if (!isDeletedAuthSession(deletedSession) || !isBindableSessionId(deletedSession.id)) {
    return;
  }

  try {
    await revokeToken(deletedSession.id, ACCESS_TOKEN_TTL_SECONDS);
  } catch (error) {
    logger.warn("failed_to_blocklist_deleted_auth_session", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const listSessionIdsForUser = async (userId: string): Promise<string[]> => {
  const rows = await db
    .select({ id: session.id })
    .from(session)
    .where(eq(session.userId, userId));
  return rows.map((row) => row.id).filter((id) => isBindableSessionId(id));
};

const credentialRevocationDeps: CredentialRevocationDeps = {
  stampPasswordChangedAt,
  listSessionIds: listSessionIdsForUser,
  revokeSession: revokeToken,
  revokeUser: revokeAllUserTokens,
  deleteSessions: deleteSessionsForUser,
  purgeDesktopSessions: purgeDesktopClientSessionsForUser,
};

/**
 * Blocklist live session ids and set a user-level revocation cutoff BEFORE
 * deleting DB session rows, so in-flight JWTs die immediately while newly
 * minted post-reset logins remain valid.
 */
const blocklistLiveSessions = async (
  userId: string,
  deps: CredentialRevocationDeps,
  revokedAtMs: number,
): Promise<readonly string[]> => {
  const sessionIds = await deps.listSessionIds(userId);
  await Promise.all(
    sessionIds.map((sessionId) => deps.revokeSession(sessionId, ACCESS_TOKEN_TTL_SECONDS)),
  );
  await deps.revokeUser(userId, ACCESS_TOKEN_TTL_SECONDS, revokedAtMs);
  await deps.deleteSessions(userId);
  deps.purgeDesktopSessions(userId);
  return sessionIds;
};

/**
 * Password reset / password change revocation.
 *
 * Better Auth's `resetPassword` with `revokeSessionsOnPasswordReset: true`
 * deletes DB session rows (firing `session.delete.after`) BEFORE `onPasswordReset`
 * runs, so `listSessionIds` is typically empty here. We must still stamp
 * `passwordChangedAt`, set the user-level revocation cutoff, and purge desktop
 * sessions unconditionally on every credential change.
 */
export const runCredentialRevocation = async (
  userId: string,
  deps: CredentialRevocationDeps,
  changedAt: Date = new Date(),
): Promise<boolean> => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) {
    return false;
  }

  const sessionIds = await deps.listSessionIds(normalizedUserId);
  await deps.stampPasswordChangedAt(normalizedUserId, changedAt);
  await Promise.all(
    sessionIds.map((sessionId) => deps.revokeSession(sessionId, ACCESS_TOKEN_TTL_SECONDS)),
  );
  await deps.revokeUser(normalizedUserId, ACCESS_TOKEN_TTL_SECONDS, changedAt.getTime());
  await deps.deleteSessions(normalizedUserId);
  deps.purgeDesktopSessions(normalizedUserId);
  return true;
};

export const runBanRevocation = async (
  userId: string,
  deps: CredentialRevocationDeps,
  revokedAt: Date = new Date(),
): Promise<void> => {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) {
    return;
  }

  await blocklistLiveSessions(normalizedUserId, deps, revokedAt.getTime());
};

export const revokeUserAfterCredentialChange = async (userId: string): Promise<void> => {
  await runCredentialRevocation(userId, credentialRevocationDeps);
};

/**
 * Better Auth `databaseHooks.account.update.after` receives either the updated
 * account row (for `updateAccount`, e.g. `changePassword`) or a row count
 * number (for `updateMany`, e.g. `resetPassword`'s `updatePassword`). Guard
 * defensively against non-object values so `resetPassword` never throws here.
 */
export const revokeUserForUpdatedCredentialAccount = async (
  updatedAccount: unknown,
): Promise<void> => {
  const account = asObjectRecord(updatedAccount);
  if (!account) {
    return;
  }
  if (Reflect.get(account, "providerId") !== "credential") {
    return;
  }
  if (typeof Reflect.get(account, "password") !== "string") {
    return;
  }
  const userId = readStringProperty(account, "userId");
  if (!userId) {
    return;
  }

  try {
    await revokeUserAfterCredentialChange(userId);
  } catch (error) {
    logger.warn("failed_to_revoke_sessions_after_password_change", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

/**
 * Active ban. Same blocklist-before-delete order as a credential change, plus
 * the user-level cutoff key so every outstanding JWT dies immediately.
 */
export const revokeUserAfterBan = async (userId: string): Promise<void> => {
  await runBanRevocation(userId, credentialRevocationDeps);
};

export interface AccessTokenTimestamp {
  iat: number;
  iatMs?: number;
}

/**
 * Resolve token issuance time in milliseconds. Tokens minted by
 * `issueAccessToken` include `iatMs` (exact ms), avoiding both the 1-second
 * security blind spot and false rejection of same-second post-reset logins.
 * Legacy tokens without `iatMs` fall back to whole-second `iat * 1000`.
 */
export const resolveAccessTokenIssuedAtMs = (token: AccessTokenTimestamp): number =>
  typeof token.iatMs === "number" && Number.isFinite(token.iatMs)
    ? token.iatMs
    : token.iat * 1000;

export const isAccessTokenIssuedBeforePasswordChange = (
  token: AccessTokenTimestamp,
  passwordChangedAt: Date,
): boolean => resolveAccessTokenIssuedAtMs(token) <= passwordChangedAt.getTime();

