import type { KomaThemeFamily } from "@koma/ui/stores/theme-store";

let noirAppCssPromise: Promise<void> | null = null;

/**
 * Lazily loads the Noir theme family stylesheet (`noir-app.css`) on demand.
 * Classic users never download or parse it; Noir users load it once and memoize.
 */
export function ensureThemeFamilyCss(family: KomaThemeFamily): Promise<void> {
  if (family !== "noir") {
    return Promise.resolve();
  }

  if (!noirAppCssPromise) {
    noirAppCssPromise = import("./noir/noir-app.css").then(() => undefined);
  }

  return noirAppCssPromise;
}
