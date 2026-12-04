import {
  DEFAULT_IMGUR_CONFIG,
  normalizeImgurConfig,
  type ImgurConfig,
  type ImgurRateLimitStatus,
  type ImgurUploadItemInput,
  type ImgurUploadPayload,
  type ImgurUploadResult,
} from "../../../../packages/types/src/imgur";

import { desktopBridge } from "@/lib/desktop-bridge";
import { encodeBytesToBase64 } from "@/utils/base64";
import { runWithConcurrency } from "@/utils/concurrency";

const IMGUR_STORAGE_KEY = "koma-studio.imgur-config.v1";
const DEFAULT_PREPROCESS_CONCURRENCY = 4;
const DEFAULT_UPLOAD_CHUNK_SIZE = 2;
const MAX_UPLOAD_CHUNK_BYTES = 12 * 1024 * 1024;

const isBrowser = (): boolean => typeof window !== "undefined";

const toBase64Payload = async (blob: Blob): Promise<string> =>
  encodeBytesToBase64(new Uint8Array(await blob.arrayBuffer()));

const readBrowserConfig = (): ImgurConfig => {
  if (!isBrowser() || !window.localStorage) {
    return { ...DEFAULT_IMGUR_CONFIG };
  }

  try {
    const raw = window.localStorage.getItem(IMGUR_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_IMGUR_CONFIG };
    }
    return normalizeImgurConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_IMGUR_CONFIG };
  }
};

const writeBrowserConfig = (config: ImgurConfig): ImgurConfig => {
  const normalized = normalizeImgurConfig(config);
  if (isBrowser() && window.localStorage) {
    window.localStorage.setItem(IMGUR_STORAGE_KEY, JSON.stringify(normalized));
  }
  return normalized;
};

export const loadImgurConfig = async (): Promise<{
  config: ImgurConfig;
  secureStorage: boolean;
  rateLimit: ImgurRateLimitStatus;
}> => {
  const bridge = desktopBridge.desktop?.api?.imgur;
  if (bridge) {
    return bridge.loadConfig();
  }

  return {
    config: readBrowserConfig(),
    secureStorage: false,
    rateLimit: {
      limitPerHour: DEFAULT_IMGUR_CONFIG.rateLimitPerHour,
      usedThisHour: 0,
      remainingThisHour: DEFAULT_IMGUR_CONFIG.rateLimitPerHour,
      resetsAt: null,
    },
  };
};

export const saveImgurConfig = async (
  config: ImgurConfig,
): Promise<{
  config: ImgurConfig;
  secureStorage: boolean;
  rateLimit: ImgurRateLimitStatus;
}> => {
  const normalized = normalizeImgurConfig(config);
  const bridge = desktopBridge.desktop?.api?.imgur;
  if (bridge) {
    return bridge.saveConfig(normalized);
  }

  return {
    config: writeBrowserConfig(normalized),
    secureStorage: false,
    rateLimit: {
      limitPerHour: normalized.rateLimitPerHour,
      usedThisHour: 0,
      remainingThisHour: normalized.rateLimitPerHour,
      resetsAt: null,
    },
  };
};

export const preprocessImgurImageFile = async (file: File): Promise<ImgurUploadItemInput> => {
  const base64 = await toBase64Payload(file);
  return {
    id: crypto.randomUUID(),
    fileName: file.name,
    mimeType: file.type || "image/png",
    contentBase64: base64,
    altText: file.name.replace(/\.[^.]+$/u, ""),
    byteLength: file.size,
  };
};

export interface ImgurBatchOptions {
  readonly concurrency?: number;
  readonly onProgress?: (completed: number, total: number) => void;
}

export const preprocessImgurImageFiles = async (
  files: readonly File[],
  options?: ImgurBatchOptions,
): Promise<ImgurUploadItemInput[]> => {
  let completed = 0;
  return runWithConcurrency(
    files,
    options?.concurrency ?? DEFAULT_PREPROCESS_CONCURRENCY,
    async (file) => {
      const item = await preprocessImgurImageFile(file);
      completed += 1;
      options?.onProgress?.(completed, files.length);
      return item;
    },
  );
};

export interface ImgurUploadBatchOptions {
  readonly chunkSize?: number;
  readonly onProgress?: (completed: number, total: number) => void;
}

const partitionUploadItems = (
  items: readonly ImgurUploadItemInput[],
  maxItems: number,
  maxBytes: number,
): ImgurUploadItemInput[][] => {
  const chunks: ImgurUploadItemInput[][] = [];
  let current: ImgurUploadItemInput[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const itemBytes = item.byteLength || item.contentBase64.length;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentBytes + itemBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
};

export const uploadImgurImages = async (
  payload: ImgurUploadPayload,
  options?: ImgurUploadBatchOptions,
): Promise<{
  items: ImgurUploadResult[];
  rateLimit: ImgurRateLimitStatus;
}> => {
  const bridge = desktopBridge.desktop?.api?.imgur;
  if (!bridge) {
    throw new Error("Imgur upload is available only in the desktop app.");
  }

  const maxChunkItems = Math.max(1, options?.chunkSize ?? DEFAULT_UPLOAD_CHUNK_SIZE);
  const chunks = partitionUploadItems(payload.items, maxChunkItems, MAX_UPLOAD_CHUNK_BYTES);
  if (chunks.length <= 1) {
    const single = await bridge.uploadImages(payload);
    options?.onProgress?.(payload.items.length, payload.items.length);
    return single;
  }

  const aggregated: ImgurUploadResult[] = [];
  let latestRateLimit: ImgurRateLimitStatus = {
    limitPerHour: DEFAULT_IMGUR_CONFIG.rateLimitPerHour,
    usedThisHour: 0,
    remainingThisHour: DEFAULT_IMGUR_CONFIG.rateLimitPerHour,
    resetsAt: null,
  };
  let completed = 0;

  for (const chunk of chunks) {
    const result = await bridge.uploadImages({
      ...payload,
      items: chunk,
    });
    aggregated.push(...result.items);
    latestRateLimit = result.rateLimit;
    completed += chunk.length;
    options?.onProgress?.(completed, payload.items.length);
  }

  return {
    items: aggregated,
    rateLimit: latestRateLimit,
  };
};

export const buildImgurBulkOutput = (
  results: ImgurUploadResult[],
  asImageTag: boolean,
): string =>
  results
    .map((item) =>
      asImageTag
        ? `<img src="${item.directUrl}" alt="${item.altText.replace(/"/g, "&quot;")}" />`
        : item.directUrl,
    )
    .join("\n");
