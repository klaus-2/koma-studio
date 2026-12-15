import type { TypographyBounds, TypographyShape } from "../typography/types";
import type { RenderTextStyle } from "../typography/renderStyle";
import { getNativeTextEffectPreset } from "../typography/textEffects";
import {
  canBatchHorizontalLines,
  drawLinesWithTextEffect,
  type EffectLineRun,
} from "./renderText.effects";
import type {
  FillStyleSource,
  RenderTextLayout,
  RenderTextPlacementSegment,
} from "./renderText.types";
import {
  applyOpacityToColor,
  buildCanvasFont,
  normalizeOpacity,
  normalizeRotationAngle,
  normalizeShape,
  normalizeSkewAngle,
  normalizeTextPathMode,
  resolveCanvasFillStyle,
  resolveTextFillStyle,
} from "./renderText.core";
import {
  applyCanvasTextDirection,
  orderRtlStyledSegments,
  resolveTextDirection,
  splitTextByBidiRuns,
  type ResolvedCanvasTextDirection,
} from "./renderText.direction";
import {
  buildCubicBezierArcLengthLut,
  computeWarpOffset,
  sampleBezierAtDistance,
  type Point2D,
} from "./renderText.warp";

const parseRgbChannels = (cssColor: string): [number, number, number] | null => {
  const hex = cssColor.trim();
  const shortMatch = /^#([0-9a-f]{3})$/i.exec(hex);
  if (shortMatch?.[1]) {
    const [r, g, b] = Array.from(shortMatch[1]).map((ch) => Number.parseInt(ch + ch, 16));
    return [r ?? 0, g ?? 0, b ?? 0];
  }
  const longMatch = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(hex);
  if (longMatch?.[1]) {
    const raw = longMatch[1];
    return [
      Number.parseInt(raw.slice(0, 2), 16),
      Number.parseInt(raw.slice(2, 4), 16),
      Number.parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(hex);
  if (rgbMatch) {
    return [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
    ];
  }
  return null;
};

export const isLightRgbColor = (cssColor: string, threshold = 220): boolean => {
  const channels = parseRgbChannels(cssColor);
  if (!channels) return false;
  return channels[0] >= threshold && channels[1] >= threshold && channels[2] >= threshold;
};

export const resolveEffectiveOutline = (
  style: RenderTextStyle,
  fontSize: number,
): { width: number; color: string } => {
  const baseWidth = Math.max(0, style.outlineWidth || 0);
  if (
    baseWidth <= 0 &&
    style.autoLightTextStroke === true &&
    isLightRgbColor(style.color || "")
  ) {
    return {
      width: Math.max(1, Number((fontSize * 0.2).toFixed(2))),
      color: "#111111",
    };
  }
  return {
    width: baseWidth,
    color: style.outlineColor || "#ffffff",
  };
};

export const computeConcentricStrokeWidths = (
  maxStrokeWidth: number,
  fontSize: number,
): number[] => {
  if (!Number.isFinite(maxStrokeWidth) || maxStrokeWidth <= 0) return [];
  const step = Math.max(0.5, fontSize * 0.05);
  const widths: number[] = [];
  for (let w = maxStrokeWidth; w > 0.01; w -= step) {
    widths.push(Number(w.toFixed(3)));
  }
  if (widths.length === 0 || (widths[widths.length - 1] ?? 0) > 0.5) {
    widths.push(0.5);
  }
  return widths;
};

export const strokeTextConcentric = (
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxOutlineWidth: number,
  fontSize: number,
  concentricEnabled: boolean,
): void => {
  if (maxOutlineWidth <= 0) return;
  if (!concentricEnabled && maxOutlineWidth < 2) {
    ctx.lineWidth = maxOutlineWidth * 2;
    ctx.strokeText(text, x, y);
    return;
  }
  const widths = computeConcentricStrokeWidths(maxOutlineWidth, fontSize);
  for (const w of widths) {
    ctx.lineWidth = w * 2;
    ctx.strokeText(text, x, y);
  }
};

export const computeOpticalPunctuationShift = (
  ctx: CanvasRenderingContext2D,
  text: string,
  align: CanvasTextAlign,
): number => {
  if (!text) return 0;
  const metrics = ctx.measureText(text);
  const left = metrics.actualBoundingBoxLeft;
  const right = metrics.actualBoundingBoxRight;
  if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
  if (align === "center") {
    return (left - right) * 0.25;
  }
  return 0;
};

export const resolveInnerBoxOffset = (
  bbox: TypographyBounds,
  shape?: TypographyShape,
): TypographyBounds => {
  const [x1, y1, x2, y2] = bbox;
  const boxWidth = Math.max(1, x2 - x1);
  const boxHeight = Math.max(1, y2 - y1);
  const normalizedShape = normalizeShape(shape, boxWidth, boxHeight);
  if (!normalizedShape) {
    return [0, 0, boxWidth, boxHeight];
  }
  return normalizedShape.innerBox;
};

export const drawStyledSegment = (
  ctx: CanvasRenderingContext2D,
  segment: RenderTextPlacementSegment,
  x: number,
  y: number,
  localX1: number,
  localY1: number,
  boxWidth: number,
  boxHeight: number,
  align: CanvasTextAlign,
  baseline: CanvasTextBaseline,
  underlineThickness: number,
  drawUnderline: boolean,
  direction?: ResolvedCanvasTextDirection,
): void => {
  const style = segment.style;
  const resolvedDirection =
    direction ?? resolveTextDirection(segment.text, style.textDirection);
  const resolvedOutline = resolveEffectiveOutline(style, style.fontSize);
  const outlineWidth = resolvedOutline.width;
  const textOpacity = normalizeOpacity(style.opacity);
  const outlineOpacity = normalizeOpacity(style.outlineOpacity ?? 1);
  const shadowOpacity = normalizeOpacity(style.shadowOpacity ?? 1);
  const effectPreset = getNativeTextEffectPreset(style.textEffectPreset);
  if (effectPreset.id !== "none") {
    drawLinesWithTextEffect({
      ctx,
      style,
      fontSize: style.fontSize,
      runs: [
        {
          text: segment.text,
          drawX: x,
          lineY: y,
          measuredWidth: segment.measuredWidth,
        },
      ],
      align,
      baseline,
      drawUnderline,
      underlineThickness,
      lineHeight: style.fontSize,
      direction: resolvedDirection,
    });
    return;
  }

  const outlineColor = applyOpacityToColor(resolvedOutline.color, outlineOpacity);
  const shadowFillStyleSource: FillStyleSource = {
    color: style.shadowColor || "#000000",
    fillCssValue: style.shadowFillCssValue || style.shadowColor || "#000000",
    gradientEnabled: Boolean(style.shadowGradientEnabled),
    gradientStartColor: style.shadowGradientStartColor || style.shadowColor || "#000000",
    gradientEndColor: style.shadowGradientEndColor || style.shadowColor || "#000000",
    gradientAngle: style.shadowGradientAngle || 90,
  };

  ctx.save();
  if (style.blendMode) {
    ctx.globalCompositeOperation = style.blendMode;
  }
  ctx.font = buildCanvasFont(style, style.fontSize);
  applyCanvasTextDirection(ctx, resolvedDirection);
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.strokeStyle = outlineColor;
  ctx.lineWidth = Math.max(0, outlineWidth * 2);
  ctx.fillStyle = resolveTextFillStyle(ctx, style, localX1, localY1, boxWidth, boxHeight);

  const drawX =
    x +
    (style.opticalPunctuationAlign
      ? computeOpticalPunctuationShift(ctx, segment.text, align)
      : 0);

  if (style.glowMode === "outer" && (style.glowBlur ?? 0) > 0) {
    ctx.save();
    ctx.shadowColor = applyOpacityToColor(
      style.glowColor || "#ffffff",
      normalizeOpacity(style.glowOpacity ?? 0.8),
    );
    ctx.shadowBlur = Math.max(0, style.glowBlur ?? 0);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillText(segment.text, drawX, y);
    ctx.restore();
  }

  if (style.shadowEnabled) {
    const layers = style.shadowLayers?.length
      ? style.shadowLayers
      : [{
        fillCssValue: shadowFillStyleSource.fillCssValue || shadowFillStyleSource.color,
        opacity: shadowOpacity,
        blur: style.shadowBlur || 0,
        offsetX: style.shadowOffsetX || 0,
        offsetY: style.shadowOffsetY || 0,
      }];
    layers.forEach((layer) => {
      ctx.save();
      ctx.filter = layer.blur > 0 ? `blur(${layer.blur.toFixed(1)}px)` : "none";
      ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity));
      ctx.fillStyle = resolveCanvasFillStyle(
        ctx,
        {
          color: shadowFillStyleSource.color,
          fillCssValue: layer.fillCssValue,
          gradientEnabled: /gradient\(/i.test(layer.fillCssValue),
          gradientStartColor: shadowFillStyleSource.gradientStartColor,
          gradientEndColor: shadowFillStyleSource.gradientEndColor,
          gradientAngle: shadowFillStyleSource.gradientAngle,
        },
        localX1,
        localY1,
        boxWidth,
        boxHeight,
      );
      ctx.fillText(segment.text, drawX + layer.offsetX * 1.35, y + layer.offsetY * 1.35);
      ctx.restore();
    });
    ctx.filter = "none";
  }

  if (outlineWidth > 0 && style.strokeAlignment !== "inside") {
    ctx.globalAlpha = 1;
    strokeTextConcentric(
      ctx,
      segment.text,
      drawX,
      y,
      outlineWidth,
      style.fontSize,
      Boolean(style.concentricFillHoles),
    );
  }
  ctx.globalAlpha = textOpacity;
  ctx.fillText(segment.text, drawX, y);
  if (outlineWidth > 0 && style.strokeAlignment === "inside") {
    ctx.save();
    ctx.globalAlpha = outlineOpacity;
    ctx.lineWidth = Math.max(0.5, outlineWidth);
    ctx.strokeText(segment.text, drawX, y);
    ctx.restore();
  }

  if (style.innerShadowEnabled) {
    ctx.save();
    ctx.globalAlpha = 0.45;
    ctx.fillStyle = style.innerShadowColor || "#000000";
    ctx.filter = (style.innerShadowBlur ?? 0) > 0
      ? `blur(${(style.innerShadowBlur ?? 0).toFixed(1)}px)`
      : "none";
    ctx.fillText(
      segment.text,
      drawX + (style.innerShadowOffsetX ?? 1),
      y + (style.innerShadowOffsetY ?? 1),
    );
    ctx.restore();
  }

  if (drawUnderline && style.underline && segment.text.trim().length > 0) {
    let underlineStartX = x;
    if (align === "center") {
      underlineStartX -= segment.measuredWidth / 2;
    } else if (align === "right") {
      underlineStartX -= segment.measuredWidth;
    }
    const underlineY = y + style.fontSize - Math.max(1, Math.round(style.fontSize * 0.16));
    ctx.fillRect(underlineStartX, underlineY, segment.measuredWidth, underlineThickness);
  }
  ctx.restore();
};

export const drawRenderedTextInRegion = (
  ctx: CanvasRenderingContext2D,
  bbox: TypographyBounds,
  layout: RenderTextLayout,
  style: RenderTextStyle,
  shape?: TypographyShape,
): void => {
  const [x1, y1, x2, y2] = bbox;
  const boxWidth = Math.max(1, x2 - x1);
  const boxHeight = Math.max(1, y2 - y1);
  const outlineWidth = Math.max(0, style.outlineWidth || 0);
  const rotation = normalizeRotationAngle(style.rotation || 0);
  const hasRotation = Math.abs(rotation) > 0.001;
  const skewX = normalizeSkewAngle(style.skewX || 0);
  const skewY = normalizeSkewAngle(style.skewY || 0);
  const hasSkew = Math.abs(skewX) > 0.001 || Math.abs(skewY) > 0.001;
  const textOpacity = normalizeOpacity(style.opacity);
  const outlineOpacity = normalizeOpacity(style.outlineOpacity ?? 1);
  const shadowOpacity = normalizeOpacity(style.shadowOpacity ?? 1);
  const shadowEnabled = Boolean(style.shadowEnabled);
  const shadowBlur = Math.max(0, style.shadowBlur || 0);
  const shadowOffsetX = Number.isFinite(style.shadowOffsetX) ? style.shadowOffsetX : 0;
  const shadowOffsetY = Number.isFinite(style.shadowOffsetY) ? style.shadowOffsetY : 0;
  const shadowColor = applyOpacityToColor(style.shadowColor || "#000000", shadowOpacity);
  const shadowFillStyleSource: FillStyleSource = {
    color: style.shadowColor || "#000000",
    fillCssValue: style.shadowFillCssValue || style.shadowColor || "#000000",
    gradientEnabled: Boolean(style.shadowGradientEnabled),
    gradientStartColor: style.shadowGradientStartColor || style.shadowColor || "#000000",
    gradientEndColor: style.shadowGradientEndColor || style.shadowColor || "#000000",
    gradientAngle: style.shadowGradientAngle || 90,
  };
  const outlineColor = applyOpacityToColor(style.outlineColor || "#ffffff", outlineOpacity);
  const effectPreset = getNativeTextEffectPreset(style.textEffectPreset);
  const innerBox = resolveInnerBoxOffset(bbox, shape);
  const resolvedDirection = resolveTextDirection(
    layout.wrappedText,
    style.textDirection,
  );

  ctx.save();
  if (hasRotation || hasSkew) {
    ctx.translate(x1 + (boxWidth / 2), y1 + (boxHeight / 2));
    if (hasRotation) {
      ctx.rotate((rotation * Math.PI) / 180);
    }
    if (hasSkew) {
      ctx.transform(
        1,
        Math.tan((skewY * Math.PI) / 180),
        Math.tan((skewX * Math.PI) / 180),
        1,
        0,
        0,
      );
    }
  }
  ctx.font = buildCanvasFont(style, layout.fontSize);
  applyCanvasTextDirection(ctx, resolvedDirection);
  ctx.textBaseline = "top";
  ctx.strokeStyle = outlineColor;
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.lineWidth = Math.max(0, outlineWidth * 2);
  ctx.globalAlpha = 1;

  ctx.shadowColor = "rgba(0, 0, 0, 0)";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  const localX1 = hasRotation || hasSkew ? -(boxWidth / 2) : x1;
  const localY1 = hasRotation || hasSkew ? -(boxHeight / 2) : y1;
  const lineThickness = Math.max(1, Math.round(layout.fontSize * 0.075));
  ctx.fillStyle = resolveTextFillStyle(ctx, style, localX1, localY1, boxWidth, boxHeight);
  const hasStyledSegments = layout.placements.some(
    (placement) => (placement.segments?.length ?? 0) > 0,
  );

  if (normalizeTextPathMode(style.textPathMode) === "bezier") {
    const pts = style.bezierPathPoints;
    const p0: Point2D = pts?.[0] ?? [localX1, localY1 + boxHeight * 0.65];
    const p1: Point2D = pts?.[1] ?? [localX1 + boxWidth * 0.33, localY1 + boxHeight * 0.25];
    const p2: Point2D = pts?.[2] ?? [localX1 + boxWidth * 0.66, localY1 + boxHeight * 0.25];
    const p3: Point2D = pts?.[3] ?? [localX1 + boxWidth, localY1 + boxHeight * 0.65];
    const lut = buildCubicBezierArcLengthLut(p0, p1, p2, p3, 100);
    const totalLen = lut[lut.length - 1]?.distance ?? 1;
    const glyphs = Array.from(layout.wrappedText || " ").map((glyph) => ({
      text: glyph,
      style,
      measuredWidth: ctx.measureText(glyph).width,
    }));
    const textTotal = glyphs.reduce((acc, g) => acc + g.measuredWidth, 0);
    let cursor = Math.max(0, (totalLen - textTotal) / 2);
    for (const seg of glyphs) {
      const sample = sampleBezierAtDistance(lut, cursor + seg.measuredWidth / 2);
      ctx.save();
      ctx.translate(sample.x, sample.y);
      ctx.rotate(sample.angle);
      drawStyledSegment(
        ctx,
        seg,
        0,
        0,
        localX1,
        localY1,
        boxWidth,
        boxHeight,
        "center",
        "middle",
        lineThickness,
        false,
      );
      ctx.restore();
      cursor += seg.measuredWidth;
    }
    ctx.restore();
    return;
  }

  if (normalizeTextPathMode(style.textPathMode) === "circular") {
    const normalizedShape = normalizeShape(shape, boxWidth, boxHeight);
    const circularInnerBox = normalizedShape?.innerBox ?? [0, 0, boxWidth, boxHeight];
    const innerWidth = Math.max(1, circularInnerBox[2] - circularInnerBox[0] - (outlineWidth * 2));
    const innerHeight = Math.max(1, circularInnerBox[3] - circularInnerBox[1] - (outlineWidth * 2));
    const radius = (Math.min(innerWidth, innerHeight) / 2) * Math.min(Math.max(style.circularRadiusScale || 0.78, 0.2), 1.2);
    const centerX = localX1 + circularInnerBox[0] + (innerWidth / 2) + outlineWidth;
    const centerY = localY1 + circularInnerBox[1] + (innerHeight / 2) + outlineWidth;
    const text = layout.wrappedText || " ";
    const glyphSegments = hasStyledSegments
      ? (layout.placements[0]?.segments ?? [])
      : Array.from(text).map((glyph) => ({
        text: glyph,
        style,
        measuredWidth:
          ctx.measureText(glyph).width
          + layout.fontSize * 0.08 * Math.min(Math.max(style.circularLetterSpacing || 1, 0.5), 2.5),
      }));
    const totalArc = glyphSegments.reduce((sum, segment) => sum + segment.measuredWidth, 0);
    let angle = ((style.circularStartAngle || -90) * Math.PI) / 180 - (totalArc / Math.max(1, radius)) / 2;

    for (let index = 0; index < glyphSegments.length; index += 1) {
      const segment = glyphSegments[index];
      if (!segment) continue;
      const glyphAngle = segment.measuredWidth / Math.max(1, radius);
      const charAngle = angle + glyphAngle / 2;
      const drawX = centerX + Math.cos(charAngle) * radius;
      const drawY = centerY + Math.sin(charAngle) * radius;

      ctx.save();
      ctx.translate(drawX, drawY);
      ctx.rotate(charAngle + Math.PI / 2);
      drawStyledSegment(
        ctx,
        segment,
        0,
        0,
        localX1,
        localY1,
        boxWidth,
        boxHeight,
        "center",
        "middle",
        lineThickness,
        false,
      );
      ctx.restore();
      angle += glyphAngle;
    }

    ctx.restore();
    return;
  }

  if (style.textOrientation === "vertical") {
    const drawTop = localY1 + Math.max(0, (boxHeight - layout.textHeight) / 2) + outlineWidth;
    const horizontalOffset =
      style.alignment === "center"
        ? Math.max(0, (boxWidth - layout.textWidth) / 2)
        : (style.alignment === "right" ? Math.max(0, boxWidth - layout.textWidth) : 0);
    const drawLeft = localX1 + horizontalOffset + outlineWidth;
    const columns = layout.lines.length > 0 ? layout.lines : [""];
    const contentWidth = Math.max(1, layout.textWidth - (outlineWidth * 2));
    const columnAdvance = contentWidth / Math.max(1, columns.length);
    ctx.textAlign = "center";

    for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
      const glyphs = hasStyledSegments
        ? (layout.placements[columnIndex]?.segments ?? [])
        : Array.from(columns[columnIndex] ?? "").map((glyph) => ({
          text: glyph,
          style,
          measuredWidth: ctx.measureText(glyph || " ").width,
        }));
      const drawX = hasStyledSegments
        ? drawLeft + (layout.placements[columnIndex]?.x ?? 0)
        : drawLeft + (columnIndex * columnAdvance) + (columnAdvance / 2);
      for (let rowIndex = 0; rowIndex < glyphs.length; rowIndex += 1) {
        const segment = glyphs[rowIndex];
        if (!segment) continue;
        if (!segment.text) continue;
        const drawY = drawTop + (rowIndex * layout.lineHeight);
        drawStyledSegment(
          ctx,
          segment,
          drawX,
          drawY,
          localX1,
          localY1,
          boxWidth,
          boxHeight,
          "center",
          "top",
          lineThickness,
          false,
        );
      }
    }

    ctx.restore();
    return;
  }

  if (style.alignment === "center") {
    ctx.textAlign = "center";
  } else if (style.alignment === "right") {
    ctx.textAlign = "right";
  } else {
    ctx.textAlign = "left";
  }

  const availableHeight = Math.max(1, innerBox[3] - innerBox[1]);
  const verticalGap = Math.max(0, availableHeight - layout.textHeight);
  const drawTop = localY1 + innerBox[1] + Math.max(0, verticalGap / 2);

  const buildHorizontalRuns = (): EffectLineRun[] =>
    layout.placements.map((placement) => {
      const lineY = drawTop + placement.y;
      let drawX = localX1 + placement.x;
      if (style.alignment === "center") {
        drawX = localX1 + placement.x + placement.availableWidth / 2;
      } else if (style.alignment === "right") {
        drawX = localX1 + placement.x + placement.availableWidth;
      }
      return {
        text: placement.text,
        drawX,
        lineY,
        measuredWidth: placement.measuredWidth,
      };
    });

  if (hasStyledSegments && !canBatchHorizontalLines(layout, style)) {
    for (let index = 0; index < layout.placements.length; index += 1) {
      const placement = layout.placements[index];
      if (!placement) continue;
      const lineY = drawTop + placement.y;
      const segments = placement.segments ?? [];
      const lineDirection = placement.direction ?? resolvedDirection;
      if (lineDirection === "rtl") {
        let cursorX = localX1 + placement.x + placement.measuredWidth;
        if (style.alignment === "center") {
          cursorX =
            localX1
            + placement.x
            + placement.availableWidth / 2
            + placement.measuredWidth / 2;
        } else if (style.alignment === "right") {
          cursorX = localX1 + placement.x + placement.availableWidth;
        }
        const directedSegments =
          segments.length <= 1
            ? segments.map((segment) => ({
                ...segment,
                runDirection: lineDirection,
              }))
            : segments.flatMap((segment) => {
                const runs = splitTextByBidiRuns(segment.text, "rtl");
                if (runs.length <= 1) {
                  const runDirection: ResolvedCanvasTextDirection =
                    runs[0]?.direction ?? "rtl";
                  return [
                    {
                      ...segment,
                      runDirection,
                    },
                  ];
                }
                ctx.save();
                ctx.font = buildCanvasFont(segment.style, segment.style.fontSize);
                const pieces = runs.map((run) => {
                  applyCanvasTextDirection(ctx, run.direction);
                  return {
                    text: run.text,
                    style: segment.style,
                    measuredWidth: ctx.measureText(run.text).width,
                    runDirection: run.direction,
                  };
                });
                ctx.restore();
                return pieces;
              });
        orderRtlStyledSegments(directedSegments).forEach((segment) => {
          drawStyledSegment(
            ctx,
            segment,
            cursorX,
            lineY,
            localX1,
            localY1,
            boxWidth,
            boxHeight,
            "right",
            "top",
            lineThickness,
            true,
            segment.runDirection,
          );
          cursorX -= segment.measuredWidth;
        });
      } else {
        let cursorX = localX1 + placement.x;
        if (style.alignment === "center") {
          cursorX += placement.availableWidth / 2 - placement.measuredWidth / 2;
        } else if (style.alignment === "right") {
          cursorX += placement.availableWidth - placement.measuredWidth;
        }
        segments.forEach((segment) => {
          drawStyledSegment(
            ctx,
            segment,
            cursorX,
            lineY,
            localX1,
            localY1,
            boxWidth,
            boxHeight,
            "left",
            "top",
            lineThickness,
            true,
            "ltr",
          );
          cursorX += segment.measuredWidth;
        });
      }
    }
    ctx.restore();
    return;
  }

  if (effectPreset.id !== "none") {
    drawLinesWithTextEffect({
      ctx,
      style,
      fontSize: layout.fontSize,
      runs: buildHorizontalRuns(),
      align: ctx.textAlign,
      baseline: "top",
      drawUnderline: Boolean(style.underline),
      underlineThickness: lineThickness,
      lineHeight: layout.lineHeight,
      direction: resolvedDirection,
    });
    ctx.restore();
    return;
  }

  const drawManualShadowLayers = (
    layers: Array<{ fillCssValue: string; opacity: number; blur: number; offsetX: number; offsetY: number }>,
  ) => {
    ctx.save();
    ctx.strokeStyle = "rgba(0, 0, 0, 0)";
    ctx.lineWidth = 0;
    ctx.shadowColor = "rgba(0, 0, 0, 0)";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    for (const layer of layers) {
      ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity));
      ctx.filter = layer.blur > 0 ? `blur(${layer.blur.toFixed(1)}px)` : "none";
      ctx.fillStyle = resolveCanvasFillStyle(
        ctx,
        {
          color: shadowFillStyleSource.color,
          fillCssValue: layer.fillCssValue,
          gradientEnabled: /gradient\(/i.test(layer.fillCssValue),
          gradientStartColor: shadowFillStyleSource.gradientStartColor,
          gradientEndColor: shadowFillStyleSource.gradientEndColor,
          gradientAngle: shadowFillStyleSource.gradientAngle,
        },
        localX1,
        localY1,
        boxWidth,
        boxHeight,
      );
      for (let index = 0; index < layout.placements.length; index += 1) {
        const placement = layout.placements[index];
        if (!placement) continue;
        applyCanvasTextDirection(ctx, placement.direction ?? resolvedDirection);
        const lineY = drawTop + placement.y + layer.offsetY;
        let drawX = localX1 + placement.x + layer.offsetX;
        if (style.alignment === "center") {
          drawX = localX1 + placement.x + (placement.availableWidth / 2) + layer.offsetX;
        } else if (style.alignment === "right") {
          drawX = localX1 + placement.x + placement.availableWidth + layer.offsetX;
        }
        ctx.fillText(placement.text, drawX, lineY);
      }
    }
    ctx.restore();
    ctx.fillStyle = resolveTextFillStyle(ctx, style, localX1, localY1, boxWidth, boxHeight);
    ctx.globalAlpha = 1;
    ctx.filter = "none";
  };

  if (shadowEnabled) {
    const styleShadowLayers = style.shadowLayers?.length
      ? style.shadowLayers
      : [
        {
          fillCssValue: shadowFillStyleSource.fillCssValue || shadowColor,
          opacity: shadowOpacity,
          blur: shadowBlur,
          offsetX: shadowOffsetX,
          offsetY: shadowOffsetY,
        },
      ];
    drawManualShadowLayers(styleShadowLayers.map((layer) => ({
      ...layer,
      offsetX: layer.offsetX * 1.35,
      offsetY: layer.offsetY * 1.35,
    })));
  }

  for (let index = 0; index < layout.placements.length; index += 1) {
    const placement = layout.placements[index];
    if (!placement) continue;
    applyCanvasTextDirection(ctx, placement.direction ?? resolvedDirection);
    const lineY = drawTop + placement.y;
    let drawX = localX1 + placement.x;
    if (style.alignment === "center") {
      drawX = localX1 + placement.x + (placement.availableWidth / 2);
    } else if (style.alignment === "right") {
      drawX = localX1 + placement.x + placement.availableWidth;
    }
    if (style.warpMode && style.warpMode !== "none" && (style.warpAmount ?? 0) !== 0) {
      const glyphs = Array.from(placement.text);
      const totalW = Math.max(1, placement.measuredWidth);
      let cursor =
        style.alignment === "center"
          ? drawX - totalW / 2
          : style.alignment === "right"
            ? drawX - totalW
            : drawX;
      for (const ch of glyphs) {
        const w = ctx.measureText(ch).width;
        const normX = (cursor + w / 2 - (drawX - (style.alignment === "center" ? totalW / 2 : 0))) / totalW;
        const warp = computeWarpOffset(normX, style.warpMode, style.warpAmount ?? 0, style.warpFrequency ?? 1);
        ctx.save();
        ctx.translate(cursor + w / 2, lineY + warp.dy);
        ctx.rotate(warp.angle);
        ctx.textAlign = "center";
        if (outlineWidth > 0) {
          ctx.globalAlpha = 1;
          strokeTextConcentric(ctx, ch, 0, 0, outlineWidth, layout.fontSize, Boolean(style.concentricFillHoles));
        }
        ctx.globalAlpha = textOpacity;
        ctx.fillText(ch, 0, 0);
        ctx.restore();
        cursor += w;
      }
      continue;
    }
    if (outlineWidth > 0) {
      ctx.globalAlpha = 1;
      strokeTextConcentric(
        ctx,
        placement.text,
        drawX,
        lineY,
        outlineWidth,
        layout.fontSize,
        Boolean(style.concentricFillHoles),
      );
    }
    ctx.globalAlpha = textOpacity;
    ctx.fillText(placement.text, drawX, lineY);

    if (style.underline && placement.text.trim().length > 0) {
      const underlineY = lineY + layout.lineHeight - Math.max(1, Math.round(layout.fontSize * 0.16));
      let underlineStartX = drawX;
      if (style.alignment === "center") {
        underlineStartX -= placement.measuredWidth / 2;
      } else if (style.alignment === "right") {
        underlineStartX -= placement.measuredWidth;
      }
      ctx.globalAlpha = textOpacity;
      ctx.fillRect(underlineStartX, underlineY, placement.measuredWidth, lineThickness);
    }
  }

  ctx.restore();
};
