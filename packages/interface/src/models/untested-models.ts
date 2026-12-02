export const UNTESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>([
  "got_ocr2",
  "qwen2_5_vl_3b",
  "glm_ocr_onnx",
  "paddleocr_vl_1_5",
  "paddleocr_vl_1_6",
  "qwen3_vl_4b",
  "paddleocr_vl_manga",
  "mangalmm",
  "rolmocr",
  "sakura_galtransl_7b_v3_7",
  "hy_mt3_7b",
  "hy_mt3_30b_a3b",
  "gemma4_e4b_mt",
  "gemma4_12b_mt",
  "gemma4_26b_a4b_mt",
  "qwen3_8b_mt",
  "eurollm_9b_2512",
  "hunyuan_mt_chimera_7b",
  "sakura_14b_qwen3",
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
  "koharu_text_sam_ts_l",
  "flux3_klein_sdcpp",
  "qwen_image_2_1_sdcpp",
  "qwen_controlnet_inpaint",
  "vntl_llama3_8b_v2",
  "nllb-200-3.3b",
  "rorem_sdcpp",
]);

export const TESTED_MODEL_KEYS: ReadonlySet<string> = new Set<string>([]);

export function isUntestedModel(key: string): boolean {
  return UNTESTED_MODEL_KEYS.has(key);
}
