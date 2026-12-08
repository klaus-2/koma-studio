import assert from "node:assert/strict";
import { mock, test } from "node:test";

import {
  MEMORY_COUNTER_MAX_ENTRIES,
  MEMORY_LAST_LOGIN_MAX_ENTRIES,
  MEMORY_RECENT_IPS_MAX_ENTRIES,
  MEMORY_RECENT_IPS_PER_USER_MAX,
  anomalyMemoryMapSizes,
  detectLoginAnomaly,
  increaseFailedLoginAttempts,
  pruneExpiredThenOldest,
  resetAnomalyMemoryForTests,
} from "../src/security/anomaly.ts";
import { redisClient } from "../src/services/redis.ts";
import { logger } from "../src/utils/logger.ts";

const withoutRedis = () => {
  const isReadyDescriptor = Object.getOwnPropertyDescriptor(redisClient, "isReady");
  Object.defineProperty(redisClient, "isReady", { configurable: true, get: () => false });
  const connect = mock.method(redisClient, "connect", async (): Promise<never> => {
    throw new Error("unit tests must not open a Redis connection");
  });
  const restore = (): void => {
    connect.mock.restore();
    if (isReadyDescriptor) {
      Object.defineProperty(redisClient, "isReady", isReadyDescriptor);
    } else {
      Reflect.deleteProperty(redisClient, "isReady");
    }
  };
  return { connect, restore };
};

test("memory fallback maps expire stale entries before evicting the oldest", () => {
  const now = 1_000_000;
  const counters = new Map<string, { expiresAt: number }>([
    ["stale", { expiresAt: now - 1 }],
    ["fresh", { expiresAt: now + 1_000 }],
    ["older-fresh", { expiresAt: now + 500 }],
  ]);

  pruneExpiredThenOldest(
    counters,
    1,
    (entry, current) => (entry.expiresAt ?? 0) <= current,
    now,
  );

  assert.deepEqual([...counters.keys()], ["older-fresh"]);
});

test("failed-login memory counters stay at the configured cap", async () => {
  const { connect, restore } = withoutRedis();
  resetAnomalyMemoryForTests();
  try {
    const writes = MEMORY_COUNTER_MAX_ENTRIES + 25;
    for (let index = 0; index < writes; index += 1) {
      await increaseFailedLoginAttempts(`cap-${index}@example.com`, "203.0.113.9");
    }
    assert.equal(anomalyMemoryMapSizes().counters, MEMORY_COUNTER_MAX_ENTRIES);
    assert.equal(connect.mock.callCount(), 0);
  } finally {
    resetAnomalyMemoryForTests();
    restore();
  }
});

test("recent-ip and last-login memory maps stay capped while Redis is down", async () => {
  const { restore } = withoutRedis();
  const error = mock.method(logger, "error", () => logger);
  resetAnomalyMemoryForTests();
  try {
    const writes = Math.max(MEMORY_RECENT_IPS_MAX_ENTRIES, MEMORY_LAST_LOGIN_MAX_ENTRIES) + 10;
    for (let index = 0; index < writes; index += 1) {
      await detectLoginAnomaly(`user-${index}`, "203.0.113.10", "koma-test");
    }
    const sizes = anomalyMemoryMapSizes();
    assert.equal(sizes.recentIps, MEMORY_RECENT_IPS_MAX_ENTRIES);
    assert.equal(sizes.lastLogin, MEMORY_LAST_LOGIN_MAX_ENTRIES);
  } finally {
    error.mock.restore();
    resetAnomalyMemoryForTests();
    restore();
  }
});

test("per-user recent-ip sub-map stays bounded and never leaks unbounded IPs", async () => {
  const { restore } = withoutRedis();
  let loggedAnomalies = 0;
  const recordSecurityLog = async (): Promise<void> => {
    loggedAnomalies += 1;
  };
  resetAnomalyMemoryForTests();
  try {
    const writes = MEMORY_RECENT_IPS_PER_USER_MAX + 30;
    for (let index = 0; index < writes; index += 1) {
      const octet3 = Math.floor(index / 250);
      const octet4 = (index % 250) + 1;
      await detectLoginAnomaly(
        "single-target-user",
        `198.51.${octet3}.${octet4}`,
        "koma-test",
        { recordSecurityLog },
      );
    }
    const sizes = anomalyMemoryMapSizes();
    assert.equal(sizes.recentIps, 1);
    assert.equal(sizes.maxRecentIpsPerUser, MEMORY_RECENT_IPS_PER_USER_MAX);
    assert.ok(loggedAnomalies > 0);
  } finally {
    resetAnomalyMemoryForTests();
    restore();
  }
});

test("a ready Redis client expires recent-ip and last-login keys", async () => {
  const isReadyDescriptor = Object.getOwnPropertyDescriptor(redisClient, "isReady");
  Object.defineProperty(redisClient, "isReady", { configurable: true, get: () => true });
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const record =
    (name: string) =>
    async (...args: unknown[]): Promise<unknown> => {
      calls.push({ name, args });
      if (name === "zRange") return [];
      if (name === "hGetAll") return {};
      if (name === "zAdd" || name === "hSet" || name === "expire" || name === "zRemRangeByScore") return 1;
      return undefined;
    };
  const zAdd = mock.method(redisClient, "zAdd", record("zAdd"));
  const zRem = mock.method(redisClient, "zRemRangeByScore", record("zRemRangeByScore"));
  const zRange = mock.method(redisClient, "zRange", record("zRange"));
  const hGetAll = mock.method(redisClient, "hGetAll", record("hGetAll"));
  const hSet = mock.method(redisClient, "hSet", record("hSet"));
  const expire = mock.method(redisClient, "expire", record("expire"));

  try {
    const result = await detectLoginAnomaly("redis-user", "198.51.100.8", "agent");
    assert.equal(result.isAnomalous, false);
    const recentExpire = calls.find(
      (call) => call.name === "expire" && call.args[0] === "user:redis-user:recent-ips",
    );
    const lastExpire = calls.find(
      (call) => call.name === "expire" && call.args[0] === "user:redis-user:last-login",
    );
    assert.equal(recentExpire?.args[1], 3600);
    assert.equal(lastExpire?.args[1], 86400);
  } finally {
    zAdd.mock.restore();
    zRem.mock.restore();
    zRange.mock.restore();
    hGetAll.mock.restore();
    hSet.mock.restore();
    expire.mock.restore();
    if (isReadyDescriptor) {
      Object.defineProperty(redisClient, "isReady", isReadyDescriptor);
    } else {
      Reflect.deleteProperty(redisClient, "isReady");
    }
  }
});
