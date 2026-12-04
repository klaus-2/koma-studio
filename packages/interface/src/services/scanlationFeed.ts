import {
  createAuthorizedRequest,
  type AuthorizedRequestAuth,
} from "./authorized-request";

export type FeedProfileStatus = "pending_setup" | "active" | "suspended";
export type FeedPostType = "recruitment" | "showcase";
export type FeedPostStatus = "published" | "paused" | "closed" | "filled" | "archived";
export type FeedModerationStatus = "clean" | "flagged" | "hidden" | "removed";
export type FeedApplicationStatus = "submitted" | "reviewing" | "accepted" | "rejected" | "withdrawn";
export type FeedReportStatus = "open" | "reviewing" | "resolved" | "dismissed";
export type FeedBanScope = "account_only" | "account_hwid" | "account_hwid_mac_ip";

export interface FeedProfile {
  userId: string;
  status: FeedProfileStatus;
  rulesAcceptedAt: string | null;
  profileCompletedAt: string | null;
  postingApprovedAt: string | null;
  postingSuspendedUntil: string | null;
  authorNotificationWebhookEnabled: boolean;
  authorNotificationWebhookConfigured: boolean;
  authorNotificationWebhookUrl?: string | null;
}

export interface FeedPostMediaItem {
  id: string;
  fileName: string;
  mimeType: string;
  altText: string;
  directUrl: string;
  deleteHash?: string | null;
  width?: number;
  height?: number;
  byteLength?: number;
}

export interface FeedContactEntry {
  type: "discord" | "twitter_x" | "telegram" | "email" | "whatsapp" | "instagram";
  value: string;
  url?: string | null;
}

export interface FeedRecruitmentRoleOpening {
  role: "RAW" | "CL" | "RD" | "TL" | "PR" | "TS" | "QC";
  compensationAmount: string | null;
}

export interface FeedRecruitmentCandidateRequirements {
  portfolio: boolean;
  experience: boolean;
  availability: boolean;
  availabilityHoursPerWeek: number | null;
  availabilityDays: string[];
  availabilityDescription: string | null;
  contact: boolean;
}

export interface FeedRecruitmentPayload {
  scanlationName: string;
  workTitle?: string | null;
  roles: Array<"RAW" | "CL" | "RD" | "TL" | "PR" | "TS" | "QC">;
  roleOpenings: FeedRecruitmentRoleOpening[];
  experience: string | null;
  availabilityHoursPerWeek: number | null;
  availabilityDays: string[];
  paidWork: boolean;
  compensation: string | null;
  contactTypes: Array<"Discord" | "Twitter/X" | "Telegram" | "E-mail" | "WhatsApp" | "Instagram">;
  contacts: FeedContactEntry[];
  candidateRequirements: FeedRecruitmentCandidateRequirements;
}

export interface FeedShowcasePayload {
  scanlationName: string;
  workTitle: string;
  chapterLabel: string | null;
  description: string | null;
  genres: string[];
}

export interface FeedPost {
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

export interface FeedApplication {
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
  preferredContact: FeedContactEntry | null;
  portfolioLinks: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FeedReport {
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

export interface FeedBan {
  banId: string;
  activeBan: {
    title: string;
    detail: string;
    temporary: boolean;
    reason: string;
    scope: FeedBanScope;
    expiresAt: string | null;
  };
  matchedTargets?: Array<{ targetType: string; targetHash: string }>;
}

export const createScanlationFeedClient = (auth: AuthorizedRequestAuth) => {
  const authorizedRequest = createAuthorizedRequest(auth, {
    preserveUnauthorizedMessage: true,
  });

  return {
    getProfile: (signal?: AbortSignal): Promise<FeedProfile> =>
      authorizedRequest("/api/feed/profile", { signal }),
    saveProfile: (payload: {
      rulesAccepted?: boolean;
      authorNotificationWebhookEnabled?: boolean;
      authorNotificationWebhookUrl?: string;
    }): Promise<FeedProfile> =>
      authorizedRequest("/api/feed/profile", {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
    listPosts: (
      params: { type?: FeedPostType | "all"; mine?: boolean } = {},
      signal?: AbortSignal,
    ): Promise<{ posts: FeedPost[] }> => {
      const query = new URLSearchParams();
      if (params.type) {
        query.set("type", params.type);
      }
      if (params.mine) {
        query.set("mine", "true");
      }
      const suffix = query.toString() ? `?${query.toString()}` : "";
      return authorizedRequest(`/api/feed/posts${suffix}`, { signal });
    },
    getPost: (postId: string): Promise<FeedPost> =>
      authorizedRequest(`/api/feed/posts/${encodeURIComponent(postId)}`),
    createPost: (payload: Record<string, unknown>): Promise<FeedPost> =>
      authorizedRequest("/api/feed/posts", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    updatePost: (payload: Record<string, unknown>): Promise<FeedPost> =>
      authorizedRequest("/api/feed/posts", {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
    applyToPost: (postId: string, payload: Record<string, unknown>): Promise<FeedApplication> =>
      authorizedRequest(`/api/feed/posts/${encodeURIComponent(postId)}/applications`, {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    listSentApplications: (signal?: AbortSignal): Promise<{ applications: FeedApplication[] }> =>
      authorizedRequest("/api/feed/applications/sent", { signal }),
    listReceivedApplications: (signal?: AbortSignal): Promise<{ applications: FeedApplication[] }> =>
      authorizedRequest("/api/feed/applications/received", { signal }),
    updateApplication: (applicationId: string, payload: Record<string, unknown>): Promise<FeedApplication> =>
      authorizedRequest(`/api/feed/applications/${encodeURIComponent(applicationId)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
    createReport: (payload: { postId: string; reasonCode: string; details?: string }): Promise<FeedReport> =>
      authorizedRequest("/api/feed/reports", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    listModerationReports: (signal?: AbortSignal): Promise<{ reports: FeedReport[] }> =>
      authorizedRequest("/api/feed/mod/reports", { signal }),
    updateModerationReport: (payload: Record<string, unknown>): Promise<FeedReport> =>
      authorizedRequest("/api/feed/mod/reports", {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
    listModerationPosts: (
      params: { type?: FeedPostType | "all" } = {},
      signal?: AbortSignal,
    ): Promise<{ posts: FeedPost[] }> => {
      const query = new URLSearchParams();
      if (params.type) {
        query.set("type", params.type);
      }
      const suffix = query.toString() ? `?${query.toString()}` : "";
      return authorizedRequest(`/api/feed/mod/posts${suffix}`, { signal });
    },
    updateModerationPost: (payload: Record<string, unknown>): Promise<FeedPost> =>
      authorizedRequest("/api/feed/mod/posts", {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
    listBans: (signal?: AbortSignal): Promise<{ bans: FeedBan[] }> =>
      authorizedRequest("/api/feed/mod/bans", { signal }),
    createBan: (payload: Record<string, unknown>): Promise<FeedBan> =>
      authorizedRequest("/api/feed/mod/bans", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    updateBan: (payload: Record<string, unknown>): Promise<{ success: true; banId: string }> =>
      authorizedRequest("/api/feed/mod/bans", {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
  };
};
