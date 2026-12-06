/**
 * Shared local user scope identifier used when authentication is disabled
 * (e.g. desktop production builds with VITE_AUTH_DISABLED=true) or before
 * an authenticated session is bound.
 */
export const AUTH_DISABLED_LOCAL_USER_ID = 'local-offline-user';

export const resolvePersistentLocalUserKey = (
  ...candidates: ReadonlyArray<string | null | undefined>
): string => {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return AUTH_DISABLED_LOCAL_USER_ID;
};
