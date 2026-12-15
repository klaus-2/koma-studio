import { describe, expect, it, vi } from "vitest";
import { BUNDLED_FONT_FAMILIES } from "@/constants/bundled-fonts";
import { DEFAULT_RENDER_STYLE } from "@/constants/dashboard.constants";
import { TARGET_LANGUAGE_OPTIONS } from "@/models/aioStageCatalog.data";
import { SOTA_GGUF_TRANSLATION_MODELS_REGISTRY } from "@/models/translation-gguf-sota-registry-data";
import type { RenderTextAlign, RenderTextStyle } from "@/typography/renderStyle";
import { resolveInlineEditorWordRange } from "@/utils/inlineEditor";
import {
  resolveInlineEditorLayoutFrame,
  resolveInlineEditorLineBoxes,
  resolveInlineEditorOffsetFromPoint,
} from "@/utils/inlineEditorLayout";
import {
  detectStrongTextDirection,
  hasRtlScript,
  normalizeTextDirection,
  resolveTextDirection,
} from "@/utils/renderText.direction";
import { drawRenderedTextInRegion } from "@/utils/renderText.draw";
import { drawLinesWithTextEffect } from "@/utils/renderText.effects";
import { getWordBreakOffsets } from "@/utils/renderText.hyphenation";
import { computeRenderTextLayout } from "@/utils/renderText.measure";

interface RecordedFillCall {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly align: CanvasTextAlign;
  readonly direction: CanvasDirection;
}

interface RecordedRectCall {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type MockCanvasMembers = Pick<
  CanvasRenderingContext2D,
  | "font"
  | "direction"
  | "textAlign"
  | "textBaseline"
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "lineJoin"
  | "miterLimit"
  | "globalAlpha"
  | "globalCompositeOperation"
  | "shadowColor"
  | "shadowBlur"
  | "shadowOffsetX"
  | "shadowOffsetY"
  | "filter"
  | "save"
  | "restore"
  | "translate"
  | "rotate"
  | "transform"
  | "fillRect"
  | "strokeText"
  | "fillText"
  | "measureText"
>;

const createMockCanvasContext = () => {
  const fillCalls: RecordedFillCall[] = [];
  const rectCalls: RecordedRectCall[] = [];
  const measureDirections: CanvasDirection[] = [];
  const stateStack: Array<{
    direction: CanvasDirection;
    textAlign: CanvasTextAlign;
    font: string;
  }> = [];

  const members: MockCanvasMembers = {
    font: "",
    direction: "ltr",
    textAlign: "left",
    textBaseline: "top",
    fillStyle: "#111111",
    strokeStyle: "#ffffff",
    lineWidth: 0,
    lineJoin: "round",
    miterLimit: 2,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    shadowColor: "rgba(0,0,0,0)",
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    filter: "none",
    save: vi.fn(() => {
      stateStack.push({
        direction: members.direction,
        textAlign: members.textAlign,
        font: members.font,
      });
    }),
    restore: vi.fn(() => {
      const prev = stateStack.pop();
      if (prev) {
        members.direction = prev.direction;
        members.textAlign = prev.textAlign;
        members.font = prev.font;
      }
    }),
    translate: vi.fn(),
    rotate: vi.fn(),
    transform: vi.fn(),
    fillRect: vi.fn((x: number, y: number, width: number, height: number) => {
      rectCalls.push({ x, y, width, height });
    }),
    strokeText: vi.fn(),
    fillText: vi.fn((text: string, x: number, y: number) => {
      fillCalls.push({
        text,
        x,
        y,
        align: members.textAlign,
        direction: members.direction,
      });
    }),
    measureText: vi.fn((text: string): TextMetrics => {
      measureDirections.push(members.direction);
      const width = Array.from(text).length * 10;
      const metrics: Pick<
        TextMetrics,
        | "width"
        | "actualBoundingBoxAscent"
        | "actualBoundingBoxDescent"
        | "actualBoundingBoxLeft"
        | "actualBoundingBoxRight"
      > = {
        width,
        actualBoundingBoxAscent: 12,
        actualBoundingBoxDescent: 4,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
      };
      return metrics as TextMetrics;
    }),
  };

  return {
    ctx: members as CanvasRenderingContext2D,
    fillCalls,
    rectCalls,
    measureDirections,
  };
};

describe("Persian and RTL typography support", () => {
  it("resolves strong text direction, ignores UTF-8 BOM, and respects explicit overrides", () => {
    expect(detectStrongTextDirection("سلام دنیا!")).toBe("rtl");
    expect(detectStrongTextDirection("می‌خواهم بروم.")).toBe("rtl");
    expect(detectStrongTextDirection("123 سلام")).toBe("rtl");
    expect(detectStrongTextDirection("فصل 12: KŌMA Studio آماده است!")).toBe("rtl");
    expect(detectStrongTextDirection("Hello world!")).toBe("ltr");
    expect(detectStrongTextDirection("\uFEFFHello world!")).toBe("ltr");
    expect(detectStrongTextDirection("۱۲۳ Hello")).toBe("ltr");
    expect(detectStrongTextDirection("؟ Hello")).toBe("ltr");
    expect(detectStrongTextDirection("KŌMA Studio آماده است!")).toBe("ltr");
    expect(detectStrongTextDirection("")).toBe("ltr");

    expect(resolveTextDirection("KŌMA Studio آماده است!", "rtl")).toBe("rtl");
    expect(resolveTextDirection("سلام دنیا!", "ltr")).toBe("ltr");
    expect(resolveTextDirection("سلام دنیا!", "auto")).toBe("rtl");
    expect(normalizeTextDirection("rtl")).toBe("rtl");
    expect(normalizeTextDirection("ltr")).toBe("ltr");
    expect(normalizeTextDirection("invalid")).toBe("auto");
    expect(hasRtlScript("کتاب‌ها")).toBe(true);
    expect(hasRtlScript("\uFEFFHello")).toBe(false);
    expect(hasRtlScript("Comic Neue")).toBe(false);
  });

  it("never hyphenates Arabic or Persian script tokens", () => {
    expect(getWordBreakOffsets("کتابخانه‌هایمان", "fa")).toEqual([]);
    expect(getWordBreakOffsets("می‌خواهم", "en")).toEqual([]);
    expect(getWordBreakOffsets("international", "en").length).toBeGreaterThan(0);

    const { ctx } = createMockCanvasContext();
    const style: RenderTextStyle = {
      ...DEFAULT_RENDER_STYLE,
      fontFamily: "Vazirmatn",
      fontSize: 20,
      minFontSize: 12,
      autoFontSize: true,
      hyphenationEnabled: true,
      textDirection: "auto",
    };
    const layout = computeRenderTextLayout(
      ctx,
      "این کتابخانه‌هایمان است",
      170,
      120,
      style,
    );
    expect(layout.wrappedText).not.toContain("-");
  });

  it("sets ctx.direction to rtl during measurement and drawing and restores state afterward", () => {
    const { ctx, fillCalls, measureDirections } = createMockCanvasContext();
    const style: RenderTextStyle = {
      ...DEFAULT_RENDER_STYLE,
      fontFamily: "Vazirmatn",
      fontSize: 20,
      minFontSize: 12,
      autoFontSize: false,
      outlineWidth: 0,
      textDirection: "auto",
    };
    const text = "سلام 123!";
    const layout = computeRenderTextLayout(ctx, text, 300, 120, style);
    expect(measureDirections).toContain("rtl");
    expect(ctx.direction).toBe("ltr");

    drawRenderedTextInRegion(ctx, [0, 0, 300, 120], layout, style);
    expect(fillCalls).toHaveLength(1);
    expect(fillCalls[0]?.direction).toBe("rtl");
    expect(fillCalls[0]?.text).toBe(text);
    expect(ctx.direction).toBe("ltr");
  });

  it("handles left, center, and right alignment with underlines for RTL inline segments", () => {
    const alignments: readonly RenderTextAlign[] = ["left", "center", "right"];
    for (const alignment of alignments) {
      const { ctx, fillCalls, rectCalls } = createMockCanvasContext();
      const style: RenderTextStyle = {
        ...DEFAULT_RENDER_STYLE,
        fontFamily: "Vazirmatn",
        fontSize: 20,
        minFontSize: 12,
        autoFontSize: false,
        outlineWidth: 0,
        alignment,
        underline: true,
        textDirection: "auto",
      };
      const text = "سلام دنیا!";
      const ranges = [{ start: 0, end: 4, style: { bold: true } }];
      const layout = computeRenderTextLayout(ctx, text, 300, 120, style, undefined, ranges);
      drawRenderedTextInRegion(ctx, [0, 0, 300, 120], layout, style);

      expect(fillCalls.length).toBeGreaterThanOrEqual(2);
      const first = fillCalls[0];
      const second = fillCalls[1];
      expect(first?.direction).toBe("rtl");
      expect(first?.align).toBe("right");
      expect((first?.x ?? 0) > (second?.x ?? 0)).toBe(true);
      expect(rectCalls.length).toBeGreaterThanOrEqual(2);
      expect((rectCalls[0]?.x ?? 0) > (rectCalls[1]?.x ?? 0)).toBe(true);
    }

    const ltrMock = createMockCanvasContext();
    const ltrStyle: RenderTextStyle = {
      ...DEFAULT_RENDER_STYLE,
      fontFamily: "Vazirmatn",
      fontSize: 20,
      minFontSize: 12,
      autoFontSize: false,
      outlineWidth: 0,
      alignment: "center",
      textDirection: "auto",
    };
    const ltrLayout = computeRenderTextLayout(
      ltrMock.ctx,
      "Hello world!",
      300,
      120,
      ltrStyle,
      undefined,
      [{ start: 0, end: 5, style: { bold: true } }],
    );
    drawRenderedTextInRegion(ltrMock.ctx, [0, 0, 300, 120], ltrLayout, ltrStyle);
    expect(ltrMock.fillCalls[0]?.direction).toBe("ltr");
    expect(ltrMock.fillCalls[0]?.align).toBe("left");
    expect((ltrMock.fillCalls[0]?.x ?? 0) < (ltrMock.fillCalls[1]?.x ?? 0)).toBe(true);

    const mixedRtlMock = createMockCanvasContext();
    const mixedText = "سلام Hello world دنیا";
    const mixedRanges = [
      { start: 5, end: 11, style: { bold: true } },
      { start: 11, end: 16, style: { italic: true } },
    ];
    const mixedLayout = computeRenderTextLayout(
      mixedRtlMock.ctx,
      mixedText,
      400,
      120,
      ltrStyle,
      undefined,
      mixedRanges,
    );
    drawRenderedTextInRegion(mixedRtlMock.ctx, [0, 0, 400, 120], mixedLayout, ltrStyle);
    const byText = new Map(mixedRtlMock.fillCalls.map((call) => [call.text.trim(), call.x]));
    expect((byText.get("سلام") ?? 0) > (byText.get("world") ?? 0)).toBe(true);
    expect((byText.get("world") ?? 0) > (byText.get("Hello") ?? 0)).toBe(true);
    expect((byText.get("Hello") ?? 0) > (byText.get("دنیا") ?? 0)).toBe(true);

    const defBoldMock = createMockCanvasContext();
    const defBoldText = "سلام ABC DEF";
    const defBoldLayout = computeRenderTextLayout(
      defBoldMock.ctx,
      defBoldText,
      400,
      120,
      ltrStyle,
      undefined,
      [{ start: 9, end: 12, style: { bold: true } }],
    );
    drawRenderedTextInRegion(defBoldMock.ctx, [0, 0, 400, 120], defBoldLayout, ltrStyle);
    const defBoldByText = new Map(defBoldMock.fillCalls.map((call) => [call.text.trim(), call.x]));
    expect((defBoldByText.get("سلام") ?? 0) > (defBoldByText.get("DEF") ?? 0)).toBe(true);
    expect((defBoldByText.get("DEF") ?? 0) > (defBoldByText.get("ABC") ?? 0)).toBe(true);

    const abcBoldMock = createMockCanvasContext();
    const abcBoldLayout = computeRenderTextLayout(
      abcBoldMock.ctx,
      defBoldText,
      400,
      120,
      ltrStyle,
      undefined,
      [{ start: 5, end: 8, style: { bold: true } }],
    );
    drawRenderedTextInRegion(abcBoldMock.ctx, [0, 0, 400, 120], abcBoldLayout, ltrStyle);
    const abcBoldByText = new Map(abcBoldMock.fillCalls.map((call) => [call.text.trim(), call.x]));
    expect((abcBoldByText.get("سلام") ?? 0) > (abcBoldByText.get("DEF") ?? 0)).toBe(true);
    expect((abcBoldByText.get("DEF") ?? 0) > (abcBoldByText.get("ABC") ?? 0)).toBe(true);

    const splitLtrMock = createMockCanvasContext();
    const splitLtrLayout = computeRenderTextLayout(
      splitLtrMock.ctx,
      defBoldText,
      400,
      120,
      ltrStyle,
      undefined,
      [
        { start: 5, end: 8, style: { bold: true } },
        { start: 9, end: 12, style: { italic: true } },
      ],
    );
    drawRenderedTextInRegion(splitLtrMock.ctx, [0, 0, 400, 120], splitLtrLayout, ltrStyle);
    const splitLtrByText = new Map(splitLtrMock.fillCalls.map((call) => [call.text.trim(), call.x]));
    expect((splitLtrByText.get("سلام") ?? 0) > (splitLtrByText.get("DEF") ?? 0)).toBe(true);
    expect((splitLtrByText.get("DEF") ?? 0) > (splitLtrByText.get("ABC") ?? 0)).toBe(true);
  });

  it("resolves paragraph direction independently across mixed multi-paragraph text", () => {
    const { ctx, fillCalls } = createMockCanvasContext();
    const style: RenderTextStyle = {
      ...DEFAULT_RENDER_STYLE,
      fontFamily: "Vazirmatn",
      fontSize: 20,
      minFontSize: 12,
      autoFontSize: false,
      outlineWidth: 0,
      textDirection: "auto",
    };
    const text = "Hello world!\nسلام دنیا!";
    const layout = computeRenderTextLayout(ctx, text, 300, 160, style);
    expect(layout.placements.map((placement) => placement.direction)).toEqual(["ltr", "rtl"]);

    drawRenderedTextInRegion(ctx, [0, 0, 300, 160], layout, style);
    expect(fillCalls.map((call) => [call.text, call.direction])).toEqual([
      ["Hello world!", "ltr"],
      ["سلام دنیا!", "rtl"],
    ]);

    const lineBoxes = resolveInlineEditorLineBoxes({
      text,
      bbox: [0, 0, 300, 160],
      layout,
      style,
    });
    expect(lineBoxes.map((box) => box.direction)).toEqual(["ltr", "rtl"]);
  });

  it("preserves whole Persian runs on text effects including glyph bounce", () => {
    const { ctx, fillCalls } = createMockCanvasContext();
    const style: RenderTextStyle = {
      ...DEFAULT_RENDER_STYLE,
      fontFamily: "Vazirmatn",
      fontSize: 24,
      textEffectPreset: "haha_bounce",
      textDirection: "auto",
    };
    drawLinesWithTextEffect({
      ctx,
      style,
      fontSize: 24,
      runs: [{ text: "سلام دنیا!", drawX: 150, lineY: 40, measuredWidth: 100 }],
      align: "center",
      baseline: "top",
      drawUnderline: false,
      underlineThickness: 2,
      lineHeight: 28,
      direction: "rtl",
    });

    const rtlBodyCalls = fillCalls.filter((call) => call.text === "سلام دنیا!");
    expect(rtlBodyCalls).toHaveLength(1);
    expect(fillCalls.every((call) => call.text === "سلام دنیا!")).toBe(true);
    expect(rtlBodyCalls.every((call) => call.direction === "rtl")).toBe(true);
    expect(ctx.direction).toBe("ltr");
  });

  it("maps inline editor layout, ZWNJ words, overrides, and RTL pointer offsets", () => {
    const { ctx } = createMockCanvasContext();
    const style: RenderTextStyle = {
      ...DEFAULT_RENDER_STYLE,
      fontFamily: "Vazirmatn",
      fontSize: 20,
      minFontSize: 12,
      autoFontSize: false,
      outlineWidth: 0,
      textDirection: "auto",
    };
    const text = "می‌خواهم بروم";
    const layout = computeRenderTextLayout(ctx, text, 300, 120, style);
    const frame = resolveInlineEditorLayoutFrame({
      bbox: [0, 0, 300, 120],
      layout,
      style,
      displayScale: 1,
    });
    expect(frame.direction).toBe("rtl");

    const forcedLtrFrame = resolveInlineEditorLayoutFrame({
      bbox: [0, 0, 300, 120],
      layout,
      style: { ...style, textDirection: "ltr" },
      displayScale: 1,
    });
    expect(forcedLtrFrame.direction).toBe("ltr");

    const zwnjRange = resolveInlineEditorWordRange(text, 3);
    expect(text.slice(zwnjRange.start, zwnjRange.end)).toBe("می‌خواهم");

    const lines = resolveInlineEditorLineBoxes({
      text,
      bbox: [0, 0, 300, 120],
      layout,
      style,
    });
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line?.direction).toBe("rtl");
    if (!line) return;

    const rightEdgeOffset = resolveInlineEditorOffsetFromPoint(
      lines,
      line.left + line.width,
      line.top + line.height / 2,
      text.length,
    );
    const leftEdgeOffset = resolveInlineEditorOffsetFromPoint(
      lines,
      line.left,
      line.top + line.height / 2,
      text.length,
    );
    expect(rightEdgeOffset).toBe(line.start);
    expect(leftEdgeOffset).toBe(line.end);

    const forcedRtlOnLatin = computeRenderTextLayout(
      ctx,
      "ABC",
      300,
      120,
      { ...style, textDirection: "rtl" },
    );
    expect(
      resolveInlineEditorLineBoxes({
        text: "ABC",
        bbox: [0, 0, 300, 120],
        layout: forcedRtlOnLatin,
        style: { ...style, textDirection: "rtl" },
      }),
    ).toEqual([]);

    for (const mixedSample of ["سلام KŌMA", "سلام 123", "سلام ۱۲۳"]) {
      const mixedLine = computeRenderTextLayout(
        ctx,
        mixedSample,
        300,
        120,
        style,
      );
      expect(
        resolveInlineEditorLineBoxes({
          text: mixedSample,
          bbox: [0, 0, 300, 120],
          layout: mixedLine,
          style,
        }),
      ).toEqual([]);
    }
  });

  it("registers Persian target language, Hy-MT3 fa support, and bundled Vazirmatn font", () => {
    expect(
      TARGET_LANGUAGE_OPTIONS.some(
        (opt) => opt.value === "fa" && opt.label === "aioStage.lang.fa",
      ),
    ).toBe(true);
    expect(BUNDLED_FONT_FAMILIES).toContain("Vazirmatn");

    const hyMt3 = SOTA_GGUF_TRANSLATION_MODELS_REGISTRY.find(
      (model) => model.id === "hy_mt3_1_8b",
    );
    expect(hyMt3?.targetLanguages).toContain("fa");
  });
});
