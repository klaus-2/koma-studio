import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW_DUPLICATE_VALUES } from "./allowDuplicates";
import { applyCanonicalAliases, CANONICAL_KEY_ALIASES } from "./canonicalAliases";
import { enMessages } from "./langs/en";

const LANGS_DIR = path.resolve(__dirname, "langs");
const ALL_LOCALES = [
  "ar",
  "de",
  "en",
  "es",
  "fr",
  "hi",
  "it",
  "ja",
  "ko",
  "pt",
  "ptBR",
  "ru",
  "zh",
  "zhTW",
] as const;

const ENTRY_LINE = /^\s*("(?:[^"\\]|\\.)*"):\s*("(?:[^"\\]|\\.)*"),?\s*$/;

describe("i18n modularization & canonical aliases (I18N-03 & I18N-06)", () => {
  it("resolves canonical aliases for all 5 named I18N-06 groups", () => {
    expect(enMessages["modelManager.status.updateAvailable"]).toBe(
      enMessages["settings.app.updater.status.available"],
    );
    expect(enMessages["dashboard.stage.recognizeText.label"]).toBe(
      enMessages["aio.stage.recognizeText"],
    );
    expect(enMessages["modelManager.stage.recognizeText"]).toBe(
      enMessages["aio.stage.recognizeText"],
    );
    expect(enMessages["dashboard.cleaner.ai.automaticClean"]).toBe(
      enMessages["dashboard.cleaner.mode.automaticAi"],
    );
    expect(enMessages["modelManager.status.notInstalled"]).toBe(
      enMessages["dashboard.enhance.status.notInstalled"],
    );
    expect(enMessages["ranking.backToDashboard"]).toBe(
      enMessages["settings.backToDashboard"],
    );
  });

  it("preserves explicit locale overrides in applyCanonicalAliases", () => {
    const merged = applyCanonicalAliases({
      "settings.backToDashboard": "Voltar ao Dashboard",
      "feed.hero.back": "Voltar ao Painel",
    });
    expect(merged["ranking.backToDashboard"]).toBe("Voltar ao Dashboard");
    expect(merged["feed.hero.back"]).toBe("Voltar ao Painel");
  });

  it("keeps all 14 locale aggregators under 100 lines and namespace modules under 850 lines", () => {
    for (const loc of ALL_LOCALES) {
      const aggSrc = readFileSync(path.join(LANGS_DIR, `${loc}.ts`), "utf8");
      const aggLines = aggSrc.split(/\r?\n/).length;
      expect(aggLines, `langs/${loc}.ts`).toBeLessThan(100);

      const nsDir = path.join(LANGS_DIR, loc);
      const nsFiles = readdirSync(nsDir).filter((f) => f.endsWith(".ts"));
      expect(nsFiles.length, `langs/${loc}/`).toBeGreaterThan(0);
      for (const nsFile of nsFiles) {
        const nsSrc = readFileSync(path.join(nsDir, nsFile), "utf8");
        const nsLines = nsSrc.split(/\r?\n/).length;
        expect(nsLines, `langs/${loc}/${nsFile}`).toBeLessThan(850);
      }
    }
  });

  it("has zero unallowed duplicate English values outside ALLOW_DUPLICATE_VALUES", () => {
    const enDir = path.join(LANGS_DIR, "en");
    const byValue = new Map<string, string[]>();
    const aliasSet = new Set<string>(Object.keys(CANONICAL_KEY_ALIASES));

    for (const nsFile of readdirSync(enDir).filter((f) => f.endsWith(".ts"))) {
      const src = readFileSync(path.join(enDir, nsFile), "utf8");
      for (const line of src.split(/\r?\n/)) {
        const match = ENTRY_LINE.exec(line);
        if (!match) continue;
        const rawKey = match[1];
        const rawVal = match[2];
        if (rawKey === undefined || rawVal === undefined) continue;
        const key: unknown = JSON.parse(rawKey);
        const val: unknown = JSON.parse(rawVal);
        if (typeof key !== "string" || typeof val !== "string") continue;
        if (aliasSet.has(key)) continue;
        const list = byValue.get(val);
        if (list) list.push(key);
        else byValue.set(val, [key]);
      }
    }

    const unallowed: string[] = [];
    for (const [val, keys] of byValue.entries()) {
      if (keys.length >= 2 && !(val in ALLOW_DUPLICATE_VALUES)) {
        unallowed.push(`${val}: [${keys.join(", ")}]`);
      }
    }
    expect(unallowed).toEqual([]);
  });
});
