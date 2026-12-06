import "./react-scan-init";
import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import App from "./App";
import "@koma/ui/styles/tokens.css";
import "./App.css";
import "@koma/ui/styles/cursor.css";
import "@koma/ui/styles/cursor-noir.css";
import "@koma/ui/styles/page-transition.css";
import { I18nProvider, preloadInitialLocaleCatalog } from "./i18n";
import {
  parseHashRoute,
  preloadRoute,
  resolveInitialPreloadRoute,
} from "./app-router";
import { appQueryClient } from "./query/client";
import { desktopBridge } from "@/lib/desktop-bridge";
import { installTauriRuntimeConfigSubscription } from "@/lib/tauri/api";
import { isConstrainedConnection } from "@/lib/network";
import { runWhenIdle } from "./utils/runWhenIdle";
import { KOMA_FONT_STYLESHEET_URL } from "./constants/app-webfonts";
import { installBundledFonts } from "./utils/bundled-fonts";
import { useThemeStore } from "@koma/ui/stores/theme-store";
import { ensureThemeFamilyCss } from "./themes/loadThemeFamilyCss";
import brandLogoPreload from "@koma/ui/assets/logo-1.webp";

const playwrightWebAccess =
  import.meta.env.DEV &&
  (import.meta.env.MODE === "e2e" ||
    import.meta.env.VITE_PLAYWRIGHT_WEB_ACCESS === "1");

if (playwrightWebAccess) {
  document.documentElement.dataset.playwrightWebAccess = "enabled";
}

/** First-launch MSI/Tauri IPC may not be ready — retry with backoff. */
const hydrateRuntimeConfigWithRetry = async (): Promise<void> => {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await desktopBridge.hydrateRuntimeConfig();
      return;
    } catch (error: unknown) {
      lastError = error;
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
  }
  console.warn("[bootstrap] runtime config hydration exhausted retries:", lastError);
};

const appendKomaFontStylesheet = (): void => {
  if (document.querySelector('link[data-koma-fonts="stylesheet"]')) {
    return;
  }

  const fontsOrigin = new URL(KOMA_FONT_STYLESHEET_URL).origin;
  const preconnect = document.createElement("link");
  preconnect.rel = "preconnect";
  preconnect.href = fontsOrigin;
  preconnect.dataset.komaFonts = "preconnect";
  document.head.append(preconnect);

  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = KOMA_FONT_STYLESHEET_URL;
  stylesheet.dataset.komaFonts = "stylesheet";
  document.head.append(stylesheet);
};

const loadFontsAfterFirstPaint = (): void => {
  runWhenIdle(appendKomaFontStylesheet);
};

const preloadCriticalBrandAsset = (): void => {
  if (document.querySelector('link[data-koma-preload="brand-logo"]')) {
    return;
  }

  const preload = document.createElement("link");
  preload.rel = "preload";
  preload.as = "image";
  preload.href = brandLogoPreload;
  preload.setAttribute("fetchpriority", "high");
  preload.dataset.komaPreload = "brand-logo";
  document.head.append(preload);
};

const bootstrap = async (): Promise<void> => {
  installTauriRuntimeConfigSubscription();

  preloadCriticalBrandAsset();

  // Kick off route chunk + active locale catalog preload in parallel with
  // desktop runtime config hydration to eliminate the serial startup waterfall.
  const initialRoute = parseHashRoute();
  void preloadRoute(resolveInitialPreloadRoute(initialRoute)).catch(() => undefined);
  const localePreloadPromise = preloadInitialLocaleCatalog();
  const themeCssPromise = ensureThemeFamilyCss(useThemeStore.getState().family);

  // Hydrate desktop runtime config in the background so slow first-launch IPC
  // never blocks first paint; getApiConfig() reads the cache lazily and
  // installTauriRuntimeConfigSubscription() pushes updates when ready.
  if (desktopBridge.isDesktopRuntime()) {
    void hydrateRuntimeConfigWithRetry();
    void import("@/pages/dashboard/lib/forwarded-files")
      .then((mod) => mod.installForwardedFilesSubscription())
      .catch((error: unknown) => {
        console.warn("[bootstrap] failed to install forwarded files subscription:", error);
      });
    void import("@/pages/dashboard/lib/desktop-batch-bus")
      .then((mod) => mod.installDesktopBatchBus())
      .catch((error: unknown) => {
        console.warn("[bootstrap] failed to install desktop batch bus:", error);
      });
    void import("@/pages/dashboard/lib/desktop-close-guard")
      .then((mod) => mod.installCloseGuardSubscription())
      .catch((error: unknown) => {
        console.warn("[bootstrap] failed to install close guard subscription:", error);
      });
  }

  const localeBudgetPromise = new Promise<void>((resolve) => {
    window.setTimeout(resolve, 1000);
  });

  await Promise.race([
    Promise.all([localePreloadPromise, themeCssPromise]),
    localeBudgetPromise,
  ]);

  ReactDOM.createRoot(document.getElementById("root") as HTMLElement, {
    onUncaughtError: (error, errorInfo) => {
      console.error("[react] uncaught render error:", error, errorInfo.componentStack);
    },
    onCaughtError: (error, errorInfo) => {
      console.error("[react] error caught by boundary:", error, errorInfo.componentStack);
    },
  }).render(
    <React.StrictMode>
      <QueryClientProvider client={appQueryClient}>
        <I18nProvider>
          <App />
        </I18nProvider>
      </QueryClientProvider>
    </React.StrictMode>,
  );

  runWhenIdle(() => {
    installBundledFonts();
  });

  if (import.meta.env.PROD && !desktopBridge.isDesktopRuntime()) {
    if (!isConstrainedConnection()) {
      loadFontsAfterFirstPaint();
    }
  } else if (!import.meta.env.PROD) {
    appendKomaFontStylesheet();
  }
};

void bootstrap();
