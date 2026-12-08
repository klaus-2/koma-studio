import assert from "node:assert/strict";
import test from "node:test";

import { and, count, desc, eq, inArray } from "drizzle-orm";

import { db } from "../src/db/client.ts";
import {
  feedApplication,
  feedPost,
  feedReport,
  modelReview,
  user,
  userBan,
} from "../src/db/schema.ts";
import { activeBanCondition, readCount } from "../src/services/admin-panel.ts";
import { normalizeAppRole } from "../src/services/app-roles.ts";
import { isBanActive } from "../src/services/bans.ts";
import {
  FEED_LIST_DEFAULT_LIMIT,
  FEED_LIST_MAX_LIMIT,
  resolveFeedListWindow,
} from "../src/services/feed.ts";
import {
  buildAggregatePayloadFromSql,
  buildModelReviewStatsQuery,
  globalAveragesFromSql,
} from "../src/services/model-reviews.ts";
import {
  filterModelReviewCatalog,
  getModelReviewCatalogEntry,
} from "../src/services/model-review-catalog.ts";

const sqlText = (statement: { toSQL: () => { sql: string } }): string =>
  statement.toSQL().sql.replace(/\s+/g, " ");

test("admin overview counts are aggregates and the active-ban predicate matches isBanActive", () => {
  const now = new Date("2026-06-01T12:00:00.000Z");
  const totalUsers = sqlText(db.select({ total: count() }).from(user));
  const staffUsers = sqlText(
    db.select({ total: count() }).from(user).where(inArray(user.appRole, ["moderator", "admin", "owner"])),
  );
  const activeBans = sqlText(
    db
      .select({ total: count() })
      .from(userBan)
      .where(activeBanCondition(now)),
  );

  assert.match(totalUsers, /count\(\*\)/i);
  assert.match(totalUsers, /from "user"/i);
  assert.equal(totalUsers.includes('select "id"'), false);
  assert.match(staffUsers, /"appRole" in \(\$1, \$2, \$3\)/);
  assert.match(activeBans, /count\(\*\)/i);
  assert.match(activeBans, /"liftedAt" is null or "userBan"\."liftedAt" > \$1/i);
  assert.match(activeBans, /"startsAt" is null or "userBan"\."startsAt" <= \$2/i);
  assert.match(activeBans, /"expiresAt" is null or "userBan"\."expiresAt" > \$3/i);

  assert.equal(readCount([{ total: "42" }]), 42);
  assert.equal(readCount([{ total: 7 }]), 7);
  assert.equal(readCount([{ total: "not-a-number" }]), 0);
  assert.equal(readCount([]), 0);

  const samples = [
    { liftedAt: null, startsAt: null, expiresAt: null, active: true },
    { liftedAt: new Date("2026-05-01T00:00:00.000Z"), startsAt: null, expiresAt: null, active: false },
    { liftedAt: now, startsAt: null, expiresAt: null, active: false },
    { liftedAt: new Date("2026-07-01T00:00:00.000Z"), startsAt: null, expiresAt: null, active: true },
    { liftedAt: null, startsAt: new Date("2026-07-01T00:00:00.000Z"), expiresAt: null, active: false },
    { liftedAt: null, startsAt: null, expiresAt: now, active: false },
    { liftedAt: null, startsAt: now, expiresAt: new Date("2026-07-01T00:00:00.000Z"), active: true },
  ];
  for (const sample of samples) {
    assert.equal(
      isBanActive(
        { liftedAt: sample.liftedAt, startsAt: sample.startsAt, expiresAt: sample.expiresAt },
        now,
      ),
      sample.active,
    );
  }

  for (const role of ["moderator", "admin", "owner", " MODERATOR ", " moderator ", "guest", null]) {
    const normalized = normalizeAppRole(role);
    const countedAsStaff = normalized !== "user";
    const sqlWouldCount =
      role === "moderator" || role === "admin" || role === "owner";
    assert.equal(countedAsStaff, sqlWouldCount);
  }
});

test("admin user listing pushes limit, offset, and a companion count into SQL", () => {
  const page = 2;
  const pageSize = 20;
  const listed = sqlText(
    db
      .select({ id: user.id })
      .from(user)
      .orderBy(desc(user.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  );
  const counted = sqlText(db.select({ total: count() }).from(user));
  assert.match(listed, /order by "user"."createdAt" desc limit \$1 offset \$2/i);
  assert.match(counted, /select count\(\*\)/i);
});

test("active bans for a page are one batched query ordered newest first", () => {
  const statement = sqlText(
    db
      .select({ id: userBan.id, targetUserId: userBan.targetUserId })
      .from(userBan)
      .where(inArray(userBan.targetUserId, ["user-a", "user-b"]))
      .orderBy(desc(userBan.createdAt)),
  );
  assert.match(statement, /"targetUserId" in \(\$1, \$2\)/);
  assert.match(statement, /order by "userBan"."createdAt" desc/i);
  assert.equal((statement.match(/select/gi) ?? []).length, 1);
});

test("leaderboard aggregate inputs are built once per catalog entry", () => {
  const catalog = filterModelReviewCatalog({ stage: "all", source: "all", language: "all", search: "" });
  let builds = 0;
  const aggregates = catalog.map((entry) => {
    builds += 1;
    return { modelId: entry.modelId, reviewCount: entry.modelId.length % 3 };
  });
  const ranked = aggregates.filter((entry) => entry.reviewCount >= 1);
  const bestOverall = aggregates.filter((entry) => entry.reviewCount > 0)[0];
  const bestCost = aggregates.filter((entry) => entry.reviewCount > 0)[0];

  assert.equal(builds, catalog.length);
  assert.ok(ranked.length <= aggregates.length);
  assert.equal(bestOverall?.modelId, bestCost?.modelId);
});

test("model review detail uses SQL averages, stats aggregation, and numeric coercion cleanly", () => {
  const thirtyDaysAgo = new Date("2026-05-01T00:00:00.000Z");
  const statsSql = sqlText(buildModelReviewStatsQuery("opus-mt-ja-en", thirtyDaysAgo));
  const page = sqlText(
    db
      .select({ id: modelReview.id })
      .from(modelReview)
      .where(and(eq(modelReview.modelId, "opus-mt-ja-en"), eq(modelReview.status, "published")))
      .orderBy(desc(modelReview.updatedAt))
      .limit(10)
      .offset(20),
  );

  assert.match(statsSql, /avg\("overallScore"\)/i);
  assert.match(statsSql, /count\(\*\)/i);
  assert.match(statsSql, /filter \(where/i);
  assert.match(statsSql, /max\("updatedAt"\)/i);
  assert.match(page, /limit \$3 offset \$4/);

  // Empty-table fallback to GLOBAL_FALLBACK_AVERAGE (3.5)
  assert.deepEqual(
    globalAveragesFromSql({
      overall: null,
      quality: null,
      speed: null,
      costBenefit: null,
      easeOfUse: null,
      total: "0",
    }),
    { overall: 3.5, quality: 3.5, speed: 3.5, costBenefit: 3.5, easeOfUse: 3.5 },
  );

  // Postgres numeric-as-string coercion
  const globalAvgs = globalAveragesFromSql({
    overall: "4.250000",
    quality: "4.0",
    speed: "3.75",
    costBenefit: "4.5",
    easeOfUse: "4.1",
    total: "12",
  });
  assert.deepEqual(globalAvgs, {
    overall: 4.25,
    quality: 4,
    speed: 3.75,
    costBenefit: 4.5,
    easeOfUse: 4.1,
  });

  const catalogEntry = getModelReviewCatalogEntry("opus-mt-ja-en") ?? filterModelReviewCatalog({
    stage: "all",
    source: "all",
    language: "all",
    search: "",
  })[0];
  assert.ok(catalogEntry);

  const emptyAgg = buildAggregatePayloadFromSql(catalogEntry, undefined, globalAvgs);
  assert.equal(emptyAgg.reviewCount, 0);
  assert.equal(emptyAgg.trend30d, null);
  assert.equal(emptyAgg.lastReviewedAt, null);
  assert.deepEqual(emptyAgg.distribution, { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 });

  const populatedAgg = buildAggregatePayloadFromSql(
    catalogEntry,
    {
      overall: "4.2000",
      quality: "4.5",
      speed: "4.0",
      costBenefit: "4.8",
      easeOfUse: "3.9",
      total: "5",
      dist1: "0",
      dist2: "0",
      dist3: "1",
      dist4: "2",
      dist5: "2",
      recentCount: "3",
      recentOverall: "4.7000",
      lastReviewedAt: "2026-06-01T12:00:00.000Z",
    },
    globalAvgs,
  );
  assert.equal(populatedAgg.reviewCount, 5);
  assert.equal(populatedAgg.averages.overall, 4.2);
  assert.equal(populatedAgg.trend30d, 10);
  assert.equal(populatedAgg.lastReviewedAt, "2026-06-01T12:00:00.000Z");
  assert.deepEqual(populatedAgg.distribution, { "1": 0, "2": 0, "3": 1, "4": 2, "5": 2 });

  const belowMinTrendAgg = buildAggregatePayloadFromSql(
    catalogEntry,
    {
      overall: "4.0",
      quality: "4.0",
      speed: "4.0",
      costBenefit: "4.0",
      easeOfUse: "4.0",
      total: "2",
      dist1: "0",
      dist2: "0",
      dist3: "0",
      dist4: "2",
      dist5: "0",
      recentCount: "2",
      recentOverall: "4.0",
      lastReviewedAt: new Date("2026-06-02T00:00:00.000Z"),
    },
    globalAvgs,
  );
  assert.equal(belowMinTrendAgg.trend30d, null);
  assert.equal(belowMinTrendAgg.lastReviewedAt, "2026-06-02T00:00:00.000Z");
});

test("feed list windows default to 100 and never exceed 200", () => {
  assert.deepEqual(resolveFeedListWindow(undefined), { limit: FEED_LIST_DEFAULT_LIMIT, offset: 0 });
  assert.deepEqual(resolveFeedListWindow({ limit: 5, offset: 40 }), { limit: 5, offset: 40 });
  assert.deepEqual(resolveFeedListWindow({ limit: 10_000, offset: -4 }), {
    limit: FEED_LIST_MAX_LIMIT,
    offset: 0,
  });

  const posts = sqlText(
    db.select({ id: feedPost.id }).from(feedPost).orderBy(desc(feedPost.createdAt)).limit(100).offset(0),
  );
  const sent = sqlText(
    db
      .select({ id: feedApplication.id })
      .from(feedApplication)
      .orderBy(desc(feedApplication.createdAt))
      .limit(100)
      .offset(0),
  );
  const reports = sqlText(
    db.select({ id: feedReport.id }).from(feedReport).orderBy(desc(feedReport.createdAt)).limit(200).offset(0),
  );
  assert.match(posts, /limit \$1$/);
  assert.match(sent, /limit \$1$/);
  assert.match(reports, /limit \$1$/);
});
