import assert from "node:assert/strict";
import test from "node:test";

import {
  buildConsumeDesktopTravelTokenStatement,
  buildUpsertDesktopDeviceStatement,
} from "../src/services/desktop-session.ts";

const sqlText = (statement: { toSQL: () => { sql: string } }): string =>
  statement.toSQL().sql.replace(/\s+/g, " ");

test("upsertDesktopDevice is one insert that updates the user/slot conflict", () => {
  const statement = buildUpsertDesktopDeviceStatement({
    userId: "user-1",
    slot: "travel",
    deviceHmac: "hmac",
    deviceKeyHash: "key-hash",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
    ipAddress: "203.0.113.8",
    userAgent: "koma-test",
    now: new Date("2026-01-01T00:00:00.000Z"),
    id: "device-1",
  });
  const sql = sqlText(statement);

  assert.match(sql, /^insert into "desktopAuthDevice"/i);
  assert.match(sql, /on conflict \("userId","slot"\) do update set/i);
  assert.equal(sql.includes("select"), false);
  assert.equal((sql.match(/returning/gi) ?? []).length, 1);

  const conflictUpdateClause = (sql.split(/do update set/i)[1] ?? "").split(/returning/i)[0] ?? "";
  assert.equal(conflictUpdateClause.includes('"createdAt"'), false);
  for (const mutableColumn of [
    '"hwidHmac"',
    '"deviceKeyHash"',
    '"expiresAt"',
    '"lastSeenAt"',
    '"lastSeenIp"',
    '"lastSeenUserAgent"',
    '"updatedAt"',
  ]) {
    assert.equal(conflictUpdateClause.includes(mutableColumn), true);
  }
});

test("consumeDesktopTravelToken is one conditional update, not a select then update", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const statement = buildConsumeDesktopTravelTokenStatement({
    userId: "user-1",
    tokenHash: "abc123",
    consumedByHwidHmac: "hmac",
    now,
  });
  const sql = sqlText(statement);

  assert.match(sql, /^update "desktopTravelToken" set/i);
  assert.match(sql, /"consumedAt" = \$1/);
  assert.match(sql, /"userId" = \$4/);
  assert.match(sql, /"tokenHash" = \$5/);
  assert.match(sql, /"consumedAt" is null/);
  assert.match(sql, /"expiresAt" > \$6/);
  assert.equal(sql.includes("select"), false);
  assert.equal((sql.match(/returning/gi) ?? []).length, 1);
});
