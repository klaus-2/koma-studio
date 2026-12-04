import { buildUrl } from "../config/api";
import { fetchWithTimeoutAndRetry } from "../utils/http";

export interface AuthorizedRequestAuth {
  getAuthToken: () => string | null;
  refreshSession: () => Promise<string | null>;
}

export interface CreateAuthorizedRequestOptions {
  preserveUnauthorizedMessage?: boolean;
}

const inFlightRefreshByFn = new WeakMap<
  () => Promise<string | null>,
  Promise<string | null>
>();

const runCoalescedRefresh = (
  refreshSession: () => Promise<string | null>,
): Promise<string | null> => {
  const existing = inFlightRefreshByFn.get(refreshSession);
  if (existing) {
    return existing;
  }

  const next = refreshSession().finally(() => {
    if (inFlightRefreshByFn.get(refreshSession) === next) {
      inFlightRefreshByFn.delete(refreshSession);
    }
  });
  inFlightRefreshByFn.set(refreshSession, next);
  return next;
};

export const parseApiError = async (response: Response): Promise<string> => {
  try {
    const raw: unknown = await response.json();
    if (raw && typeof raw === "object") {
      const record = raw as Record<string, unknown>;
      if (typeof record.error === "string" && record.error.length > 0) {
        return record.error;
      }
      if (typeof record.detail === "string" && record.detail.length > 0) {
        return record.detail;
      }
    }
    return `Error ${response.status}`;
  } catch {
    return `Error ${response.status}`;
  }
};

export const createAuthorizedRequest = (
  { getAuthToken, refreshSession }: AuthorizedRequestAuth,
  options: CreateAuthorizedRequestOptions = {},
) => {
  const { preserveUnauthorizedMessage = false } = options;

  return async <TPayload>(
    path: string,
    init: RequestInit = {},
  ): Promise<TPayload> => {
    const doRequest = async (token: string): Promise<Response> =>
      fetchWithTimeoutAndRetry(buildUrl("authUrl", path), {
        ...init,
        headers: {
          "Content-Type": "application/json",
          ...init.headers,
          Authorization: `Bearer ${token}`,
        },
      });

    let token = getAuthToken();
    if (!token) {
      token = await runCoalescedRefresh(refreshSession);
    }
    if (!token) {
      throw new Error("Session expired. Please sign in again.");
    }

    let response = await doRequest(token);
    if (response.status === 401) {
      const initialUnauthorizedMessage = preserveUnauthorizedMessage
        ? await parseApiError(response.clone())
        : "Session expired. Please sign in again.";
      const refreshedToken = await runCoalescedRefresh(refreshSession);
      if (!refreshedToken) {
        throw new Error(initialUnauthorizedMessage);
      }
      response = await doRequest(refreshedToken);
    }

    if (!response.ok) {
      throw new Error(await parseApiError(response));
    }

    return (await response.json()) as TPayload;
  };
};
