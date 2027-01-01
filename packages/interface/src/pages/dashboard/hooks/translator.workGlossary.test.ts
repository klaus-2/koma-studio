import { describe, expect, it } from "vitest";

import { DIRECT_IMAGES_CHAPTER_ID } from "@/pages/dashboard/lib/aio-chapters";
import {
  resolveWorkGlossaryForChapter,
  resolveWorkGlossarySettings,
} from "@/pages/dashboard/hooks/translator.execution";
import { useWorksStore } from "@/pages/dashboard/stores/works-store";
import type { LlmRequestSettings } from "@/utils/customLlm";
import { clampLlmRequestSettings } from "@/utils/customLlm";
import type { GlossaryTerm } from "@/utils/glossary";
import type { LoadedImage } from "@/types/dashboard.types";
import { createDirectPageFile } from "@/utils/page-source";

const term = (
  source: string,
  target: string,
  never_translate = false,
  enforce = false,
): GlossaryTerm => ({
  source,
  target,
  never_translate,
  ...(enforce ? { enforce: true } : {}),
});

const image = (chapterLabel?: string): LoadedImage => ({
  id: "img-1",
  file: createDirectPageFile(
    new File(["page"], "page-1.png", { type: "image/png" }),
  ),
  url: "blob:img-1",
  width: 100,
  height: 100,
  rotation: 0,
  filters: {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    sharpen: 0,
    levels: { black: 0, white: 255, gamma: 1 },
    grayscale: false,
    inverted: false,
  },
  ...(chapterLabel === undefined ? {} : { chapterLabel }),
});

const baseSettings = (): LlmRequestSettings =>
  clampLlmRequestSettings({
    glossary: [term("Senpai", "Upperclassman")],
  });

describe("resolveWorkGlossarySettings", () => {
  it("merges the chapter's work terms over the global glossary without touching the store", () => {
    const work = {
      id: "work-1",
      name: "Naruto",
      chapterLabels: ["Chapter 01"],
      terms: [term("Kunai", "Kunai knife")],
    };
    useWorksStore.setState({ works: [work] });
    const settings = baseSettings();

    const resolved = resolveWorkGlossarySettings(image("Chapter 01"), settings);

    expect(resolved.glossary.map((entry) => entry.source)).toEqual([
      "Kunai",
      "Senpai",
    ]);
    expect(useWorksStore.getState().works).toEqual([work]);
    expect(useWorksStore.getState().works[0]).toBe(work);
    expect(settings.glossary.map((entry) => entry.source)).toEqual(["Senpai"]);
  });

  it("preserves enforce through the work merge and resolves conflicts", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-enforce",
          name: "Enforced work",
          chapterLabels: ["Chapter 01"],
          terms: [
            term("先輩", "sunbae", false, true),
            term("課長", "chief", true, true),
          ],
        },
      ],
    });
    const settings = clampLlmRequestSettings({
      glossary: [
        term("先輩", "senpai", false, true),
        term("部長", "manager", false, true),
      ],
    });

    const resolved = resolveWorkGlossarySettings(image("Chapter 01"), settings);

    expect(resolved.glossary).toEqual([
      term("先輩", "sunbae", false, true),
      term("課長", "chief", true),
      term("部長", "manager", false, true),
    ]);
  });

  it("resolves a chapterless image to the shared direct-images group", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-direct",
          name: "One-shots",
          chapterLabels: [DIRECT_IMAGES_CHAPTER_ID],
          terms: [term("SFX", "Sound effect")],
        },
      ],
    });

    const resolved = resolveWorkGlossarySettings(image(undefined), baseSettings());

    expect(resolved.glossary.map((entry) => entry.source)).toEqual([
      "SFX",
      "Senpai",
    ]);
  });

  it("returns the input settings untouched when no work matches the chapter", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-other",
          name: "Other title",
          chapterLabels: ["Chapter 99"],
          terms: [term("Kunai", "Kunai knife")],
        },
      ],
    });
    const settings = baseSettings();

    const resolved = resolveWorkGlossarySettings(image("Chapter 01"), settings);

    expect(resolved).toBe(settings);
  });
});

describe("resolveWorkGlossaryForChapter", () => {
  it("merges the matching work's terms for the chapter label", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-1",
          name: "Naruto",
          chapterLabels: ["Chapter 01"],
          terms: [term("Kunai", "Kunai knife")],
        },
      ],
    });
    const settings = baseSettings();

    const resolved = resolveWorkGlossaryForChapter("Chapter 01", settings);

    expect(resolved.glossary.map((entry) => entry.source)).toEqual([
      "Kunai",
      "Senpai",
    ]);
    expect(useWorksStore.getState().works[0]?.terms).toHaveLength(1);
    expect(settings.glossary.map((entry) => entry.source)).toEqual(["Senpai"]);
  });

  it("falls back to the shared direct-images group for a blank label", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-direct",
          name: "One-shots",
          chapterLabels: [DIRECT_IMAGES_CHAPTER_ID],
          terms: [term("SFX", "Sound effect")],
        },
      ],
    });

    const resolved = resolveWorkGlossaryForChapter("", baseSettings());

    expect(resolved.glossary.map((entry) => entry.source)).toEqual([
      "SFX",
      "Senpai",
    ]);
  });

  it("returns the input identity for an unknown label", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-other",
          name: "Other title",
          chapterLabels: ["Chapter 99"],
          terms: [term("Kunai", "Kunai knife")],
        },
      ],
    });
    const settings = baseSettings();

    const resolved = resolveWorkGlossaryForChapter("Chapter 01", settings);

    expect(resolved).toBe(settings);
  });

  it("honors explicit global-only and comic work preset overrides and resets on delete", () => {
    useWorksStore.setState({
      works: [
        {
          id: "work-a",
          name: "Comic A",
          chapterLabels: ["Chapter 01"],
          terms: [term("Senpai", "Senior A"), term("Guild", "Hunters Guild")],
        },
        {
          id: "work-b",
          name: "Comic B",
          chapterLabels: ["Chapter 02"],
          terms: [term("Senpai", "Senior B")],
        },
      ],
      glossarySelection: "global",
    });
    const settings = baseSettings();

    expect(resolveWorkGlossaryForChapter("Chapter 01", settings)).toBe(settings);

    useWorksStore.getState().setGlossarySelection({ workId: "work-b" });
    const forced = resolveWorkGlossaryForChapter("Chapter 01", settings);
    expect(forced.glossary.find((entry) => entry.source === "Senpai")?.target).toBe("Senior B");

    useWorksStore.getState().deleteWork("work-b");
    expect(useWorksStore.getState().glossarySelection).toBe("auto");
  });
});
