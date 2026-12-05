import { describe, expect, it } from "vitest";
import { selectPluralKey, translatePluralMessage, type TranslationCatalogMap } from "./messages";

describe("i18n Intl.PluralRules engine", () => {
  it("selects _one and _other for English counts", () => {
    expect(selectPluralKey("en", "toolbar.modelSelect.installedCount", 1)).toBe(
      "toolbar.modelSelect.installedCount_one",
    );
    expect(selectPluralKey("en", "toolbar.modelSelect.installedCount", 0)).toBe(
      "toolbar.modelSelect.installedCount_other",
    );
    expect(selectPluralKey("en", "toolbar.modelSelect.installedCount", 2)).toBe(
      "toolbar.modelSelect.installedCount_other",
    );
  });

  it("selects locale-specific plural forms (_few/_many) for Russian when present and falls back to _other", () => {
    const ruCatalogs: TranslationCatalogMap = {
      ru: {
        ["demo.items_one" as never]: "{count} элемент",
        ["demo.items_few" as never]: "{count} элемента",
        ["demo.items_many" as never]: "{count} элементов",
        ["demo.items_other" as never]: "{count} элементов",
      },
    };

    expect(selectPluralKey("ru", "demo.items", 1, ruCatalogs)).toBe("demo.items_one");
    expect(selectPluralKey("ru", "demo.items", 3, ruCatalogs)).toBe("demo.items_few");
    expect(selectPluralKey("ru", "demo.items", 11, ruCatalogs)).toBe("demo.items_many");
    expect(translatePluralMessage("ru", "demo.items", 3, undefined, ruCatalogs)).toBe("3 элемента");

    // When a catalog only defines _one/_other, falls back to _other for 3
    const minimalCatalogs: TranslationCatalogMap = {
      ru: {
        ["demo.min_one" as never]: "{count} one",
        ["demo.min_other" as never]: "{count} other",
      },
    };
    expect(selectPluralKey("ru", "demo.min", 3, minimalCatalogs)).toBe("demo.min_other");
  });
});
