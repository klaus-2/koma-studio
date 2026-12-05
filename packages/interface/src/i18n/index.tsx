import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  DEFAULT_APP_LOCALE,
  LOCALE_LABELS,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  dedupeLocales,
  isRtlLocale,
  normalizeLocale,
  resolveLocaleChain,
  toHtmlLang,
  type AppLocale,
} from "./config";
import {
  getLoadedTranslationCatalogs,
  loadTranslationCatalog,
  translateDynamicMessage,
  translateMessage,
  translatePluralMessage,
  type TranslationCatalog,
  type TranslationKey,
} from "./messages";

import { desktopBridge } from "@/lib/desktop-bridge";
interface DesktopLocalePreferences {
  appLocale?: string;
  systemLocales?: string[];
}

type TranslationVars = Record<string, string | number | null | undefined>;

interface I18nContextValue {
  locale: AppLocale;
  localeTag: string;
  dir: "ltr" | "rtl";
  systemLocales: AppLocale[];
  supportedLocales: readonly AppLocale[];
  localeLabels: Record<AppLocale, string>;
  t: (key: TranslationKey, vars?: TranslationVars) => string;

  tPlural: (base: string, count: number, vars?: TranslationVars) => string;
  translateDynamic: (key: string, vars?: TranslationVars) => string;
  setLocale: (locale: AppLocale) => void;
  catalogLoadError: AppLocale | null;
}

export type TranslateFn = I18nContextValue["t"];

const I18nContext = createContext<I18nContextValue | null>(null);

const readStoredLocale = (): AppLocale | null => {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
};

const readBrowserLocales = (): AppLocale[] => {
  if (typeof window === "undefined") {
    return [DEFAULT_APP_LOCALE];
  }

  return dedupeLocales([...(window.navigator.languages ?? []), window.navigator.language]);
};

const readDesktopLocalePreferences = async (): Promise<DesktopLocalePreferences | null> => {
  if (typeof window === "undefined" || !desktopBridge.desktop?.locale?.getPreferences) {
    return null;
  }

  try {
    return (await desktopBridge.desktop.locale.getPreferences()) as DesktopLocalePreferences;
  } catch {
    return null;
  }
};

export const detectInitialLocale = (): AppLocale =>
  readStoredLocale() ?? readBrowserLocales()[0] ?? DEFAULT_APP_LOCALE;

export const preloadInitialLocaleCatalog = async (): Promise<void> => {
  const initialLocale = detectInitialLocale();
  const localesToPreload = resolveLocaleChain(initialLocale);
  await Promise.all(
    localesToPreload.map((entry) =>
      loadTranslationCatalog(entry).catch((error: unknown) => {
        console.warn(`[i18n] initial locale preload failed for "${entry}"`, error);
      }),
    ),
  );
};

export const I18nProvider = ({ children }: { children: ReactNode }) => {
  const [locale, setLocaleState] = useState<AppLocale>(detectInitialLocale);
  const [systemLocales, setSystemLocales] = useState<AppLocale[]>(readBrowserLocales);
  const [catalogs, setCatalogs] =
    useState<Partial<Record<AppLocale, TranslationCatalog>>>(getLoadedTranslationCatalogs);
  const [catalogLoadError, setCatalogLoadError] = useState<AppLocale | null>(null);
  const retriedLocalesRef = useRef<Set<AppLocale>>(new Set());

  useEffect(() => {
    let active = true;

    const syncLocalePreferences = async () => {
      const desktopPreferences = await readDesktopLocalePreferences();
      if (!active || !desktopPreferences) {
        return;
      }

      const detectedSystemLocales = dedupeLocales([
        ...(desktopPreferences.systemLocales ?? []),
        desktopPreferences.appLocale,
      ]);

      if (detectedSystemLocales.length > 0) {
        setSystemLocales(detectedSystemLocales);
      }

      if (!readStoredLocale() && detectedSystemLocales[0]) {
        setLocaleState(detectedSystemLocales[0]);
      }
    };

    void syncLocalePreferences();

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const missingLocales = resolveLocaleChain(locale).filter(
      (entry) => !catalogs[entry],
    );

    if (missingLocales.length === 0) {
      return () => {
        active = false;
      };
    }

    const loadWithSingleRetry = async (
      entry: AppLocale,
    ): Promise<readonly [AppLocale, TranslationCatalog] | null> => {
      try {
        const catalog = await loadTranslationCatalog(entry);
        return [entry, catalog] as const;
      } catch (firstError) {
        if (!retriedLocalesRef.current.has(entry)) {
          retriedLocalesRef.current.add(entry);
          try {
            const catalog = await loadTranslationCatalog(entry);
            return [entry, catalog] as const;
          } catch (retryError) {
            console.warn(`[i18n] failed to load locale "${entry}" after retry`, retryError);
            if (active) {
              setCatalogLoadError(entry);
            }
            return null;
          }
        }
        console.warn(`[i18n] failed to load locale "${entry}"`, firstError);
        if (active) {
          setCatalogLoadError(entry);
        }
        return null;
      }
    };

    void Promise.all(missingLocales.map(loadWithSingleRetry)).then((results) => {
      if (!active) {
        return;
      }

      const loadedEntries = results.filter(
        (item): item is readonly [AppLocale, TranslationCatalog] => item !== null,
      );
      if (loadedEntries.length === missingLocales.length) {
        setCatalogLoadError(null);
      }
      if (loadedEntries.length === 0) {
        return;
      }

      setCatalogs((current) => {
        const next = { ...current };
        loadedEntries.forEach(([entry, catalog]) => {
          next[entry] = catalog;
        });
        return next;
      });
    });

    return () => {
      active = false;
    };
  }, [catalogs, locale]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch (error: unknown) {
      console.warn("[i18n] failed to persist locale:", error);
    }
  }, [locale]);

  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }

    document.documentElement.lang = toHtmlLang(locale);
    document.documentElement.dir = isRtlLocale(locale) ? "rtl" : "ltr";
  }, [locale]);

  const setLocale = useCallback((nextLocale: AppLocale) => {
    setLocaleState(nextLocale);
  }, []);

  const t = useCallback(
    (key: TranslationKey, vars?: TranslationVars) => translateMessage(locale, key, vars, catalogs),
    [catalogs, locale],
  );

  const tPlural = useCallback(
    (base: string, count: number, vars?: TranslationVars) =>
      translatePluralMessage(locale, base, count, vars, catalogs),
    [catalogs, locale],
  );

  const translateDynamic = useCallback(
    (key: string, vars?: TranslationVars) => translateDynamicMessage(locale, key, vars, catalogs),
    [catalogs, locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      localeTag: toHtmlLang(locale),
      dir: isRtlLocale(locale) ? "rtl" : "ltr",
      systemLocales,
      supportedLocales: SUPPORTED_LOCALES,
      localeLabels: LOCALE_LABELS,
      t,
      tPlural,
      translateDynamic,
      setLocale,
      catalogLoadError,
    }),
    [catalogLoadError, locale, setLocale, systemLocales, t, tPlural, translateDynamic],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export const useI18n = (): I18nContextValue => {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error("useI18n must be used inside I18nProvider.");
  }
  return context;
};
