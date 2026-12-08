import { redisClient } from "../services/redis.js";
import { logger } from "../utils/logger.js";

const TOKEN_BLOCKLIST_PREFIX = "bl:token:";

type CachedUserRevocation =
  | { kind: "none"; expiresAt: number }
  | { kind: "all"; expiresAt: number }
  | { kind: "cutoff"; revokedAtMs: number; expiresAt: number };

// Local cache for user-level revocation (30s TTL)
const userRevokedCache = new Map<string, CachedUserRevocation>();
const userRevokedCacheVersion = new Map<string, number>();
const USER_REVOKED_CACHE_TTL_MS = 30_000;

const bumpUserRevokedCacheVersion = (userId: string): number => {
  const next = (userRevokedCacheVersion.get(userId) ?? 0) + 1;
  userRevokedCacheVersion.set(userId, next);
  userRevokedCache.delete(userId);
  return next;
};

const parseUserRevocationEntry = (
  raw: string | null,
  expiresAt: number,
): CachedUserRevocation => {
  if (raw === null) {
    return { kind: "none", expiresAt };
  }
  if (raw === "1") {
    return { kind: "all", expiresAt };
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return { kind: "cutoff", revokedAtMs: parsed, expiresAt };
  }
  return { kind: "all", expiresAt };
};

const matchesUserRevocation = (
  entry: CachedUserRevocation,
  tokenIssuedAtMs?: number,
): boolean => {
  switch (entry.kind) {
    case "none":
      return false;
    case "all":
      return true;
    case "cutoff":
      if (tokenIssuedAtMs === undefined) {
        return true;
      }
      return tokenIssuedAtMs <= entry.revokedAtMs;
    default: {
      const unreachable: never = entry;
      return unreachable;
    }
  }
};

const FAIL_OPEN_LOG_INTERVAL_MS = 2_000;
const lastFailOpenLoggedAt = new Map<string, number>();

const logFailOpen = (reason: string, detail?: string): void => {
  const now = Date.now();
  const last = lastFailOpenLoggedAt.get(reason);
  if (last !== undefined && now >= last && now - last < FAIL_OPEN_LOG_INTERVAL_MS) {
    return;
  }
  lastFailOpenLoggedAt.set(reason, now);
  logger.warn("Token blocklist unavailable - failing open, revocation check skipped", {
    reason,
    detail,
  });
};

export const isTokenRevoked = async (sessionId: string): Promise<boolean> => {
  if (!redisClient.isReady) {
    logFailOpen("token-check-unavailable");
    return false;
  }
  try {
    const key = `${TOKEN_BLOCKLIST_PREFIX}${sessionId}`;
    const result = await redisClient.get(key);
    return result === "1";
  } catch (error) {
    logFailOpen("token-check-failed", error instanceof Error ? error.message : String(error));
    return false;
  }
};

export const revokeToken = async (sessionId: string, ttlSeconds: number): Promise<void> => {
  if (!redisClient.isOpen) {
    return;
  }
  const key = `${TOKEN_BLOCKLIST_PREFIX}${sessionId}`;
  try {
    await redisClient.set(key, "1", { EX: ttlSeconds });
  } catch (error) {
    logFailOpen("token-revoke-failed", error instanceof Error ? error.message : String(error));
  }
};

export const revokeAllUserTokens = async (
  userId: string,
  ttlSeconds: number,
  revokedAtMs: number = Date.now(),
): Promise<void> => {
  bumpUserRevokedCacheVersion(userId);
  if (!redisClient.isOpen) {
    return;
  }
  const cutoffMs = Number.isFinite(revokedAtMs) && revokedAtMs > 0 ? Math.trunc(revokedAtMs) : Date.now();
  const key = `${TOKEN_BLOCKLIST_PREFIX}user:${userId}`;
  try {
    await redisClient.set(key, String(cutoffMs), { EX: ttlSeconds });
  } catch (error) {
    logFailOpen("user-token-revoke-failed", error instanceof Error ? error.message : String(error));
  }
  bumpUserRevokedCacheVersion(userId);
};

export const isUserTokenRevoked = async (
  userId: string,
  tokenIssuedAtMs?: number,
): Promise<boolean> => {
  const cached = userRevokedCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return matchesUserRevocation(cached, tokenIssuedAtMs);
  }

  if (!redisClient.isReady) {
    logFailOpen("user-token-check-unavailable");
    return false;
  }

  const versionBefore = userRevokedCacheVersion.get(userId) ?? 0;
  try {
    const key = `${TOKEN_BLOCKLIST_PREFIX}user:${userId}`;
    const result = await redisClient.get(key);
    const entry = parseUserRevocationEntry(result, Date.now() + USER_REVOKED_CACHE_TTL_MS);
    if ((userRevokedCacheVersion.get(userId) ?? 0) === versionBefore) {
      userRevokedCache.set(userId, entry);
    }
    return matchesUserRevocation(entry, tokenIssuedAtMs);
  } catch (error) {
    logFailOpen("user-token-check-failed", error instanceof Error ? error.message : String(error));
    return false;
  }
};
