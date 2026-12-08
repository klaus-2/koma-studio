import { randomUUID } from "node:crypto";

import type {
  FeedApplicationContact,
  FeedContactEntry,
  FeedPostMediaItem,
  FeedRecruitmentCandidateRequirements,
  FeedRecruitmentPayload,
  FeedRecruitmentRoleOpening,
  FeedShowcasePayload,
  feedPost,
  feedProfile,
} from "../db/schema.js";
import type { AppRole } from "./app-roles.js";
import { normalizeCommunityUrl } from "./feed-security.js";
import { normalizeEmailLocale } from "./locale.js";
import { tServer } from "./server-i18n.js";

export type FeedProfileStatus = "pending_setup" | "active" | "suspended";
export type FeedPostType = "recruitment" | "showcase";
export type FeedPostStatus = "published" | "paused" | "closed" | "filled" | "archived";
export type FeedModerationStatus = "clean" | "flagged" | "hidden" | "removed";
export type FeedApplicationStatus = "submitted" | "reviewing" | "accepted" | "rejected" | "withdrawn";
export type FeedReportStatus = "open" | "reviewing" | "resolved" | "dismissed";

export const FEED_POST_ROLES = new Set(["RAW", "CL", "RD", "TL", "PR", "TS", "QC"]);
const FEED_CONTACT_TYPES = new Map<string, FeedRecruitmentPayload["contactTypes"][number]>([
  ["discord", "Discord"],
  ["twitter/x", "Twitter/X"],
  ["twitter_x", "Twitter/X"],
  ["telegram", "Telegram"],
  ["e-mail", "E-mail"],
  ["email", "E-mail"],
  ["whatsapp", "WhatsApp"],
  ["instagram", "Instagram"],
]);
const FEED_CONTACT_TYPES_INTERNAL = new Set<FeedApplicationContact["type"]>([
  "discord",
  "twitter_x",
  "telegram",
  "email",
  "whatsapp",
  "instagram",
]);
export const ALLOWED_APPLICATION_STATUSES = new Set<FeedApplicationStatus>([
  "submitted",
  "reviewing",
  "accepted",
  "rejected",
  "withdrawn",
]);
export const ALLOWED_REPORT_STATUSES = new Set<FeedReportStatus>([
  "open",
  "reviewing",
  "resolved",
  "dismissed",
]);
export const ALLOWED_POST_STATUSES = new Set<FeedPostStatus>([
  "published",
  "paused",
  "closed",
  "filled",
  "archived",
]);
export const ALLOWED_MODERATION_STATUSES = new Set<FeedModerationStatus>([
  "clean",
  "flagged",
  "hidden",
  "removed",
]);

export interface FeedViewerContext {
  userId: string;
  appRole: AppRole;
  emailVerified: boolean;
  locale?: string | null;
}

export const resolveFeedLocale = (locale?: string | null) =>
  normalizeEmailLocale(locale) ?? "en";

export interface FeedProfileResponse {
  userId: string;
  status: FeedProfileStatus;
  rulesAcceptedAt: string | null;
  profileCompletedAt: string | null;
  postingApprovedAt: string | null;
  postingSuspendedUntil: string | null;
  authorNotificationWebhookEnabled: boolean;
  authorNotificationWebhookConfigured: boolean;
}

export interface FeedPostResponse {
  id: string;
  type: FeedPostType;
  title: string;
  summary: string | null;
  body: string;
  status: FeedPostStatus;
  moderationStatus: FeedModerationStatus;
  riskScore: number;
  riskReasons: string[];
  externalLinks: string[];
  media: FeedPostMediaItem[];
  recruitment: FeedRecruitmentPayload | null;
  showcase: FeedShowcasePayload | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  author: {
    id: string;
    name: string;
    email: string;
  };
}

export interface FeedApplicationResponse {
  id: string;
  postId: string;
  postTitle: string;
  applicantUserId: string;
  applicantName: string;
  applicantEmail: string;
  status: FeedApplicationStatus;
  message: string;
  experience: string | null;
  availabilityHoursPerWeek: number | null;
  availabilityDays: string[];
  preferredContact: FeedApplicationContact | null;
  portfolioLinks: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FeedReportResponse {
  id: string;
  postId: string;
  postTitle: string;
  reasonCode: string;
  details: string | null;
  status: FeedReportStatus;
  reporter: {
    id: string;
    name: string;
    email: string;
  };
  createdAt: string;
  updatedAt: string;
}

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export const toIso = (value: Date | null): string | null => value?.toISOString() ?? null;

export const sanitizeText = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.replace(/\s+/g, " ").trim().slice(0, maxLength);
  return normalized.length > 0 ? normalized : null;
};

export const sanitizeLongText = (value: unknown, maxLength: number): string => {
  if (typeof value !== "string") {
    throw new Error(tServer("en", "feed.error.invalidTextField"));
  }

  const normalized = value.replace(/\r/g, "").trim().slice(0, maxLength);
  if (!normalized) {
    throw new Error(tServer("en", "feed.error.requiredTextField"));
  }
  return normalized;
};

export const parseOptionalDate = (value: unknown): Date | null => {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(tServer("en", "feed.error.invalidDate"));
  }
  return new Date(parsed);
};

export const normalizeInternalContactType = (
  value: unknown,
): FeedApplicationContact["type"] | null => {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase().replace(/\s+/g, "_");
  return FEED_CONTACT_TYPES_INTERNAL.has(normalized as FeedApplicationContact["type"])
    ? (normalized as FeedApplicationContact["type"])
    : null;
};

const normalizeRecruitmentContactType = (
  value: unknown,
): FeedRecruitmentPayload["contactTypes"][number] | null => {
  if (typeof value !== "string") {
    return null;
  }

  return FEED_CONTACT_TYPES.get(value.trim().toLowerCase()) ?? null;
};

export const parseStringArray = (value: unknown, maxItems: number, maxLength: number): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return Array.from(
    new Set(
      value
        .map((item) => sanitizeText(item, maxLength))
        .filter((item): item is string => Boolean(item)),
    ),
  ).slice(0, maxItems);
};

export const parseUrlArray = (value: unknown, maxItems: number): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized = value
    .map((item) => (typeof item === "string" ? normalizeCommunityUrl(item) : null))
    .filter((item): item is string => Boolean(item));

  return Array.from(new Set(normalized)).slice(0, maxItems);
};

export const parseMediaItems = (value: unknown, maxItems: number): FeedPostMediaItem[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const items: FeedPostMediaItem[] = [];
  for (const item of value.slice(0, maxItems)) {
    const payload = asRecord(item);
    if (!payload) {
      continue;
    }

    const directUrl =
      typeof payload.directUrl === "string" ? normalizeCommunityUrl(payload.directUrl) : null;
    const fileName = sanitizeText(payload.fileName, 180);
    const mimeType = sanitizeText(payload.mimeType, 120);
    const altText =
      sanitizeText(payload.altText, 180) ?? fileName ?? tServer("en", "feed.media.altFallback");
    const id = sanitizeText(payload.id, 120) ?? randomUUID();
    if (!directUrl || !fileName || !mimeType) {
      continue;
    }

    items.push({
      id,
      fileName,
      mimeType,
      altText,
      directUrl,
      deleteHash: sanitizeText(payload.deleteHash, 180),
      width: typeof payload.width === "number" ? payload.width : undefined,
      height: typeof payload.height === "number" ? payload.height : undefined,
      byteLength: typeof payload.byteLength === "number" ? payload.byteLength : undefined,
    });
  }

  return items;
};

const parseContactEntries = (value: unknown, maxItems: number): FeedContactEntry[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const items: FeedContactEntry[] = [];
  for (const item of value.slice(0, maxItems)) {
    const payload = asRecord(item);
    if (!payload) {
      continue;
    }

    const type = normalizeInternalContactType(payload.type);
    const contactValue = sanitizeText(payload.value, 180);
    if (!type || !contactValue) {
      continue;
    }

    const normalizedUrl =
      typeof payload.url === "string" && payload.url.trim()
        ? normalizeCommunityUrl(payload.url)
        : null;

    items.push({
      type,
      value: contactValue,
      url: normalizedUrl,
    });
  }

  return items;
};

const parseRoleOpenings = (value: unknown, paidWork: boolean): FeedRecruitmentRoleOpening[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const items: FeedRecruitmentRoleOpening[] = [];
  for (const item of value.slice(0, 12)) {
    const payload = asRecord(item);
    if (!payload) {
      continue;
    }
    const role =
      typeof payload.role === "string" && FEED_POST_ROLES.has(payload.role)
        ? (payload.role as FeedRecruitmentRoleOpening["role"])
        : null;
    if (!role) {
      continue;
    }

    items.push({
      role,
      compensationAmount: paidWork ? sanitizeText(payload.compensationAmount, 40) : null,
    });
  }

  return Array.from(new Map(items.map((entry) => [entry.role, entry])).values());
};

const parseCandidateRequirements = (value: unknown): FeedRecruitmentCandidateRequirements => {
  const payload = asRecord(value) ?? {};
  return {
    portfolio: payload.portfolio === true,
    experience: payload.experience === true,
    availability: payload.availability === true,
    availabilityHoursPerWeek:
      typeof payload.availabilityHoursPerWeek === "number" &&
      Number.isFinite(payload.availabilityHoursPerWeek)
        ? Math.max(0, Math.min(168, Math.round(payload.availabilityHoursPerWeek)))
        : null,
    availabilityDays: parseStringArray(payload.availabilityDays, 7, 24),
    availabilityDescription: sanitizeText(payload.availabilityDescription, 500),
    contact: payload.contact === true,
  };
};

export const parseRecruitmentPayload = (value: unknown): FeedRecruitmentPayload => {
  const payload = asRecord(value);
  if (!payload) {
    throw new Error(tServer("en", "feed.error.invalidRecruitmentPayload"));
  }

  const scanlationName = sanitizeText(payload.scanlationName, 120);
  const paidWork = payload.paidWork === true;
  const roleOpenings = parseRoleOpenings(payload.roleOpenings, paidWork);
  const roles = roleOpenings.map((item) => item.role);
  const contactTypes = Array.isArray(payload.contactTypes)
    ? Array.from(
        new Set(
          payload.contactTypes
            .map((item) => normalizeRecruitmentContactType(item))
            .filter((item): item is FeedRecruitmentPayload["contactTypes"][number] => Boolean(item)),
        ),
      )
    : [];
  const candidateRequirements = parseCandidateRequirements(payload.candidateRequirements);

  if (!scanlationName || roles.length === 0 || contactTypes.length === 0) {
    throw new Error(tServer("en", "feed.error.invalidRecruitmentRequirements"));
  }

  return {
    scanlationName,
    workTitle: sanitizeText(payload.workTitle, 120),
    roles,
    roleOpenings,
    experience: sanitizeText(payload.experience, 240),
    availabilityHoursPerWeek:
      typeof payload.availabilityHoursPerWeek === "number" &&
      Number.isFinite(payload.availabilityHoursPerWeek)
        ? Math.max(0, Math.min(168, Math.round(payload.availabilityHoursPerWeek)))
        : null,
    availabilityDays: parseStringArray(payload.availabilityDays, 7, 24),
    paidWork,
    compensation: sanitizeText(payload.compensation, 180),
    contactTypes,
    contacts: parseContactEntries(payload.contacts, 6),
    candidateRequirements,
  };
};

export const parseShowcasePayload = (value: unknown): FeedShowcasePayload => {
  const payload = asRecord(value);
  if (!payload) {
    throw new Error(tServer("en", "feed.error.invalidShowcasePayload"));
  }

  const scanlationName = sanitizeText(payload.scanlationName, 120);
  const workTitle = sanitizeText(payload.workTitle, 120);
  if (!scanlationName || !workTitle) {
    throw new Error(tServer("en", "feed.error.invalidShowcaseRequirements"));
  }

  return {
    scanlationName,
    workTitle,
    chapterLabel: sanitizeText(payload.chapterLabel, 80),
    description: sanitizeText(payload.description, 500),
    genres: parseStringArray(payload.genres, 10, 40),
  };
};

export const mapFeedProfile = (
  row: typeof feedProfile.$inferSelect | null,
): FeedProfileResponse => ({
  userId: row?.userId ?? "",
  status: (row?.status as FeedProfileStatus | undefined) ?? "pending_setup",
  rulesAcceptedAt: toIso(row?.rulesAcceptedAt ?? null),
  profileCompletedAt: toIso(row?.profileCompletedAt ?? null),
  postingApprovedAt: toIso(row?.postingApprovedAt ?? null),
  postingSuspendedUntil: toIso(row?.postingSuspendedUntil ?? null),
  authorNotificationWebhookEnabled: row?.authorNotificationWebhookEnabled === true,
  authorNotificationWebhookConfigured: Boolean(row?.authorNotificationWebhookUrl),
});

export const mapFeedPost = (
  row: typeof feedPost.$inferSelect,
  author: { id: string; name: string; email: string },
): FeedPostResponse => ({
  id: row.id,
  type: row.type as FeedPostType,
  title: row.title,
  summary: row.summary,
  body: row.body,
  status: row.status as FeedPostStatus,
  moderationStatus: row.moderationStatus as FeedModerationStatus,
  riskScore: row.riskScore,
  riskReasons: row.riskReasons as string[],
  externalLinks: row.externalLinks as string[],
  media: row.media as FeedPostMediaItem[],
  recruitment: (row.recruitment as FeedRecruitmentPayload | null | undefined) ?? null,
  showcase: (row.showcase as FeedShowcasePayload | null | undefined) ?? null,
  expiresAt: toIso(row.expiresAt),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  author,
});

export const buildApplicationNotificationWebhookPayload = (
  application: FeedApplicationResponse,
  post: FeedPostResponse,
): Record<string, unknown> => ({
  username: tServer("en", "feed.webhook.application.username"),
  embeds: [
    {
      title: tServer("en", "feed.webhook.application.title"),
      description: tServer("en", "feed.webhook.application.description", {
        applicantName: application.applicantName,
        postTitle: post.title,
      }),
      color: 0x06b6d4,
      timestamp: new Date().toISOString(),
      fields: [
        {
          name: tServer("en", "feed.webhook.application.field.post"),
          value: post.title,
          inline: false,
        },
        {
          name: tServer("en", "feed.webhook.application.field.applicant"),
          value: `${application.applicantName} (${application.applicantEmail})`,
          inline: false,
        },
        {
          name: tServer("en", "feed.webhook.application.field.status"),
          value: application.status,
          inline: true,
        },
      ],
    },
  ],
});

export const buildReportModerationWebhookPayload = (
  report: FeedReportResponse,
): Record<string, unknown> => ({
  username: tServer("en", "feed.webhook.report.username"),
  embeds: [
    {
      title: tServer("en", "feed.webhook.report.title"),
      description: tServer("en", "feed.webhook.report.description", {
        reporterName: report.reporter.name,
        postTitle: report.postTitle,
      }),
      color: 0xf59e0b,
      timestamp: new Date().toISOString(),
      fields: [
        {
          name: tServer("en", "feed.webhook.report.field.reason"),
          value: report.reasonCode,
          inline: true,
        },
        {
          name: tServer("en", "feed.webhook.report.field.status"),
          value: report.status,
          inline: true,
        },
        {
          name: tServer("en", "feed.webhook.report.field.details"),
          value: report.details ?? tServer("en", "feed.webhook.report.noDetails"),
          inline: false,
        },
      ],
    },
  ],
});
