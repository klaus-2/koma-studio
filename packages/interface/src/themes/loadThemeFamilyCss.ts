import type { KomaThemeFamily } from "@koma/ui/stores/theme-store";

let noirAppCssPromise: Promise<void> | null = null;

/**
 * Lazily loads the Noir theme family stylesheets on demand.
 * Classic users never download or parse them; Noir users load them once and memoize.
 */
export function ensureThemeFamilyCss(family: KomaThemeFamily): Promise<void> {
  if (family !== "noir") {
    return Promise.resolve();
  }

  if (!noirAppCssPromise) {
    noirAppCssPromise = Promise.all([
      import("./noir/noir-app.css"),
      import("./noir/settings-noir.css"),
      import("./noir/a7b4-noir.css"),
      import("./noir/type-dock-noir.css"),
    ]).then(() => undefined);
  }

  return noirAppCssPromise;
}
