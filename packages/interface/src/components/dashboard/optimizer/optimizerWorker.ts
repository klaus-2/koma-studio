import {
  applyOptimizerFilterChain,
  detectBorderCrop,
  detectMonochromeImageData,
  grayscalePixels,
} from "./optimizerFilters";

type RawOutputFormat = "png" | "jpeg" | "webp";

interface OptimizationWorkerJob {
  id: string;
  sourceBuffer: ArrayBuffer;
  sourceMimeType: string;
  outputFormat: RawOutputFormat;
  quality: number;
  resizeEnabled: boolean;
  maxWidth: number;
  maxHeight: number;
  trimBorders: boolean;
  trimTolerance: number;
  sharpen: boolean;
  sharpenStrength: number;
  grayscale: boolean;
  autoLevels: boolean;
  brightness: number;
  contrast: number;
  noiseReduction: boolean;
  noiseReductionStrength: number;
  rotation: 0 | 90 | 180 | 270;
  autoBwColor?: boolean;
}

const getMimeType = (format: RawOutputFormat): "image/png" | "image/jpeg" | "image/webp" => {
  if (format === "jpeg") return "image/jpeg";
  if (format === "webp") return "image/webp";
  return "image/png";
};

/** Rotate canvas by degrees (90, 180, 270). Returns new dimensions. */
const applyRotation = (
  context: OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  degrees: 0 | 90 | 180 | 270,
): { canvas: OffscreenCanvas; width: number; height: number } => {
  if (degrees === 0) {
    return { canvas: context.canvas as OffscreenCanvas, width, height };
  }
  const swapped = degrees === 90 || degrees === 270;
  const newW = swapped ? height : width;
  const newH = swapped ? width : height;
  const rotCanvas = new OffscreenCanvas(newW, newH);
  const rotCtx = rotCanvas.getContext("2d");
  if (!rotCtx) {
    throw new Error("Rotation canvas 2D is unavailable in the optimizer.");
  }
  rotCtx.translate(newW / 2, newH / 2);
  rotCtx.rotate((degrees * Math.PI) / 180);
  rotCtx.drawImage(context.canvas as OffscreenCanvas, -width / 2, -height / 2);
  return { canvas: rotCanvas, width: newW, height: newH };
};

self.onmessage = async (event: MessageEvent<OptimizationWorkerJob>) => {
  const job = event.data;
  let activeStage = "decode";
  try {
    const blob = new Blob([job.sourceBuffer], { type: job.sourceMimeType || "image/png" });
    const bitmap = await createImageBitmap(blob);
    const srcWidth = bitmap.width;
    const srcHeight = bitmap.height;
    let stage: OffscreenCanvas;
    let stageContext: OffscreenCanvasRenderingContext2D | null;
    try {
      stage = new OffscreenCanvas(srcWidth, srcHeight);
      stageContext = stage.getContext("2d", { willReadFrequently: true });
      if (!stageContext) {
        throw new Error("Canvas 2D is unavailable in the optimizer.");
      }
      stageContext.drawImage(bitmap, 0, 0);
    } finally {
      bitmap.close();
    }

    activeStage = "trimBorders";
    const crop = job.trimBorders
      ? detectBorderCrop(
          stageContext.getImageData(0, 0, srcWidth, srcHeight).data,
          srcWidth,
          srcHeight,
          job.trimTolerance,
        )
      : { x: 0, y: 0, width: srcWidth, height: srcHeight };

    activeStage = "resize";
    let targetWidth = crop.width;
    let targetHeight = crop.height;
    if (job.resizeEnabled) {
      const ratio = Math.min(1, job.maxWidth / Math.max(1, crop.width), job.maxHeight / Math.max(1, crop.height));
      targetWidth = Math.max(1, Math.round(crop.width * ratio));
      targetHeight = Math.max(1, Math.round(crop.height * ratio));
    }

    const outputCanvas = new OffscreenCanvas(targetWidth, targetHeight);
    const outputContext = outputCanvas.getContext("2d", { willReadFrequently: true });
    if (!outputContext) {
      throw new Error("Final canvas is unavailable in the optimizer.");
    }
    outputContext.drawImage(
      stage,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      targetWidth,
      targetHeight,
    );

    activeStage = "filters";
    applyOptimizerFilterChain(outputContext, targetWidth, targetHeight, job);

    activeStage = "rotation";
    const rotated = applyRotation(outputContext, targetWidth, targetHeight, job.rotation);
    const finalWidth = rotated.width;
    const finalHeight = rotated.height;

    let resolvedFormat: RawOutputFormat = job.outputFormat;
    if (job.autoBwColor) {
      const rotCtx = rotated.canvas.getContext("2d", { willReadFrequently: true });
      if (rotCtx) {
        const imgData = rotCtx.getImageData(0, 0, finalWidth, finalHeight);
        if (detectMonochromeImageData(imgData.data, finalWidth, finalHeight)) {
          grayscalePixels(imgData.data);
          rotCtx.putImageData(imgData, 0, 0);
          resolvedFormat = "png";
        } else {
          resolvedFormat = job.outputFormat === "png" ? "webp" : job.outputFormat;
        }
      }
    }

    activeStage = "encode";
    const outputBlob = await rotated.canvas.convertToBlob({
      type: getMimeType(resolvedFormat),
      quality: resolvedFormat === "png" ? undefined : job.quality,
    });

    self.postMessage({
      id: job.id,
      ok: true,
      blob: outputBlob,
      width: finalWidth,
      height: finalHeight,
      resolvedFormat,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Optimizer worker failed.";
    self.postMessage({
      id: job.id,
      ok: false,
      error: `[${activeStage}] ${detail}`,
    });
  }
};
