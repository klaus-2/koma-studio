let sessionSecretPromise: Promise<string | null> | null = null;

export const loadMemoizedLocalApiSessionSecret = (
  fetcher: () => Promise<string | null>,
): Promise<string | null> => {
  sessionSecretPromise ??= fetcher().then(
    (value) => (typeof value === "string" && value.trim() ? value : null),
    (error: unknown) => {
      sessionSecretPromise = null;
      console.error("[local-api] failed to load the session secret:", error);
      return null;
    },
  );
  return sessionSecretPromise;
};

export const invalidateLocalApiSessionSecret = (): void => {
  sessionSecretPromise = null;
};
