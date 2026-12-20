import type { AioStageKey } from "../types/aioModelPresets";
import type {
  AioLocalModelStage,
  ModelBenchmarkScope,
  ModelQualityEvidence,
  ModelQualityRating,
} from "./types";

const ALL_PRIMARY_LANGS: readonly string[] = [
  "de",
  "en",
  "es",
  "id",
  "ja",
  "ko",
  "pt-br",
  "ru",
  "zh-tw",
];

function toBenchmarkScope(
  stage: AioLocalModelStage | AioStageKey | undefined,
): ModelBenchmarkScope | undefined {
  switch (stage) {
    case "detectText":
    case "recognizeText":
    case "translation":
    case "segmentText":
    case "cleanImage":
      return stage;
    case "getTranslations":
      return "translation";
    default:
      return undefined;
  }
}

/**
 * Single source of truth for Item 19 benchmark ratings (ratings.csv SHA-256
 * 321563c40023d0dce9e9b1730d8ec9258a55c24edab975bd02af2f886372af62, incl.
 * Item 18 commit 624da844 post-F1/F2/F3/F4/F6/F7 reconciliation).
 *
 * UI-catalog keys only; backend-only entries live in BACKEND_ONLY_BENCHMARK_RATINGS.
 */
export const BENCHMARK_MODEL_RATINGS: Readonly<Record<string, ModelQualityEvidence>> = {
  // Detect Text (ui_default, post-F2 for split_detector_cpu & font_rtdetr_v2)
  font_rtdetr_v2: {
    state: "measured",
    stage: "detectText",
    rating: "ok",
    score: 0.7798,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_gpu",
    reviewStatus: "verified",
  },
  pp_doclayout_v3: {
    state: "measured",
    stage: "detectText",
    rating: "bad",
    score: 0.6273,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_gpu",
    reviewStatus: "verified",
  },
  koharu_layout_highres: {
    state: "measured",
    stage: "detectText",
    rating: "bad",
    score: 0.5968,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_gpu",
    reviewStatus: "verified",
  },
  split_detector_cpu: {
    state: "measured",
    stage: "detectText",
    rating: "bad",
    score: 0.4956,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_cpu",
    reviewStatus: "verified",
  },
  comic_text_detector: {
    state: "measured",
    stage: "detectText",
    rating: "bad",
    score: 0.4621,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_gpu",
    reviewStatus: "verified",
  },
  ysgyolo_obb: {
    state: "measured",
    stage: "detectText",
    rating: "bad",
    score: 0.1248,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_gpu",
    reviewStatus: "verified",
  },
  yolo_bubble: {
    state: "measured",
    stage: "detectText",
    rating: "bad",
    score: 0.1115,
    coveredPages: 32,
    failedPages: 10,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "ui_default_gpu",
    reviewStatus: "verified",
    caveat: "10/32 tall strips crashed HTTP 500 (SliceParams bug)",
  },

  // Recognize Text (manual_hint_gpu for leaves/osd, manual_auto_gpu for hibi_global post-F1)
  hayai_ocr_v2_7: {
    state: "measured",
    stage: "recognizeText",
    rating: "ok",
    score: 0.8481,
    coveredPages: 4,
    coveredLanguages: ["ja"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  manga_ocr_charspot: {
    state: "measured",
    stage: "recognizeText",
    rating: "ok",
    score: 0.8093,
    coveredPages: 4,
    coveredLanguages: ["ja"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  paddleocr_latin_v5: {
    state: "measured",
    stage: "recognizeText",
    rating: "ok",
    score: 0.7768,
    coveredPages: 13,
    coveredLanguages: ["de", "es", "id", "pt-br"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  baberu_ocr_v1_2: {
    state: "measured",
    stage: "recognizeText",
    rating: "ok",
    score: 0.7466,
    coveredPages: 16,
    coveredLanguages: ["en", "ja", "zh-tw"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  pororo: {
    state: "measured",
    stage: "recognizeText",
    rating: "ok",
    score: 0.7216,
    coveredPages: 1,
    coveredLanguages: ["ko"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  manga_ocr: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.6449,
    coveredPages: 4,
    coveredLanguages: ["ja"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  paddleocr_ch_v5: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.5499,
    coveredPages: 4,
    coveredLanguages: ["zh-tw"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  ppocr_v6_medium: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.5073,
    coveredPages: 12,
    coveredLanguages: ["en", "zh-tw"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  paddleocr_en_v5: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.4695,
    coveredPages: 8,
    coveredLanguages: ["en"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  hibi_global: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.4344,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "manual_auto_gpu",
    reviewStatus: "verified",
  },
  osd_script_router: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.4269,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  manga_ocr_mobile: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.2706,
    coveredPages: 4,
    coveredLanguages: ["ja"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  paddleocr: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.1243,
    coveredPages: 2,
    coveredLanguages: ["ru"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  meiki_ocr: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.0871,
    coveredPages: 4,
    coveredLanguages: ["ja"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  easyocr: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.0528,
    coveredPages: 9,
    coveredLanguages: ["en", "ko"],
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  paddleocr_vl_manga: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  got_ocr2: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  qwen2_5_vl_3b: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  mangalmm: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  rolmocr: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  glm_ocr_onnx: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  paddleocr_vl_1_5: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  paddleocr_vl_1_6: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  qwen3_vl_4b: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  ppocr_v6_manga: {
    state: "untested",
    stage: "recognizeText",
    reason: "weights not installed (absent)",
    reviewStatus: "verified",
  },
  hunyuan_ocr_1_5_gguf: {
    state: "untested",
    stage: "recognizeText",
    reason: "0/32 measured in persistent sidecar (KV-cache crash on crop #2); 12/12 isolated single-region probe ok",
    reviewStatus: "verified",
  },
  hibi_ocr_space: {
    state: "untested",
    stage: "recognizeText",
    reason: "remote provider excluded in offline benchmark",
    reviewStatus: "not_applicable",
  },
  hibi_google_lens: {
    state: "untested",
    stage: "recognizeText",
    reason: "remote provider excluded in offline benchmark",
    reviewStatus: "not_applicable",
  },

  // Translation (group_primary; agent semantic review pending human approval)
  index_translate_9b: {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.6418,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "group_primary",
    reviewStatus: "pending_human_review",
    caveat: "0.7144 (ok) on group_en_control; 0.6902 on all_to_en",
  },
  hy_mt3_1_8b: {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.6117,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "group_primary",
    reviewStatus: "pending_human_review",
    caveat: "0.7305 (ok) on ->en control",
  },
  lfm2_350m_enjp_mt: {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.4577,
    coveredPages: 12,
    coveredLanguages: ["en", "ja"],
    profile: "group_primary",
    reviewStatus: "pending_human_review",
  },
  m2m100_1_2b_ct2: {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.4183,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "group_primary",
    reviewStatus: "pending_human_review",
  },
  sugoi_v4_ja_en_ct2: {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.4146,
    coveredPages: 4,
    coveredLanguages: ["ja"],
    profile: "group_primary",
    reviewStatus: "pending_human_review",
  },
  "nllb-200-1.3b-int8-ct2": {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.3135,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "group_primary",
    reviewStatus: "pending_human_review",
  },
  "nllb-200-600m-int8": {
    state: "measured",
    stage: "translation",
    rating: "bad",
    score: 0.2768,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "group_primary",
    reviewStatus: "pending_human_review",
  },
  google_translate: {
    state: "untested",
    stage: "translation",
    reason: "external remote service excluded in offline benchmark",
    reviewStatus: "not_applicable",
  },
  microsoft_translator: {
    state: "untested",
    stage: "translation",
    reason: "remote provider unconfigured (offline)",
    reviewStatus: "not_applicable",
  },
  deepl_translate: {
    state: "untested",
    stage: "translation",
    reason: "remote provider unconfigured (offline)",
    reviewStatus: "not_applicable",
  },
  libretranslate: {
    state: "untested",
    stage: "translation",
    reason: "remote provider unconfigured (offline)",
    reviewStatus: "not_applicable",
  },
  vntl_llama3_8b_v2: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  sakura_galtransl_7b_v3_7: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  sakura_1_5b_qwen2_5_v1_0: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  hunyuan_7b_mt_v1_0: {
    state: "untested",
    stage: "translation",
    reason: "F3 commit 624da844 cleared empties (0/248); post-fix semantic review pending",
    reviewStatus: "unreviewed",
  },
  hy_mt3_7b: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  hy_mt3_30b_a3b: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  gemma4_e4b_mt: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  gemma4_12b_mt: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  gemma4_26b_a4b_mt: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  qwen3_8b_mt: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  eurollm_9b_2512: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  translategemma_4b: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  hunyuan_mt_chimera_7b: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  galtransl_v4_4b: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  sakura_14b_qwen3: {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  "opus-mt-ja-en": {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  "opus-mt-zh-en": {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  "nllb-200-3.3b": {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },
  "nllb-200-1.3b": {
    state: "untested",
    stage: "translation",
    reason: "weights not installed (absent)",
    reviewStatus: "not_applicable",
  },

  // Segment Text (Dice 32p)
  baka_content_cc: {
    state: "measured",
    stage: "segmentText",
    rating: "ok",
    score: 0.7892,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "cpu_m0",
    reviewStatus: "verified",
  },
  ctd_text_seg: {
    state: "measured",
    stage: "segmentText",
    rating: "ok",
    score: 0.7051,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "gpu",
    reviewStatus: "verified",
  },
  comic_text_mask: {
    state: "measured",
    stage: "segmentText",
    rating: "bad",
    score: 0.5963,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "gpu",
    reviewStatus: "verified",
  },
  sam2_text: {
    state: "measured",
    stage: "segmentText",
    rating: "bad",
    score: 0.4637,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "gpu",
    reviewStatus: "verified",
  },
  koharu_text_sam_ts_l: {
    state: "untested",
    stage: "segmentText",
    reason: "missing model.safetensors (0 ONNX runs; heuristic fallback does not prove neural execution)",
    reviewStatus: "verified",
  },

  // Clean Image (individual non-solid 29p; crop3 except lama_large_onnx original)
  migan_onnx: {
    state: "measured",
    stage: "cleanImage",
    rating: "good",
    score: 0.8634,
    coveredPages: 29,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "crop3_gpu",
    reviewStatus: "verified",
  },
  lama_manga: {
    state: "measured",
    stage: "cleanImage",
    rating: "good",
    score: 0.8604,
    coveredPages: 29,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "crop3_gpu",
    reviewStatus: "verified",
  },
  lama_fp32: {
    state: "measured",
    stage: "cleanImage",
    rating: "good",
    score: 0.8565,
    coveredPages: 29,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "crop3_cpu",
    reviewStatus: "verified",
  },
  aot: {
    state: "measured",
    stage: "cleanImage",
    rating: "good",
    score: 0.8553,
    coveredPages: 29,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "crop3_gpu",
    reviewStatus: "verified",
  },
  lama_large_onnx: {
    state: "measured",
    stage: "cleanImage",
    rating: "good",
    score: 0.8551,
    coveredPages: 29,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "original_gpu",
    reviewStatus: "verified",
  },
  opencv_lama: {
    state: "untested",
    stage: "cleanImage",
    reason: "DequantizeLinear ORT 1.18.1 CPU error at onnx::Conv_20204_quantized_node (87 errors, 9 solid_fill)",
    reviewStatus: "verified",
  },
  lama_manga_int8: {
    state: "untested",
    stage: "cleanImage",
    reason: "missing lama-manga_int8.onnx; substituted by lama_manga on 29/32 pages",
    reviewStatus: "verified",
  },
};

/** Backend-only keys absent from UI registries/stage options (excluded from UNTESTED_MODEL_KEYS). */
export const BACKEND_ONLY_BENCHMARK_RATINGS: Readonly<Record<string, ModelQualityEvidence>> = {
  auto: {
    state: "measured",
    stage: "recognizeText",
    rating: "bad",
    score: 0.6467,
    coveredPages: 32,
    coveredLanguages: ALL_PRIMARY_LANGS,
    profile: "manual_hint_gpu",
    reviewStatus: "verified",
  },
  craft: {
    state: "untested",
    stage: "detectText",
    reason: "unimplemented backend-only placeholder (builder=None)",
    reviewStatus: "verified",
  },
};

/** Preserved untested list for non-benchmarked stages (imageEdit). */
export const OTHER_STAGE_UNTESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>([
  "sdxl_instruct_pix2pix",
  "flux2_klein_4b_gguf_q4",
  "flux2_klein_4b_gguf_q8",
  "flux2_klein_4b",
  "longcat_image_edit_turbo",
  "qwen_image_edit_2511_gguf_q2",
  "qwen_image_edit_2511_gguf_q4",
  "qwen_image_edit_2511",
  "firered_image_edit_1_1_gguf_q3",
  "firered_image_edit_1_1",
  "flux3_klein_sdcpp",
  "qwen_image_2_1_sdcpp",
  "qwen_controlnet_inpaint",
  "rorem_sdcpp",
]);

export const TESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>(
  Object.entries(BENCHMARK_MODEL_RATINGS)
    .filter(([, evidence]) => evidence.state === "measured")
    .map(([key]) => key),
);

export const UNTESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>([
  ...Object.entries(BENCHMARK_MODEL_RATINGS)
    .filter(([, evidence]) => evidence.state === "untested")
    .map(([key]) => key),
  ...OTHER_STAGE_UNTESTED_MODEL_KEYS,
]);

export type ModelQualityLabelKey =
  | "modelCard.quality.excellent"
  | "modelCard.quality.good"
  | "modelCard.quality.ok"
  | "modelCard.quality.bad";

export type ModelQualityTooltipKey =
  | "modelCard.quality.tooltip"
  | "modelCard.quality.tooltipPendingReview"
  | "modelCard.quality.tooltipWithFailures";

export const QUALITY_LABEL_KEYS: Readonly<Record<ModelQualityRating, ModelQualityLabelKey>> = {
  excellent: "modelCard.quality.excellent",
  good: "modelCard.quality.good",
  ok: "modelCard.quality.ok",
  bad: "modelCard.quality.bad",
};

export interface ModelQualityBadgeInfo {
  readonly kind: "measured" | "untested";
  readonly rating?: ModelQualityRating;
  readonly labelKey: ModelQualityLabelKey | "modelCard.badge.untested";
  readonly score?: number;
  readonly coveredPages?: number;
  readonly failedPages?: number;
  readonly reviewStatus?: ModelQualityEvidence["reviewStatus"];
  readonly tooltipKey?: ModelQualityTooltipKey;
  readonly reason?: string;
}

export function formatModelQualityTooltip(
  badge: ModelQualityBadgeInfo,
  label: string,
  translate: (
    key: ModelQualityTooltipKey,
    vars: { label: string; score: string; pages: number; failed?: number },
  ) => string,
): string {
  if (
    badge.kind === "measured" &&
    badge.tooltipKey &&
    badge.score !== undefined &&
    badge.coveredPages !== undefined
  ) {
    return translate(badge.tooltipKey, {
      label,
      score: badge.score.toFixed(2),
      pages: badge.coveredPages,
      ...(badge.failedPages !== undefined && badge.failedPages > 0
        ? { failed: badge.failedPages }
        : {}),
    });
  }
  return label;
}

export function getModelQualityEvidence(
  key: string,
  stage?: AioLocalModelStage | AioStageKey,
): ModelQualityEvidence | null {
  const scope = toBenchmarkScope(stage);
  const direct = Object.hasOwn(BENCHMARK_MODEL_RATINGS, key)
    ? BENCHMARK_MODEL_RATINGS[key]
    : Object.hasOwn(BACKEND_ONLY_BENCHMARK_RATINGS, key)
      ? BACKEND_ONLY_BENCHMARK_RATINGS[key]
      : undefined;
  if (direct) {
    if (scope && direct.stage && direct.stage !== scope) {
      return {
        state: "untested",
        stage: scope,
        reason: "no benchmark evidence for this stage",
      };
    }
    return direct;
  }
  if (OTHER_STAGE_UNTESTED_MODEL_KEYS.has(key)) {
    return {
      state: "untested",
      reason: "not benchmarked in local suite",
    };
  }
  if (scope) {
    return {
      state: "untested",
      stage: scope,
      reason: "no benchmark evidence for this model yet",
    };
  }
  return null;
}

export function getModelQualityBadge(
  key: string,
  options?: {
    readonly stage?: AioLocalModelStage | AioStageKey;
    readonly downloadOnly?: boolean;
    readonly extension?: boolean;
  },
): ModelQualityBadgeInfo | null {
  if (options?.extension) return null;
  if (options?.downloadOnly) {
    const ev = getModelQualityEvidence(key, options.stage);
    return {
      kind: "untested",
      labelKey: "modelCard.badge.untested",
      reason: ev?.state === "untested" ? ev.reason : "download-only model without runnable local benchmark",
    };
  }

  const evidence = getModelQualityEvidence(key, options?.stage);
  if (!evidence) return null;
  if (evidence.state === "untested") {
    return {
      kind: "untested",
      labelKey: "modelCard.badge.untested",
      reason: evidence.reason,
      ...(evidence.reviewStatus ? { reviewStatus: evidence.reviewStatus } : {}),
    };
  }
  const failedPages =
    evidence.failedPages !== undefined && evidence.failedPages > 0
      ? evidence.failedPages
      : undefined;
  return {
    kind: "measured",
    rating: evidence.rating,
    labelKey: QUALITY_LABEL_KEYS[evidence.rating],
    score: evidence.score,
    coveredPages: evidence.coveredPages,
    ...(failedPages !== undefined ? { failedPages } : {}),
    reviewStatus: evidence.reviewStatus,
    tooltipKey:
      evidence.reviewStatus === "pending_human_review"
        ? "modelCard.quality.tooltipPendingReview"
        : failedPages !== undefined
          ? "modelCard.quality.tooltipWithFailures"
          : "modelCard.quality.tooltip",
  };
}

export function isUntestedModel(
  key: string,
  stage?: AioLocalModelStage | AioStageKey,
): boolean {
  const evidence = getModelQualityEvidence(key, stage);
  return evidence?.state === "untested";
}
