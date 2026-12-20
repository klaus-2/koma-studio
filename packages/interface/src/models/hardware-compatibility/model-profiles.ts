import type { TranslationModel } from '../types';
import type { MemoryProfile, ModelHardwareProfile } from './types';

interface ProfileSeed {
  params: number;

  vram: number;

  tier: number;
  bits?: number;
  active?: number;
}

const seed = (params: number, vram: number, tier: number, bits?: number, active?: number): ProfileSeed => ({
  params,
  vram,
  tier,
  ...(bits !== undefined ? { bits } : {}),
  ...(active !== undefined ? { active } : {}),
});

const MODEL_SEEDS: Readonly<Record<string, ProfileSeed>> = {
  sakura_14b_qwen3: seed(14, 12, 9, 4),
  gemma4_12b_mt: seed(12, 10, 9, 4),
  gemma4_26b_a4b_mt: seed(26, 8, 9, 4, 4),
  hy_mt3_30b_a3b: seed(30, 8, 9.5, 4, 3),
  vntl_llama3_8b_v2: seed(8, 10, 8, 8),
  eurollm_9b_2512: seed(9, 8, 8.5, 4),
  index_translate_9b: seed(9.2, 8, 9.0, 4),
  qwen3_8b_mt: seed(8, 6, 7.5, 4),
  hy_mt3_7b: seed(7, 6, 7.8, 4),
  hunyuan_7b_mt_v1_0: seed(7, 6, 7.5, 4),
  hunyuan_mt_chimera_7b: seed(7, 6, 7.5, 4),
  sakura_galtransl_7b_v3_7: seed(7, 6, 7.2, 4),
  gemma4_e4b_mt: seed(8, 8, 7.5, 4),
  translategemma_4b: seed(4, 6, 7.2, 4),
  galtransl_v4_4b: seed(4, 4, 7.2, 5),
  'nllb-200-3.3b': seed(3.3, 16, 6.0),
  hy_mt3_1_8b: seed(1.8, 1.8, 8.8, 4),
  sakura_1_5b_qwen2_5_v1_0: seed(1.5, 1.6, 6.8, 5),
  'nllb-200-1.3b': seed(1.3, 6, 5.5),
  'nllb-200-1.3b-int8-ct2': seed(1.3, 1.8, 3.8, 8),
  m2m100_1_2b_ct2: seed(1.2, 2.8, 4.8),
  sugoi_v4_ja_en_ct2: seed(0.3, 1.4, 4.4),
  'nllb-200-600m-int8': seed(0.6, 1, 3.5),
  lfm2_350m_enjp_mt: seed(0.35, 0.6, 4.6, 4),
  'opus-mt-ja-en': seed(0.08, 0.6, 5.5),
  'opus-mt-zh-en': seed(0.08, 0.6, 5.5),
  font_rtdetr_v2: seed(0, 0.8, 9.4),
  koharu_layout_highres: seed(0, 1.2, 5.2),
  pp_doclayout_v3: seed(0, 0.9, 5.4),
  comic_text_detector: seed(0, 0.6, 4.6),
  yolo_bubble: seed(0, 0.4, 3.0),
  ysgyolo_obb: seed(0, 0.4, 3.2),
  split_detector_cpu: seed(0, 0.3, 4.8),
  style_classifier_8head: seed(0, 0.3, 6),
  qwen3_vl_4b: seed(4, 12, 7.5, 16),
  mangalmm: seed(7, 14, 7.5, 16),
  rolmocr: seed(7, 14, 7.2, 16),
  paddleocr_vl_manga: seed(0.9, 10, 7.4, 16),
  paddleocr_vl_1_6: seed(0.9, 8, 7.4, 16),
  qwen2_5_vl_3b: seed(3, 8, 7.2, 16),
  glm_ocr_onnx: seed(0.9, 8, 7.2, 16),
  got_ocr2: seed(0.6, 8, 7.0, 16),
  paddleocr_vl_1_5: seed(0.9, 8, 7.0, 16),
  hayai_ocr_v2_7: seed(0.3, 6, 9.4, 16),
  hunyuan_ocr_1_5_gguf: seed(1, 2, 2.0, 4),
  baberu_ocr_v1_2: seed(0, 0.7, 9.1),
  manga_ocr: seed(0, 1.1, 5.6),
  meiki_ocr: seed(0, 0.4, 3.0),
  ppocr_v6_manga: seed(0, 0.4, 5.2),
  ppocr_v6_medium: seed(0, 0.5, 4.8),
  manga_ocr_mobile: seed(0, 0.4, 3.8),
  manga_ocr_charspot: seed(0, 0.4, 8.6),
  paddleocr: seed(0, 0.35, 3.2),
  paddleocr_latin_v5: seed(0, 0.35, 9.0),
  paddleocr_ch_v5: seed(0, 0.35, 5.0),
  paddleocr_en_v5: seed(0, 0.35, 4.6),
  pororo: seed(0, 0.6, 8.4),
  easyocr: seed(0, 0.6, 3.0),
  osd_script_router: seed(0, 0.25, 5.8),
  koharu_text_sam_ts_l: seed(0.3, 6, 2.0),
  ctd_text_seg: seed(0, 0.6, 9.2),
  comic_text_mask: seed(0, 0.5, 5.4),
  sam2_text: seed(0, 0.6, 4.6),
  baka_content_cc: seed(0, 0.4, 7.6),
  lama_large_onnx: seed(0, 1.4, 8.7),
  lama_manga: seed(0, 1.1, 9.4),
  lama_fp32: seed(0, 1.1, 8.7),
  lama_manga_int8: seed(0, 0.6, 2.0),
  opencv_lama: seed(0, 0.6, 2.0),
  migan_onnx: seed(0, 0.4, 9.2),
  aot: seed(0, 0.4, 8.5),
  qwen_image_edit_2511: seed(20, 24, 9.5, 16),
  firered_image_edit_1_1: seed(20, 24, 9.3, 16),
  longcat_image_edit_turbo: seed(6, 16, 9, 16),
  qwen_image_edit_2511_gguf_q4: seed(20, 12, 9.2, 4),
  flux2_klein_4b: seed(4, 12, 9, 16),
  qwen_controlnet_inpaint: seed(20, 12, 8.5, 16),
  flux2_klein_4b_gguf_q8: seed(4, 8, 8.8, 8),
  flux2_klein_4b_gguf_q4: seed(4, 8, 8.6, 4),
  qwen_image_edit_2511_gguf_q2: seed(20, 8, 8.2, 2),
  firered_image_edit_1_1_gguf_q3: seed(20, 8, 8.1, 3),
  flux3_klein_sdcpp: seed(4, 6, 8.4, 4),
  qwen_image_2_1_sdcpp: seed(20, 6, 8.3, 4),
  rorem_sdcpp: seed(4, 6, 8, 4),
  flux2_klein_4b_gguf_q2: seed(4, 4, 8.2, 2),
  sdxl_instruct_pix2pix: seed(3.5, 8, 7.2, 16),
  hq_edit: seed(1, 4, 7, 16),
  magicbrush_lcm: seed(1, 4, 6.8, 16),
  instruct_pix2pix: seed(1, 4, 6.5, 16),
  real_cugan_se_2x: seed(0, 0.5, 8.8),
  clear_reality_v1_4x: seed(0, 0.5, 8.8),
  waifu2x_swin_unet_art_scan_2x: seed(0, 0.6, 8.5),
  waifu2x_swin_unet_art_scan_4x: seed(0, 0.7, 8.3),
  waifu2x_swin_unet_art_2x: seed(0, 0.5, 8),
  anime_sharp_v4_2x: seed(0, 0.7, 8.2),
  scunet_denoise_1x: seed(0, 0.9, 8),
  '4xnomos2_hq_mosr': seed(0, 0.6, 7.8),
  '4xspankendata': seed(0, 0.4, 7.6),
  realesrgan_x4plus: seed(0, 1, 7.5),
  '4xhfa2kludvaeswinir_light': seed(0, 1, 7.4),
  '2x_hfa2kcompact': seed(0, 0.5, 7),
  '2x_digitalfilm_superultracompact': seed(0, 0.5, 7),
  '2x_anifilm_compact': seed(0, 0.5, 7),
  '2xnomosuni_span_multijpg_ldl': seed(0, 0.5, 7),
};

const AUTOREGRESSIVE_FAMILIES: ReadonlySet<string> = new Set([
  'gguf',
  'transformers',
  'ctranslate2',
  'transformers_vlm',
  'transformers_vlm_paddleocr_manga',
]);

const MIN_QUALITY_TIER = 5;

export function parseSizeToGb(text: string | undefined): number | null {
  if (!text) return null;
  const match = text.trim().match(/^([\d.]+)\s*(KB|MB|GB|TB)\b/i);
  if (!match?.[1] || !match[2]) return null;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value)) return null;
  switch (match[2].toUpperCase()) {
    case 'KB':
      return value / 1024 ** 2;
    case 'MB':
      return value / 1024;
    case 'TB':
      return value * 1024;
    default:
      return value;
  }
}

export function parseRequirementGb(text: string | undefined): number {
  if (!text) return 0;
  const match = text.trim().match(/^([\d.]+)/);
  const value = match?.[1] ? Number.parseFloat(match[1]) : 0;
  return Number.isFinite(value) ? value : 0;
}

function inferMemoryProfile(model: TranslationModel): MemoryProfile {
  if (model.stage === 'imageEdit') return 'diffusion';
  if (model.runtimeFamily && AUTOREGRESSIVE_FAMILIES.has(model.runtimeFamily)) return 'autoregressive';
  return 'vision';
}

function buildProfile(model: TranslationModel): ModelHardwareProfile {
  const curated = MODEL_SEEDS[model.id];
  const ramMinGB = parseRequirementGb(model.requirements.ramMin);
  const requiresGpu = model.requirements.gpu;
  const memoryProfile = inferMemoryProfile(model);
  const parsedFileGb = parseSizeToGb(model.fileSize);
  const fileGb = parsedFileGb ?? 0.2;
  const declaredFloor = model.minVramGb ?? parseRequirementGb(model.requirements.vramMin);

  if (curated) {
    const vramNeededGB = Math.max(curated.vram, declaredFloor);
    const weightSizeGB =
      parsedFileGb !== null ? Math.max(0.25, Math.round(parsedFileGb * 100) / 100) : vramNeededGB;
    const residentModelGB = Math.max(
      vramNeededGB,
      parsedFileGb !== null ? Math.round(parsedFileGb * 10) / 10 : vramNeededGB,
    );
    return {
      vramNeededGB,
      weightSizeGB,
      residentModelGB,
      ramMinGB,
      requiresGpu,
      paramsBillions: curated.params,
      ...(curated.active !== undefined ? { activeParamsBillions: curated.active } : {}),
      memoryProfile,
      qualityTier: curated.tier,
      ...(curated.bits !== undefined ? { quantBits: curated.bits } : {}),
    };
  }

  const vramNeededGB = requiresGpu
    ? Math.max(declaredFloor, Math.round(fileGb * 1.2 * 10) / 10)
    : Math.max(Math.round(fileGb * 1.5 * 10) / 10, 0.3);
  const weightSizeGB =
    parsedFileGb !== null ? Math.max(0.25, Math.round(parsedFileGb * 100) / 100) : vramNeededGB;
  const residentModelGB = Math.max(
    vramNeededGB,
    parsedFileGb !== null ? Math.round(parsedFileGb * 10) / 10 : vramNeededGB,
  );
  return {
    vramNeededGB,
    weightSizeGB,
    residentModelGB,
    ramMinGB,
    requiresGpu,
    paramsBillions: memoryProfile === 'autoregressive' ? Math.round((fileGb / 0.6) * 10) / 10 : 0,
    memoryProfile,
    qualityTier: MIN_QUALITY_TIER,
  };
}

export function getModelHardwareProfile(model: TranslationModel): ModelHardwareProfile {
  return buildProfile(model);
}

export function hasCuratedProfile(modelId: string): boolean {
  return modelId in MODEL_SEEDS;
}
