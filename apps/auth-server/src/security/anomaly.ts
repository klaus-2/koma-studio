import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { securityLog, user } from "../db/schema.js";
import { redisClient } from "../services/redis.js";
import { logger } from "../utils/logger.js";

export interface AnomalyCheck {
  isAnomalous: boolean;
  reason?: string;
  retryAfterSeconds?: number;
  severity: "low" | "medium" | "high" | "critical";
}

const FAILED_LOGIN_TTL_MS = 15 * 60 * 1000;
const RECENT_IPS_TTL_SEC = 60 * 60;
const LAST_LOGIN_TTL_SEC = 24 * 60 * 60;
const RECENT_IPS_TTL_MS = RECENT_IPS_TTL_SEC * 1000;
const LAST_LOGIN_TTL_MS = LAST_LOGIN_TTL_SEC * 1000;
export const MEMORY_COUNTER_MAX_ENTRIES = 10_000;
export const MEMORY_RECENT_IPS_MAX_ENTRIES = 10_000;
export const MEMORY_RECENT_IPS_PER_USER_MAX = 64;
export const MEMORY_LAST_LOGIN_MAX_ENTRIES = 10_000;

interface MemoryCounter {
  count: number;
  expiresAt: number;
}

interface MemoryRecentIpsEntry {
  ips: Map<string, number>;
  touchedAt: number;
}

interface MemoryLastLoginEntry {
  ip: string;
  userAgent: string;
  timestamp: string;
  touchedAt: number;
}

interface PrunableEntry {
  touchedAt?: number;
  expiresAt?: number;
}

const memoryCounters = new Map<string, MemoryCounter>();
const memoryRecentIps = new Map<string, MemoryRecentIpsEntry>();
const memoryLastLogin = new Map<string, MemoryLastLoginEntry>();

const touchBoundedMap = <T>(map: Map<string, T>, key: string, value: T): void => {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
};

export const pruneExpiredThenOldest = (
  map: Map<string, PrunableEntry>,
  maxEntries: number,
  isExpired: (entry: PrunableEntry, now: number) => boolean,
  now: number,
): void => {
  for (const [key, entry] of map) {
    if (isExpired(entry, now)) {
      map.delete(key);
    }
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (typeof oldestKey !== "string") {
      break;
    }
    map.delete(oldestKey);
  }
};

/**
 * Amortized O(1) eviction for maps maintained in monotonic timestamp order via
 * `touchBoundedMap`: removes expired entries from the head until the first live
 * entry, then evicts the oldest remaining entries while above `maxEntries`.
 */
const pruneOrderedMap = <T>(
  map: Map<string, T>,
  maxEntries: number,
  isExpired: (entry: T, now: number) => boolean,
  now: number,
): void => {
  for (const [key, entry] of map) {
    if (!isExpired(entry, now)) {
      break;
    }
    map.delete(key);
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (typeof oldestKey !== "string") {
      break;
    }
    map.delete(oldestKey);
  }
};

const bumpMemoryCounter = (key: string): number => {
  const now = Date.now();
  const entry = memoryCounters.get(key);
  const count = entry && entry.expiresAt > now ? entry.count + 1 : 1;
  touchBoundedMap(memoryCounters, key, {
    count,
    expiresAt: now + FAILED_LOGIN_TTL_MS,
  });
  pruneOrderedMap(
    memoryCounters,
    MEMORY_COUNTER_MAX_ENTRIES,
    (candidate, current) => candidate.expiresAt <= current,
    now,
  );
  return count;
};

const rememberMemoryRecentIps = (
  userId: string,
  ips: Map<string, number>,
  now: number,
): void => {
  touchBoundedMap(memoryRecentIps, userId, { ips, touchedAt: now });
  pruneOrderedMap(
    memoryRecentIps,
    MEMORY_RECENT_IPS_MAX_ENTRIES,
    (candidate, current) => current - candidate.touchedAt > RECENT_IPS_TTL_MS,
    now,
  );
};

const rememberMemoryLastLogin = (
  userId: string,
  value: { ip: string; userAgent: string; timestamp: string },
): void => {
  const now = Date.now();
  touchBoundedMap(memoryLastLogin, userId, { ...value, touchedAt: now });
  pruneOrderedMap(
    memoryLastLogin,
    MEMORY_LAST_LOGIN_MAX_ENTRIES,
    (candidate, current) => current - candidate.touchedAt > LAST_LOGIN_TTL_MS,
    now,
  );
};

/** Test-only sizes so unit tests can prove the caps without allocating 10k keys. */
export const anomalyMemoryMapSizes = (): {
  counters: number;
  recentIps: number;
  lastLogin: number;
  maxRecentIpsPerUser: number;
} => {
  let maxRecentIpsPerUser = 0;
  for (const entry of memoryRecentIps.values()) {
    if (entry.ips.size > maxRecentIpsPerUser) {
      maxRecentIpsPerUser = entry.ips.size;
    }
  }
  return {
    counters: memoryCounters.size,
    recentIps: memoryRecentIps.size,
    lastLogin: memoryLastLogin.size,
    maxRecentIpsPerUser,
  };
};

export const resetAnomalyMemoryForTests = (): void => {
  memoryCounters.clear();
  memoryRecentIps.clear();
  memoryLastLogin.clear();
};

const readMemoryCounter = (key: string): number => {
  const entry = memoryCounters.get(key);
  if (!entry) return 0;
  if (entry.expiresAt <= Date.now()) {
    memoryCounters.delete(key);
    return 0;
  }
  return entry.count;
};

const clearMemoryCounter = (key: string): void => {
  memoryCounters.delete(key);
};

const redisUsable = (): boolean => redisClient.isReady;

const normalizeIpAddress = (ipAddress: string): string => {
  const value = ipAddress.trim().toLowerCase();

  if (
    value === "::1" ||
    value === "127.0.0.1" ||
    value === "::ffff:127.0.0.1" ||
    value === "localhost"
  ) {
    return "loopback";
  }

  if (value.startsWith("::ffff:")) {
    return value.slice("::ffff:".length);
  }

  return value;
};

export const recordSecurityLog = async (
  userId: string,
  action: string,
  severity: "info" | "warning" | "critical",
  ipAddress: string,
  userAgent: string,
  metadata: Record<string, unknown> = {},
): Promise<void> => {
  await db.insert(securityLog).values({
    id: randomUUID(),
    userId,
    action,
    severity,
    ipAddress,
    userAgent,
    metadata,
  });
};

export interface DetectLoginAnomalyDeps {
  recordSecurityLog?: typeof recordSecurityLog;
}

export const detectLoginAnomaly = async (
  userId: string,
  ipAddress: string,
  userAgent: string,
  deps?: DetectLoginAnomalyDeps,
): Promise<AnomalyCheck> => {
  const writeSecurityLog = deps?.recordSecurityLog ?? recordSecurityLog;
  const normalizedIp = normalizeIpAddress(ipAddress);
  const now = Date.now();
  const oneHourAgo = now - 60 * 60 * 1000;

  const recentIpsKey = `user:${userId}:recent-ips`;
  const lastLoginKey = `user:${userId}:last-login`;

  let uniqueIps: string[] = [];
  let lastLogin: {
    ip?: string;
    userAgent?: string;
    timestamp?: string;
  } = {};

  if (redisUsable()) {
    try {
      await redisClient.zAdd(recentIpsKey, {
        score: now,
        value: normalizedIp,
      });

      await redisClient.zRemRangeByScore(recentIpsKey, 0, oneHourAgo);
      await redisClient.expire(recentIpsKey, RECENT_IPS_TTL_SEC);

      uniqueIps = await redisClient.zRange(recentIpsKey, 0, -1);
      lastLogin = await redisClient.hGetAll(lastLoginKey);
    } catch {
      uniqueIps = [];
      lastLogin = {};
    }
  } else {
    const storedIps = memoryRecentIps.get(userId);
    const ips =
      storedIps && now - storedIps.touchedAt <= RECENT_IPS_TTL_MS
        ? storedIps.ips
        : new Map<string, number>();
    touchBoundedMap(ips, normalizedIp, now);
    pruneOrderedMap(
      ips,
      MEMORY_RECENT_IPS_PER_USER_MAX,
      (score) => score <= oneHourAgo,
      now,
    );
    rememberMemoryRecentIps(userId, ips, now);
    uniqueIps = [...ips.keys()];

    const storedEntry = memoryLastLogin.get(userId);
    const stored =
      storedEntry && now - storedEntry.touchedAt <= LAST_LOGIN_TTL_MS ? storedEntry : undefined;
    if (storedEntry && !stored) {
      memoryLastLogin.delete(userId);
    }
    lastLogin = stored
      ? { ip: stored.ip, userAgent: stored.userAgent, timestamp: stored.timestamp }
      : {};
  }

  if (uniqueIps.length > 5) {
    await writeSecurityLog(userId, "anomaly_multiple_ips", "warning", ipAddress, userAgent, {
      uniqueIps: uniqueIps.length,
    });

    return {
      isAnomalous: true,
      reason: "Muitos IPs em um periodo curto",
      severity: "high",
    };
  }

  if (lastLogin.ip && lastLogin.ip !== normalizedIp && lastLogin.timestamp) {
    const previousTimestamp = Number(lastLogin.timestamp);
    if (Number.isFinite(previousTimestamp)) {
      const delta = now - previousTimestamp;
      if (delta < 10 * 60 * 1000) {
        const retryAfterSeconds = Math.max(1, Math.ceil((10 * 60 * 1000 - delta) / 1000));
        await writeSecurityLog(userId, "anomaly_impossible_travel", "critical", ipAddress, userAgent, {
          previousIp: lastLogin.ip,
          currentIp: normalizedIp,
          deltaSeconds: Math.floor(delta / 1000),
        });

        return {
          isAnomalous: true,
          reason: "Troca de IP em intervalo impossivel",
          retryAfterSeconds,
          severity: "critical",
        };
      }
    }
  }

  if (lastLogin.userAgent && lastLogin.userAgent !== userAgent) {
    await writeSecurityLog(userId, "anomaly_user_agent_change", "warning", ipAddress, userAgent, {
      previousUserAgent: lastLogin.userAgent,
    });

    return {
      isAnomalous: true,
      reason: "Mudanca de dispositivo detectada",
      severity: "medium",
    };
  }

  if (redisUsable()) {
    try {
      await redisClient.hSet(lastLoginKey, {
        ip: normalizedIp,
        userAgent,
        timestamp: String(now),
      });
      await redisClient.expire(lastLoginKey, LAST_LOGIN_TTL_SEC);
    } catch {
    }
  } else {
    rememberMemoryLastLogin(userId, {
      ip: normalizedIp,
      userAgent,
      timestamp: String(now),
    });
  }

  return {
    isAnomalous: false,
    severity: "low",
  };
};

export interface FailedLoginCounts {
  account: number;
  client: number;
}

const failedAccountKey = (email: string): string => `login:failed:account:${email}`;
const failedClientKey = (email: string, ipAddress: string): string =>
  `login:failed:client:${email}:${ipAddress}`;

/**
 * Counts a failure twice: per account (so rotating the source address cannot
 * reset the brute-force threshold) and per (account, client) (so the 423 gate
 * can be scoped to the client that actually failed).
 */
export const increaseFailedLoginAttempts = async (
  email: string,
  ipAddress: string,
): Promise<FailedLoginCounts> => {
  const accountKey = failedAccountKey(email);
  const clientKey = failedClientKey(email, ipAddress);

  if (redisUsable()) {
    try {
      const [account, client] = await Promise.all([
        redisClient.incr(accountKey),
        redisClient.incr(clientKey),
      ]);
      await Promise.all([
        redisClient.expire(accountKey, 15 * 60),
        redisClient.expire(clientKey, 15 * 60),
      ]);
      return { account, client };
    } catch {
    }
  }

  return {
    account: bumpMemoryCounter(accountKey),
    client: bumpMemoryCounter(clientKey),
  };
};

export const clearFailedLoginAttempts = async (email: string, ipAddress: string): Promise<void> => {
  const keys = [failedAccountKey(email), failedClientKey(email, ipAddress)];

  if (redisUsable()) {
    try {
      await Promise.all(
        keys.map((key) => redisClient.del(key)),
      );
    } catch {
    }
  }

  for (const key of keys) {
    clearMemoryCounter(key);
  }
};

export const getFailedLoginAttempts = async (email: string, ipAddress: string): Promise<number> => {
  const key = failedClientKey(email, ipAddress);

  if (redisUsable()) {
    try {
      const raw = await redisClient.get(key);
      if (raw !== null) {
        return Number(raw);
      }
    } catch {
    }
  }

  return readMemoryCounter(key);
};

export const updateUserLoginMeta = async (
  userId: string,
  ipAddress: string,
  successful: boolean,
): Promise<void> => {
  if (!successful) {
    await db
      .update(user)
      .set({
        failedLoginAttempts: sql`${user.failedLoginAttempts} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(user.id, userId));

    return;
  }

  await db
    .update(user)
    .set({
      failedLoginAttempts: 0,
      lastLoginAt: new Date(),
      lastLoginIp: ipAddress,
      updatedAt: new Date(),
    })
    .where(eq(user.id, userId));

  logger.info("User login metadata updated", { userId, ipAddress });
};

export const findUserByEmail = async (email: string) => {
  const [existingUser] = await db.select().from(user).where(eq(user.email, email)).limit(1);
  return existingUser ?? null;
};

export const isUserLocked = (lockedUntil: Date | null | undefined): boolean => {
  if (!lockedUntil) {
    return false;
  }

  return lockedUntil.getTime() > Date.now();
};

export const lockUserForBruteForce = async (userId: string, lockMinutes: number): Promise<void> => {
  const lockUntil = new Date(Date.now() + lockMinutes * 60 * 1000);
  await db
    .update(user)
    .set({
      accountLockedUntil: lockUntil,
      updatedAt: new Date(),
    })
    .where(eq(user.id, userId));

  await recordSecurityLog(
    userId,
    "account_locked_bruteforce",
    "critical",
    "unknown",
    "unknown",
    { lockMinutes },
  );
};

export const clearUserLock = async (userId: string): Promise<void> => {
  await db
    .update(user)
    .set({
      accountLockedUntil: null,
      failedLoginAttempts: 0,
      updatedAt: new Date(),
    })
    .where(eq(user.id, userId));
};
