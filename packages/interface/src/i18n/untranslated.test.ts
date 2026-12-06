import { describe, expect, it } from "vitest";

import type { AppLocale } from "@/i18n/config";
import {
  GLOBAL_ALLOW_IDENTICAL,
  LOCALE_ALLOW_IDENTICAL,
  isIdenticalToEnglishAllowed,
} from "@/i18n/allowIdentical";
import type { TranslationCatalog } from "@/i18n/messages";
import { arMessages } from "@/i18n/langs/ar";
import { deMessages } from "@/i18n/langs/de";
import { enMessages } from "@/i18n/langs/en";
import { esMessages } from "@/i18n/langs/es";
import { frMessages } from "@/i18n/langs/fr";
import { hiMessages } from "@/i18n/langs/hi";
import { itMessages } from "@/i18n/langs/it";
import { jaMessages } from "@/i18n/langs/ja";
import { koMessages } from "@/i18n/langs/ko";
import { ptMessages } from "@/i18n/langs/pt";
import { ptBrMessages } from "@/i18n/langs/ptBR";
import { ruMessages } from "@/i18n/langs/ru";
import { zhMessages as zhCnMessages } from "@/i18n/langs/zh";
import { zhMessages as zhTwMessages } from "@/i18n/langs/zhTW";

type NonEnLocale = Exclude<AppLocale, "en">;

const nonEnCatalogs: Readonly<Record<NonEnLocale, TranslationCatalog>> = {
  ar: arMessages,
  de: deMessages,
  es: esMessages,
  fr: frMessages,
  hi: hiMessages,
  it: itMessages,
  ja: jaMessages,
  ko: koMessages,
  pt: ptMessages,
  "pt-br": ptBrMessages,
  ru: ruMessages,
  zh: zhCnMessages,
  "zh-tw": zhTwMessages,
};

const enEntries = Object.entries(enMessages) as ReadonlyArray<[string, string]>;
const enKeySet = new Set<string>(Object.keys(enMessages));

describe("i18n untranslated value guard (I18N-04)", () => {
  it("translates all 34 typography.effect.*.description entries across every non-en locale", () => {
    const typographyDescKeys = enEntries
      .map(([key]) => key)
      .filter(
        (key) =>
          key.startsWith("typography.effect.") && key.endsWith(".description"),
      );

    expect(typographyDescKeys.length).toBeGreaterThanOrEqual(34);

    const untranslated: Array<{ locale: NonEnLocale; key: string }> = [];
    for (const [locale, catalog] of Object.entries(nonEnCatalogs) as Array<
      [NonEnLocale, TranslationCatalog]
    >) {
      const record = catalog as Readonly<Record<string, string | undefined>>;
      for (const key of typographyDescKeys) {
        const enValue = (enMessages as Readonly<Record<string, string>>)[key];
        if (record[key] === enValue) {
          untranslated.push({ locale, key });
        }
      }
    }

    expect(untranslated).toEqual([]);
  });

  it("has zero unexpected byte-identical-to-en values outside allowIdentical.ts", () => {
    const violations: Array<{
      locale: NonEnLocale;
      key: string;
      value: string;
    }> = [];

    for (const [locale, catalog] of Object.entries(nonEnCatalogs) as Array<
      [NonEnLocale, TranslationCatalog]
    >) {
      const record = catalog as Readonly<Record<string, string | undefined>>;
      for (const [key, enValue] of enEntries) {
        const localized = record[key];
        if (
          localized === enValue &&
          !isIdenticalToEnglishAllowed(locale, key, enValue)
        ) {
          violations.push({ locale, key, value: enValue });
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps allowIdentical.ts free of orphan keys", () => {
    const globalOrphans = Object.keys(GLOBAL_ALLOW_IDENTICAL).filter(
      (key) => !enKeySet.has(key),
    );
    expect(globalOrphans).toEqual([]);

    const localeOrphans: Array<{ locale: string; key: string }> = [];
    for (const [locale, map] of Object.entries(LOCALE_ALLOW_IDENTICAL)) {
      if (map === undefined) continue;
      for (const key of Object.keys(map)) {
        if (!enKeySet.has(key)) {
          localeOrphans.push({ locale, key });
        }
      }
    }
    expect(localeOrphans).toEqual([]);
  });
});
