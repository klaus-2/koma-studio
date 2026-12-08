import { and, count, desc, eq, gt, ilike, inArray, isNull, lte, or } from "drizzle-orm";

import { db } from "../db/client.js";
import {
  feedApplication,
  feedPost,
  feedProfile,
  feedReport,
  guideCategory,
  guideEntry,
  resourceCategory,
  resourceEntry,
  session,
  user,
  userBan,
} from "../db/schema.js";
import { isBanActive } from "./bans.js";
import { canManageBans, canManageModeration, isOwnerRole, type AppRole, normalizeAppRole } from "./app-roles.js";
import type { EmailLocale } from "./locale.js";
import { tServer } from "./server-i18n.js";
import { parseBoundedPositiveInteger } from "../utils/http.js";

const tAdmin = (locale: EmailLocale, key: string): string => tServer(locale, key);

const sanitizeQuery = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const sanitizeOptionalText = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.replace(/\s+/g, " ").trim().slice(0, maxLength);
  return normalized || null;
};

interface ActiveBanSummary {
  id: string;
  reason: string;
  expiresAt: string | null;
}

interface BanActivityRow {
  id: string;
  targetUserId: string | null;
  reason: string;
  startsAt: Date | null;
  expiresAt: Date | null;
  liftedAt: Date | null;
  createdAt: Date;
}

/** SQL form of `isBanActive`: not lifted, already started, not yet expired. */
export const activeBanCondition = (now: Date) =>
  and(
    or(isNull(userBan.liftedAt), gt(userBan.liftedAt, now)),
    or(isNull(userBan.startsAt), lte(userBan.startsAt, now)),
    or(isNull(userBan.expiresAt), gt(userBan.expiresAt, now)),
  );

const STAFF_APP_ROLES = ["moderator", "admin", "owner"] as const;

const toActiveBanSummary = (row: {
  id: string;
  reason: string;
  expiresAt: Date | null;
}): ActiveBanSummary => ({
  id: row.id,
  reason: row.reason,
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

const pickNewestActiveBan = (rows: BanActivityRow[], now: Date): ActiveBanSummary | null => {
  const active = rows.find((row) =>
    isBanActive(
      {
        startsAt: row.startsAt,
        expiresAt: row.expiresAt,
        liftedAt: row.liftedAt,
      },
      now,
    ),
  );
  return active ? toActiveBanSummary(active) : null;
};

const loadActiveBansForUsers = async (
  userIds: string[],
  now: Date,
): Promise<Map<string, ActiveBanSummary>> => {
  const bansByUser = new Map<string, ActiveBanSummary>();
  if (userIds.length === 0) {
    return bansByUser;
  }

  const rows = await db
    .select({
      id: userBan.id,
      targetUserId: userBan.targetUserId,
      reason: userBan.reason,
      startsAt: userBan.startsAt,
      expiresAt: userBan.expiresAt,
      liftedAt: userBan.liftedAt,
      createdAt: userBan.createdAt,
    })
    .from(userBan)
    .where(and(inArray(userBan.targetUserId, userIds), activeBanCondition(now)))
    .orderBy(desc(userBan.createdAt));

  const grouped = new Map<string, BanActivityRow[]>();
  for (const row of rows) {
    if (!row.targetUserId) {
      continue;
    }
    const bucket = grouped.get(row.targetUserId) ?? [];
    bucket.push(row);
    grouped.set(row.targetUserId, bucket);
  }

  for (const [userId, userRows] of grouped) {
    const active = pickNewestActiveBan(userRows, now);
    if (active) {
      bansByUser.set(userId, active);
    }
  }
  return bansByUser;
};

const getActiveBanForUser = async (userId: string): Promise<ActiveBanSummary | null> => {
  const bans = await loadActiveBansForUsers([userId], new Date());
  return bans.get(userId) ?? null;
};

export const readCount = (rows: ReadonlyArray<{ total: number | string }>): number => {
  const numeric = Number(rows[0]?.total ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
};

export const buildAdminPermissions = (role: AppRole) => ({
  accessPanel: role === "moderator" || role === "admin" || role === "owner",
  manageUsers: role === "admin" || role === "owner",
  manageRoles: isOwnerRole(role),
  manageContent: role === "admin" || role === "owner",
  moderateFeed: canManageModeration(role),
  manageBans: canManageBans(role),
});

export const getAdminOverview = async (): Promise<{
  metrics: {
    totalUsers: number;
    staffUsers: number;
    openReports: number;
    flaggedPosts: number;
    activeBans: number;
    publishedGuides: number;
    publishedResources: number;
  };
  recentUsers: Array<{
    id: string;
    name: string;
    email: string;
    appRole: AppRole;
    createdAt: string;
    feedProfileStatus: string | null;
  }>;
}> => {
  const now = new Date();
  const [
    totalUsersRows,
    staffUsersRows,
    reports,
    posts,
    activeBanRows,
    publishedGuideEntries,
    publishedResourceEntries,
    recentUsersRows,
  ] = await Promise.all([
    db.select({ total: count() }).from(user),
    db.select({ total: count() }).from(user).where(inArray(user.appRole, [...STAFF_APP_ROLES])),
    db.select({ total: count() }).from(feedReport).where(inArray(feedReport.status, ["open", "reviewing"])),
    db.select({ total: count() }).from(feedPost).where(inArray(feedPost.moderationStatus, ["flagged", "hidden"])),
    db.select({ total: count() }).from(userBan).where(activeBanCondition(now)),
    db.select({ total: count() }).from(guideEntry).where(eq(guideEntry.status, "published")),
    db.select({ total: count() }).from(resourceEntry).where(eq(resourceEntry.status, "published")),
    db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        appRole: user.appRole,
        createdAt: user.createdAt,
        feedProfileStatus: feedProfile.status,
      })
      .from(user)
      .leftJoin(feedProfile, eq(feedProfile.userId, user.id))
      .orderBy(desc(user.createdAt))
      .limit(8),
  ]);

  return {
    metrics: {
      totalUsers: readCount(totalUsersRows),
      staffUsers: readCount(staffUsersRows),
      openReports: readCount(reports),
      flaggedPosts: readCount(posts),
      activeBans: readCount(activeBanRows),
      publishedGuides: readCount(publishedGuideEntries),
      publishedResources: readCount(publishedResourceEntries),
    },
    recentUsers: recentUsersRows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      appRole: normalizeAppRole(row.appRole),
      createdAt: row.createdAt.toISOString(),
      feedProfileStatus: row.feedProfileStatus ?? null,
    })),
  };
};

export const listAdminUsers = async (params: {
  query?: string;
  role?: string;
  emailVerified?: string;
  page?: number;
  pageSize?: number;
}) => {
  const page = parseBoundedPositiveInteger(params.page, 1, 999);
  const pageSize = parseBoundedPositiveInteger(params.pageSize, 20, 100);
  const query = sanitizeQuery(params.query);
  const filters = [];

  if (query) {
    filters.push(or(ilike(user.email, `%${query}%`), ilike(user.name, `%${query}%`)));
  }
  if (params.role && ["user", "moderator", "admin", "owner"].includes(params.role)) {
    filters.push(eq(user.appRole, params.role));
  }
  if (params.emailVerified === "true") {
    filters.push(eq(user.emailVerified, true));
  }
  if (params.emailVerified === "false") {
    filters.push(eq(user.emailVerified, false));
  }

  const where = filters.length > 0 ? and(...filters) : undefined;
  const now = new Date();
  const [countRows, pagedRows] = await Promise.all([
    db.select({ total: count() }).from(user).where(where),
    db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        appRole: user.appRole,
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        feedProfileStatus: feedProfile.status,
      })
      .from(user)
      .leftJoin(feedProfile, eq(feedProfile.userId, user.id))
      .where(where)
      .orderBy(desc(user.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  const activeBans = await loadActiveBansForUsers(
    pagedRows.map((row) => row.id),
    now,
  );

  return {
    page,
    pageSize,
    total: readCount(countRows),
    users: pagedRows.map((row) => ({
      ...row,
      appRole: normalizeAppRole(row.appRole),
      createdAt: row.createdAt.toISOString(),
      lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
      feedProfileStatus: row.feedProfileStatus ?? null,
      activeBan: activeBans.get(row.id) ?? null,
    })),
  };
};

export const getAdminUserDetail = async (userId: string, locale: EmailLocale = "en") => {
  const [row] = await db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      appRole: user.appRole,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastLoginAt: user.lastLoginAt,
      lastLoginIp: user.lastLoginIp,
      failedLoginAttempts: user.failedLoginAttempts,
      feedProfileStatus: feedProfile.status,
      feedProfileUpdatedAt: feedProfile.updatedAt,
    })
    .from(user)
    .leftJoin(feedProfile, eq(feedProfile.userId, user.id))
    .where(eq(user.id, userId))
    .limit(1);

  if (!row) {
    throw new Error(tAdmin(locale, "auth.admin.userNotFound"));
  }

  const [activeBan, sessionRows] = await Promise.all([
    getActiveBanForUser(userId),
    db.select({ id: session.id, expiresAt: session.expiresAt, createdAt: session.createdAt }).from(session).where(eq(session.userId, userId)),
  ]);

  return {
    ...row,
    appRole: normalizeAppRole(row.appRole),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    feedProfileStatus: row.feedProfileStatus ?? null,
    feedProfileUpdatedAt: row.feedProfileUpdatedAt?.toISOString() ?? null,
    activeBan,
    sessions: sessionRows.map((item) => ({
      id: item.id,
      createdAt: item.createdAt.toISOString(),
      expiresAt: item.expiresAt.toISOString(),
    })),
  };
};

export const updateAdminUser = async (
  targetUserId: string,
  actorRole: AppRole,
  body: unknown,
  locale: EmailLocale = "en",
) => {
  const payload = asRecord(body);
  if (!payload) {
    throw new Error(tAdmin(locale, "auth.admin.userPayloadInvalid"));
  }

  const [current] = await db.select().from(user).where(eq(user.id, targetUserId)).limit(1);
  if (!current) {
    throw new Error(tAdmin(locale, "auth.admin.userNotFound"));
  }

  const nextRole =
    typeof payload.appRole === "string" && ["user", "moderator", "admin", "owner"].includes(payload.appRole)
      ? (payload.appRole as AppRole)
      : undefined;

  if (nextRole && !isOwnerRole(actorRole)) {
    throw new Error(tAdmin(locale, "auth.admin.roleChangeOwnerOnly"));
  }

  const [updated] = await db
    .update(user)
    .set({
      name: payload.name !== undefined ? sanitizeOptionalText(payload.name, 160) ?? current.name : undefined,
      emailVerified: payload.emailVerified !== undefined ? payload.emailVerified === true : undefined,
      appRole: nextRole,
      updatedAt: new Date(),
    })
    .where(eq(user.id, targetUserId))
    .returning();

  if (!updated) {
    throw new Error(tAdmin(locale, "auth.admin.userNotFound"));
  }

  return getAdminUserDetail(updated.id, locale);
};

export const listAdminFeedProfiles = async () => {
  const rows = await db
    .select({
      userId: user.id,
      userName: user.name,
      userEmail: user.email,
      appRole: user.appRole,
      status: feedProfile.status,
      rulesAcceptedAt: feedProfile.rulesAcceptedAt,
      profileCompletedAt: feedProfile.profileCompletedAt,
      postingApprovedAt: feedProfile.postingApprovedAt,
      postingSuspendedUntil: feedProfile.postingSuspendedUntil,
      webhookEnabled: feedProfile.authorNotificationWebhookEnabled,
      updatedAt: feedProfile.updatedAt,
    })
    .from(feedProfile)
    .innerJoin(user, eq(user.id, feedProfile.userId))
    .orderBy(desc(feedProfile.updatedAt));

  return rows.map((row) => ({
    userId: row.userId,
    userName: row.userName,
    userEmail: row.userEmail,
    appRole: normalizeAppRole(row.appRole),
    status: row.status,
    rulesAcceptedAt: row.rulesAcceptedAt?.toISOString() ?? null,
    profileCompletedAt: row.profileCompletedAt?.toISOString() ?? null,
    postingApprovedAt: row.postingApprovedAt?.toISOString() ?? null,
    postingSuspendedUntil: row.postingSuspendedUntil?.toISOString() ?? null,
    webhookEnabled: row.webhookEnabled,
    updatedAt: row.updatedAt.toISOString(),
  }));
};

export const listAdminFeedApplications = async () => {
  const rows = await db
    .select({
      id: feedApplication.id,
      status: feedApplication.status,
      message: feedApplication.message,
      createdAt: feedApplication.createdAt,
      updatedAt: feedApplication.updatedAt,
      postId: feedPost.id,
      postTitle: feedPost.title,
      applicantId: user.id,
      applicantName: user.name,
      applicantEmail: user.email,
    })
    .from(feedApplication)
    .innerJoin(feedPost, eq(feedPost.id, feedApplication.postId))
    .innerJoin(user, eq(user.id, feedApplication.applicantUserId))
    .orderBy(desc(feedApplication.createdAt));

  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    message: row.message,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    postId: row.postId,
    postTitle: row.postTitle,
    applicantId: row.applicantId,
    applicantName: row.applicantName,
    applicantEmail: row.applicantEmail,
  }));
};
