const MAX_RETRY_ATTEMPTS = 3;
const MODEL_JOB_POLL_INTERVAL_MS = 200;
const PARTIAL_FILE_NAME = "download.partial";
const MANIFEST_FILE_NAME = "manifest.json";
const EASYOCR_MODEL_ID = "easyocr";
const PORORO_MODEL_ID = "pororo";
const MANGA_OCR_MODEL_ID = "manga_ocr";
const PADDLE_OCR_MODEL_ID = "paddleocr";
const PADDLE_OCR_EN_MODEL_ID = "paddleocr_en_v5";
const PADDLE_OCR_LATIN_MODEL_ID = "paddleocr_latin_v5";
const PADDLE_OCR_CH_MODEL_ID = "paddleocr_ch_v5";
const MEIKI_OCR_MODEL_ID = "meiki_ocr";
const PADDLE_OCR_VL_MANGA_MODEL_ID = "paddleocr_vl_manga";
const GOT_OCR2_MODEL_ID = "got_ocr2";
const QWEN2_5_VL_3B_MODEL_ID = "qwen2_5_vl_3b";
const MANGALMM_MODEL_ID = "mangalmm";
const ROLMOCR_MODEL_ID = "rolmocr";
const GLM_OCR_ONNX_MODEL_ID = "glm_ocr_onnx";
const SUGOI_MODEL_ID = "sugoi_v4_ja_en_ct2";
const M2M100_MODEL_ID = "m2m100_1_2b_ct2";
const INPAINT_AOT_MODEL_ID = "aot";
const INPAINT_LAMA_MODEL_ID = "lama_manga";
const INPAINT_OPENCV_LAMA_MODEL_ID = "opencv_lama";
const INPAINT_LAMA_FP32_MODEL_ID = "lama_fp32";
const SEGMENT_BAKA_MODEL_ID = "baka_content_cc";
const FONT_RTDETR_MODEL_ID = "font_rtdetr_v2";
const FONT_RTDETR_FILE_NAME = "detector.onnx";
const ENHANCE_MODEL_FILE_NAME = "model.onnx";
const EASYOCR_DETECTION_FILE = "craft_mlt_25k.pth";
const EASYOCR_BUCKET_SPECS: Array<{
  bucket: string;
  recognitionFile: string;
  languages: string[];
}> = [
  { bucket: "en", recognitionFile: "english_g2.pth", languages: ["en"] },
  { bucket: "ko", recognitionFile: "korean_g2.pth", languages: ["ko"] },
  { bucket: "ja", recognitionFile: "japanese_g2.pth", languages: ["ja"] },
  { bucket: "ch_sim", recognitionFile: "chinese_sim.pth", languages: ["zh", "zh-cn"] },
  { bucket: "ch_tra", recognitionFile: "chinese.pth", languages: ["zh-tw"] },
  { bucket: "ru", recognitionFile: "cyrillic_g2.pth", languages: ["ru"] },
  { bucket: "latin", recognitionFile: "latin_g2.pth", languages: ["fr", "de", "nl", "es", "it", "pt", "tr", "pl", "vi", "id", "hu"] },
  { bucket: "th", recognitionFile: "thai_g1.pth", languages: ["th"] },
  { bucket: "ar", recognitionFile: "arabic_g1.pth", languages: ["ar"] },
];
const BACKEND_MANAGED_MODEL_IDS = new Set<string>([
  EASYOCR_MODEL_ID,
  PORORO_MODEL_ID,
  MANGA_OCR_MODEL_ID,
  PADDLE_OCR_MODEL_ID,
  PADDLE_OCR_EN_MODEL_ID,
  PADDLE_OCR_LATIN_MODEL_ID,
  PADDLE_OCR_CH_MODEL_ID,
  MEIKI_OCR_MODEL_ID,
  PADDLE_OCR_VL_MANGA_MODEL_ID,
  GOT_OCR2_MODEL_ID,
  QWEN2_5_VL_3B_MODEL_ID,
  MANGALMM_MODEL_ID,
  ROLMOCR_MODEL_ID,
  GLM_OCR_ONNX_MODEL_ID,
  "waifu2x_swin_unet_art_scan_2x",
  "waifu2x_swin_unet_art_scan_4x",
  "waifu2x_swin_unet_art_2x",
  SUGOI_MODEL_ID,
  M2M100_MODEL_ID,
  "opus-mt-ja-en",
  "opus-mt-zh-en",
  "nllb-200-3.3b",
  "nllb-200-600m-int8",
  "nllb-200-1.3b",
  "nllb-200-1.3b-int8-ct2",
  "vntl_llama3_8b_v2",
  "lfm2_350m_enjp_mt",
  "sakura_galtransl_7b_v3_7",
  "sakura_1_5b_qwen2_5_v1_0",
  "hunyuan_7b_mt_v1_0",
  INPAINT_AOT_MODEL_ID,
  INPAINT_LAMA_MODEL_ID,
  INPAINT_OPENCV_LAMA_MODEL_ID,
  INPAINT_LAMA_FP32_MODEL_ID,
  SEGMENT_BAKA_MODEL_ID,
  "ctd_text_seg",
  "comic_text_mask",
  "comic_text_detector",
  "yolo_bubble",
  FONT_RTDETR_MODEL_ID,
  "pp_doclayout_v3",
  "paddleocr_vl_1_5",
  "instruct_pix2pix",
  "sdxl_instruct_pix2pix",
  "flux2_klein_4b_gguf_q4",
  "flux2_klein_4b",
  "longcat_image_edit_turbo",
  "qwen_image_edit_2511_gguf_q4",
  "qwen_image_edit_2511",
  "firered_image_edit_1_1",
  "magicbrush_lcm",
  "hq_edit",
  "flux2_klein_4b_gguf_q2",
  "flux2_klein_4b_gguf_q8",
  "qwen_image_edit_2511_gguf_q2",
  "firered_image_edit_1_1_gguf_q3",
  "hy_mt3_1_8b",
  "hy_mt3_7b",
  "hy_mt3_30b_a3b",
  "gemma4_e4b_mt",
  "gemma4_12b_mt",
  "gemma4_26b_a4b_mt",
  "qwen3_8b_mt",
  "eurollm_9b_2512",
  "translategemma_4b",
  "hunyuan_mt_chimera_7b",
  "galtransl_v4_4b",
  "sakura_14b_qwen3",
  "osd_script_router",
  "hayai_ocr_v2_7",
  "baberu_ocr_v1_2",
  "ppocr_v6_manga",
  "ppocr_v6_medium",
  "paddleocr_vl_1_6",
  "hunyuan_ocr_1_5_gguf",
  "qwen3_vl_4b",
  "manga_ocr_mobile",
  "manga_ocr_charspot",
  "real_cugan_se_2x",
  "clear_reality_v1_4x",
  "anime_sharp_v4_2x",
  "scunet_denoise_1x",
  "koharu_layout_highres",
  "split_detector_cpu",
  "ysgyolo_obb",
  "style_classifier_8head",
  "koharu_text_sam_ts_l",
  "sam2_text",
  "lama_large_onnx",
  "lama_manga_int8",
  "migan_onnx",
  "rorem_sdcpp",
  "flux3_klein_sdcpp",
  "qwen_image_2_1_sdcpp",
  "qwen_controlnet_inpaint",
]);

export {
  BACKEND_MANAGED_MODEL_IDS,
  EASYOCR_BUCKET_SPECS,
  EASYOCR_DETECTION_FILE,
  EASYOCR_MODEL_ID,
  ENHANCE_MODEL_FILE_NAME,
  FONT_RTDETR_FILE_NAME,
  FONT_RTDETR_MODEL_ID,
  GLM_OCR_ONNX_MODEL_ID,
  GOT_OCR2_MODEL_ID,
  INPAINT_AOT_MODEL_ID,
  INPAINT_LAMA_FP32_MODEL_ID,
  INPAINT_LAMA_MODEL_ID,
  INPAINT_OPENCV_LAMA_MODEL_ID,
  M2M100_MODEL_ID,
  MANGA_OCR_MODEL_ID,
  MANIFEST_FILE_NAME,
  MANGALMM_MODEL_ID,
  MAX_RETRY_ATTEMPTS,
  MEIKI_OCR_MODEL_ID,
  MODEL_JOB_POLL_INTERVAL_MS,
  PADDLE_OCR_CH_MODEL_ID,
  PADDLE_OCR_EN_MODEL_ID,
  PADDLE_OCR_LATIN_MODEL_ID,
  PADDLE_OCR_MODEL_ID,
  PADDLE_OCR_VL_MANGA_MODEL_ID,
  PARTIAL_FILE_NAME,
  PORORO_MODEL_ID,
  QWEN2_5_VL_3B_MODEL_ID,
  ROLMOCR_MODEL_ID,
  SEGMENT_BAKA_MODEL_ID,
  SUGOI_MODEL_ID,
};
