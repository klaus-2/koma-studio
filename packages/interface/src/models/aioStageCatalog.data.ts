import {
  getModelRuntimeSupport,
  normalizeLanguage,
  TRANSLATION_MODELS_REGISTRY,
} from '@/models/translation-models-registry';
import { EASYOCR_LANGUAGES } from '@/models/translation-text-model-registry-data';
import { LOCAL_IMAGE_EDIT_SPECS, QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';
import type {
  AioLanguageOption,
  AioStageOptionMap,
} from '@/models/aioStageCatalog.types';

const DOWNLOAD_ONLY_USE_CASE =
  'Download only — no local runtime yet; not selectable in AIO.';

const LANGUAGE_OPTIONS = [
  { value: 'af', label: 'aioStage.lang.af' },
  { value: 'am', label: 'aioStage.lang.am' },
  { value: 'ar', label: 'aioStage.lang.ar' },
  { value: 'ast', label: 'aioStage.lang.ast' },
  { value: 'az', label: 'aioStage.lang.az' },
  { value: 'ba', label: 'aioStage.lang.ba' },
  { value: 'be', label: 'aioStage.lang.be' },
  { value: 'bg', label: 'aioStage.lang.bg' },
  { value: 'bn', label: 'aioStage.lang.bn' },
  { value: 'bo', label: 'aioStage.lang.bo' },
  { value: 'br', label: 'aioStage.lang.br' },
  { value: 'bs', label: 'aioStage.lang.bs' },
  { value: 'ca', label: 'aioStage.lang.ca' },
  { value: 'ceb', label: 'aioStage.lang.ceb' },
  { value: 'cs', label: 'aioStage.lang.cs' },
  { value: 'cy', label: 'aioStage.lang.cy' },
  { value: 'da', label: 'aioStage.lang.da' },
  { value: 'de', label: 'aioStage.lang.de' },
  { value: 'el', label: 'aioStage.lang.el' },
  { value: 'en', label: 'aioStage.lang.en' },
  { value: 'es', label: 'aioStage.lang.es' },
  { value: 'et', label: 'aioStage.lang.et' },
  { value: 'fa', label: 'aioStage.lang.fa' },
  { value: 'ff', label: 'aioStage.lang.ff' },
  { value: 'fi', label: 'aioStage.lang.fi' },
  { value: 'fr', label: 'aioStage.lang.fr' },
  { value: 'fy', label: 'aioStage.lang.fy' },
  { value: 'ga', label: 'aioStage.lang.ga' },
  { value: 'gd', label: 'aioStage.lang.gd' },
  { value: 'gl', label: 'aioStage.lang.gl' },
  { value: 'gu', label: 'aioStage.lang.gu' },
  { value: 'ha', label: 'aioStage.lang.ha' },
  { value: 'he', label: 'aioStage.lang.he' },
  { value: 'hi', label: 'aioStage.lang.hi' },
  { value: 'hr', label: 'aioStage.lang.hr' },
  { value: 'ht', label: 'aioStage.lang.ht' },
  { value: 'hu', label: 'aioStage.lang.hu' },
  { value: 'hy', label: 'aioStage.lang.hy' },
  { value: 'id', label: 'aioStage.lang.id' },
  { value: 'ig', label: 'aioStage.lang.ig' },
  { value: 'ilo', label: 'aioStage.lang.ilo' },
  { value: 'is', label: 'aioStage.lang.is' },
  { value: 'it', label: 'aioStage.lang.it' },
  { value: 'ja', label: 'aioStage.lang.ja' },
  { value: 'jv', label: 'aioStage.lang.jv' },
  { value: 'ka', label: 'aioStage.lang.ka' },
  { value: 'kk', label: 'aioStage.lang.kk' },
  { value: 'km', label: 'aioStage.lang.km' },
  { value: 'kn', label: 'aioStage.lang.kn' },
  { value: 'ko', label: 'aioStage.lang.ko' },
  { value: 'lb', label: 'aioStage.lang.lb' },
  { value: 'lg', label: 'aioStage.lang.lg' },
  { value: 'ln', label: 'aioStage.lang.ln' },
  { value: 'lo', label: 'aioStage.lang.lo' },
  { value: 'lt', label: 'aioStage.lang.lt' },
  { value: 'lv', label: 'aioStage.lang.lv' },
  { value: 'mg', label: 'aioStage.lang.mg' },
  { value: 'mk', label: 'aioStage.lang.mk' },
  { value: 'ml', label: 'aioStage.lang.ml' },
  { value: 'mn', label: 'aioStage.lang.mn' },
  { value: 'mr', label: 'aioStage.lang.mr' },
  { value: 'ms', label: 'aioStage.lang.ms' },
  { value: 'my', label: 'aioStage.lang.my' },
  { value: 'ne', label: 'aioStage.lang.ne' },
  { value: 'nl', label: 'aioStage.lang.nl' },
  { value: 'no', label: 'aioStage.lang.no' },
  { value: 'ns', label: 'aioStage.lang.ns' },
  { value: 'oc', label: 'aioStage.lang.oc' },
  { value: 'or', label: 'aioStage.lang.or' },
  { value: 'pa', label: 'aioStage.lang.pa' },
  { value: 'pl', label: 'aioStage.lang.pl' },
  { value: 'ps', label: 'aioStage.lang.ps' },
  { value: 'pt', label: 'aioStage.lang.pt' },
  { value: 'pt-br', label: 'aioStage.lang.pt-BR' },
  { value: 'ro', label: 'aioStage.lang.ro' },
  { value: 'ru', label: 'aioStage.lang.ru' },
  { value: 'sd', label: 'aioStage.lang.sd' },
  { value: 'si', label: 'aioStage.lang.si' },
  { value: 'sk', label: 'aioStage.lang.sk' },
  { value: 'sl', label: 'aioStage.lang.sl' },
  { value: 'so', label: 'aioStage.lang.so' },
  { value: 'sq', label: 'aioStage.lang.sq' },
  { value: 'sr', label: 'aioStage.lang.sr' },
  { value: 'ss', label: 'aioStage.lang.ss' },
  { value: 'su', label: 'aioStage.lang.su' },
  { value: 'sv', label: 'aioStage.lang.sv' },
  { value: 'sw', label: 'aioStage.lang.sw' },
  { value: 'ta', label: 'aioStage.lang.ta' },
  { value: 'te', label: 'aioStage.lang.te' },
  { value: 'th', label: 'aioStage.lang.th' },
  { value: 'tl', label: 'aioStage.lang.tl' },
  { value: 'tn', label: 'aioStage.lang.tn' },
  { value: 'tr', label: 'aioStage.lang.tr' },
  { value: 'ug', label: 'aioStage.lang.ug' },
  { value: 'uk', label: 'aioStage.lang.uk' },
  { value: 'ur', label: 'aioStage.lang.ur' },
  { value: 'uz', label: 'aioStage.lang.uz' },
  { value: 'vi', label: 'aioStage.lang.vi' },
  { value: 'wo', label: 'aioStage.lang.wo' },
  { value: 'xh', label: 'aioStage.lang.xh' },
  { value: 'yi', label: 'aioStage.lang.yi' },
  { value: 'yo', label: 'aioStage.lang.yo' },
  { value: 'yue', label: 'aioStage.lang.yue' },
  { value: 'zh', label: 'aioStage.lang.zh' },
  { value: 'zh-cn', label: 'aioStage.lang.zh-CN' },
  { value: 'zh-tw', label: 'aioStage.lang.zh-TW' },
  { value: 'zu', label: 'aioStage.lang.zu' },
] satisfies AioLanguageOption[];

type LanguageCode = (typeof LANGUAGE_OPTIONS)[number]['value'];

function orderedLanguages(first: LanguageCode[]): AioLanguageOption[] {
  const remaining = new Map(LANGUAGE_OPTIONS.map((option) => [option.value, option]));
  const ordered: AioLanguageOption[] = [];
  for (const code of first) {
    const option = remaining.get(code);
    if (option) {
      ordered.push(option);
      remaining.delete(code);
    }
  }
  return [...ordered, ...remaining.values()];
}

export const SOURCE_LANGUAGE_OPTIONS = orderedLanguages([
  'ko', 'ja', 'fr', 'zh', 'en', 'ru', 'de', 'nl', 'es', 'it',
]);
export const TARGET_LANGUAGE_OPTIONS = orderedLanguages([
  'en', 'ko', 'ja', 'fr', 'zh-cn', 'zh-tw', 'ru', 'de', 'nl', 'es', 'it',
  'tr', 'pl', 'pt', 'pt-br', 'th', 'vi', 'hu', 'id', 'fi', 'ar', 'fa',
]);
export const AUTO_SOURCE_LANGUAGE_OPTIONS: AioLanguageOption[] = [
  { value: 'auto', label: 'aioStage.lang.auto' },
  ...SOURCE_LANGUAGE_OPTIONS,
];

export const DEFAULT_SOURCE_LANGUAGE = 'ja';
export const DEFAULT_TARGET_LANGUAGE = 'pt-br';
export const HIBI_GLOBAL_OCR_MODEL_KEY = 'hibi_global';
export const HIBI_OCR_SPACE_MODEL_KEY = 'hibi_ocr_space';
export const HIBI_GOOGLE_LENS_MODEL_KEY = 'hibi_google_lens';

export function isHibiGlobalOcrModelKey(
  value: string | null | undefined,
): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === HIBI_GLOBAL_OCR_MODEL_KEY;
}

export function parseAioLanguage(value: unknown): LanguageCode | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeLanguage(value);
  return LANGUAGE_OPTIONS.find((option) => option.value === normalized)?.value;
}

export function parseAioSourceLanguage(
  value: unknown,
  allowAuto = false,
): LanguageCode | 'auto' | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = normalizeLanguage(value);
  if (allowAuto && normalized === 'auto') {
    return 'auto';
  }
  return parseAioLanguage(normalized);
}

export const BASE_AIO_STAGE_OPTIONS: AioStageOptionMap = {
  detectText: [
    {
      key: 'font_rtdetr_v2',
      name: 'RT-DETR v2 (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Recommended single-pass detector + automatic bubble shape classification',
      available: true,
      implemented: true,
    },
    {
      key: 'comic_text_detector',
      name: 'Comic Text Detector (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Classic fast manga text box detector (shares weights with CTD Text Mask)',
      available: true,
      implemented: true,
    },
    {
      key: 'pp_doclayout_v3',
      name: 'PP-DocLayout V3',
      device: 'cpu_gpu',
      use_case: 'Full-page layout and reading-order analysis for skewed scans or multi-column spreads',
      available: false,
      implemented: true,
    },
    {
      key: 'yolo_bubble',
      name: 'YOLO Bubble Seg (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Speech-bubble polygon instance segmentation for overlapping or irregular panels',
      available: false,
      implemented: true,
    },
    {
      key: 'koharu_layout_highres',
      name: 'Koharu Layout HighRes (RF-DETR Seg)',
      device: 'cpu_gpu',
      use_case: 'Unified 4-class detector (text, SFX, bubble masks, panels) with panel-first order',
      available: false,
      implemented: true,
    },
    {
      key: 'split_detector_cpu',
      name: 'Split Detector CPU (Half-Width Trim)',
      device: 'cpu',
      use_case: 'Fast CPU block + DBNet line detector with half-width trimming (~245ms/page)',
      available: false,
      implemented: true,
    },
    {
      key: 'ysgyolo_obb',
      name: 'YSGYolo OBB (Rotated + Color CG)',
      device: 'cpu_gpu',
      use_case: 'Oriented bounding box detector for tilted manga text and colored CG artwork',
      available: false,
      implemented: true,
    },
  ],
  recognizeText: [
    {
      key: 'manga_ocr',
      name: 'Manga OCR (ONNX)',
      device: 'cpu_gpu',
      use_case: 'OCR japones (mesma base do Baka)',
      languages: ['ja'],
      available: true,
      implemented: true,
    },
    {
      key: 'meiki_ocr',
      name: 'Meiki OCR',
      device: 'cpu_gpu',
      use_case: 'Specialized Japanese OCR with horizontal/vertical ONNX models',
      languages: ['ja'],
      available: false,
      implemented: true,
    },
    {
      key: 'paddleocr',
      name: 'PaddleOCR v5 East Slavic (ONNX)',
      device: 'cpu_gpu',
      use_case: 'OCR russo/eslavo',
      languages: ['ru'],
      available: true,
      implemented: true,
    },
    {
      key: 'paddleocr_latin_v5',
      name: 'PaddleOCR v5 Latin (ONNX)',
      device: 'cpu_gpu',
      use_case: 'OCR para idiomas latinos (inclui Dutch)',
      languages: [
        'fr', 'de', 'nl', 'es', 'it', 'pt', 'pt-br',
        'tr', 'pl', 'vi', 'id', 'hu', 'fi',
      ],
      available: true,
      implemented: true,
    },
    {
      key: 'paddleocr_ch_v5',
      name: 'PaddleOCR v5 Chinese (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Chinese OCR',
      languages: ['zh', 'zh-cn', 'zh-tw'],
      available: true,
      implemented: true,
    },
    {
      key: 'paddleocr_en_v5',
      name: 'PaddleOCR v5 English (ONNX)',
      device: 'cpu_gpu',
      use_case: 'English OCR with the updated PP-OCRv5 model',
      languages: ['en'],
      available: true,
      implemented: true,
    },
    {
      key: 'easyocr',
      name: 'EasyOCR',
      device: 'cpu_gpu',
      use_case: 'Local multi-language OCR (requires the weights installed locally)',
      languages: [...EASYOCR_LANGUAGES],
      available: true,
      implemented: true,
    },
    {
      key: 'pororo',
      name: 'Pororo OCR',
      device: 'cpu_gpu',
      use_case: 'OCR coreano',
      languages: ['ko'],
      available: true,
      implemented: true,
    },
    {
      key: 'paddleocr_vl_manga',
      name: 'PaddleOCRVLManga',
      device: 'gpu',
      use_case: 'OCR VLM especializado em manga japonesa',
      languages: ['ja'],
      available: false,
      implemented: true,
      minVramGb: 10,
    },
    {
      key: 'got_ocr2',
      name: 'GOT-OCR 2.0',
      device: 'gpu',
      use_case: 'OCR multimodal geral via GOT-OCR 2.0',
      languages: ['multi'],
      available: false,
      implemented: true,
      minVramGb: 8,
    },
    {
      key: 'qwen2_5_vl_3b',
      name: 'Qwen2.5-VL 3B',
      device: 'gpu_8gb+',
      use_case: 'OCR multimodal local via Qwen2.5-VL-3B-Instruct',
      languages: ['multi'],
      available: false,
      implemented: true,
      minVramGb: 8,
    },
    {
      key: 'mangalmm',
      name: 'MangaLMM',
      device: 'gpu_8gb+',
      use_case: 'OCR multimodal especializado em manga',
      languages: ['ja'],
      available: false,
      implemented: true,
      minVramGb: 14,
    },
    {
      key: 'rolmocr',
      name: 'RolmOCR',
      device: 'gpu_8gb+',
      use_case: 'OCR multimodal robusto baseado em Qwen2.5-VL',
      languages: ['multi'],
      available: false,
      implemented: true,
      minVramGb: 14,
    },
    {
      key: 'glm_ocr_onnx',
      name: 'GLM-OCR',
      device: 'gpu_8gb+',
      use_case: 'OCR multimodal GLM com foco em layouts complexos',
      languages: ['zh', 'en', 'fr', 'es', 'ru', 'de', 'ja', 'ko'],
      available: false,
      implemented: true,
      minVramGb: 8,
    },
    {
      key: 'paddleocr_vl_1_5',
      name: 'PaddleOCR-VL 1.5',
      device: 'gpu',
      use_case: 'High-quality multilingual VLM OCR (PaddleOCR-VL 1.5)',
      languages: ['multi'],
      available: false,
      implemented: true,
      minVramGb: 8,
    },
    {
      key: 'paddleocr_vl_1_6',
      name: 'PaddleOCR-VL 1.6',
      device: 'gpu',
      use_case: 'Updated multilingual VLM OCR (PaddleOCR-VL 1.6)',
      languages: ['multi'],
      available: false,
      implemented: true,
      minVramGb: 8,
    },
    {
      key: 'qwen3_vl_4b',
      name: 'Qwen3-VL 4B',
      device: 'gpu_8gb+',
      use_case: 'Multimodal Qwen3-VL 4B OCR',
      languages: ['multi'],
      available: false,
      implemented: true,
      minVramGb: 12,
    },
    {
      key: 'hayai_ocr_v2_7',
      name: 'Hayai OCR v2.7 Supernova',
      device: 'gpu',
      use_case: 'SOTA Japanese manga OCR (95.7% EM)',
      languages: ['ja'],
      available: false,
      implemented: true,
      minVramGb: 6,
    },
    {
      key: 'baberu_ocr_v1_2',
      name: 'Baberu OCR v1.2 (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Pure ONNX 3-graph KV-cache OCR (JA/ZH/EN)',
      languages: ['ja', 'zh', 'en'],
      available: false,
      implemented: true,
    },
    {
      key: 'ppocr_v6_manga',
      name: 'PP-OCRv6 Manga (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Lightweight PP-OCRv6 ONNX for manga & webtoons',
      languages: ['ja'],
      available: false,
      implemented: true,
    },
    {
      key: 'ppocr_v6_medium',
      name: 'PP-OCRv6 Medium (ONNX)',
      device: 'cpu_gpu',
      use_case: 'PP-OCRv6 medium recognizer for Chinese & large free-text',
      languages: ['zh', 'zh-cn', 'zh-tw', 'en'],
      available: false,
      implemented: true,
    },
    {
      key: 'hunyuan_ocr_1_5_gguf',
      name: 'HunyuanOCR 1.5 (GGUF)',
      device: 'cpu_gpu',
      use_case: 'Lightweight multimodal OCR via llama-server GGUF',
      languages: ['multi'],
      available: false,
      implemented: true,
    },
    {
      key: 'manga_ocr_mobile',
      name: 'Manga OCR Mobile (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Fast split KV-cache ONNX Japanese OCR',
      languages: ['ja'],
      available: false,
      implemented: true,
    },
    {
      key: 'manga_ocr_charspot',
      name: 'Manga OCR CharSpot (ONNX, NC)',
      device: 'cpu_gpu',
      use_case: 'Opt-in CC-BY-NC-SA single-pass non-AR Japanese OCR',
      languages: ['ja'],
      available: false,
      implemented: true,
    },
    {
      key: 'osd_script_router',
      name: 'OSD Script Router (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Auto-routes each text region to the best installed OCR model by detected script',
      languages: ['multi'],
      available: false,
      implemented: true,
    },
    {
      key: HIBI_GLOBAL_OCR_MODEL_KEY,
      name: 'Hibi Global OCR (Auto-Router)',
      device: 'cpu_gpu',
      use_case: 'model.hibi_global.description',
      languages: ['multi'],
      supportsAutoSource: true,
      available: false,
      implemented: true,
    },
    {
      key: HIBI_OCR_SPACE_MODEL_KEY,
      name: 'OCR.Space (Structured)',
      device: 'cloud',
      use_case: 'model.hibi_ocr_space.description',
      languages: ['multi'],
      available: false,
      implemented: true,
      provider_id: 'hibi_ocr_space',
      provider_name: 'OCR.Space',
      requires_user_api_key: true,
      default_api_base: 'https://api.ocr.space/parse/image',
    },
    {
      key: HIBI_GOOGLE_LENS_MODEL_KEY,
      name: 'Google Lens (Chromium Proto)',
      device: 'cloud',
      use_case: 'model.hibi_google_lens.description',
      languages: ['multi'],
      available: false,
      implemented: true,
      provider_id: 'hibi_google_lens',
      provider_name: 'Google Lens',
      requires_user_api_key: true,
      default_api_base: 'https://lensfrontend-pa.googleapis.com/v1/crupload',
    },
  ],
  getTranslations: [
    {
      key: 'google_translate',
      supportsAutoSource: true,
      name: 'Google Translate',
      device: 'cpu',
      use_case: 'Free automatic translation (no API key)',
      available: true,
      implemented: true,
    },
    {
      key: 'microsoft_translator',
      supportsAutoSource: true,
      name: 'Microsoft Translator',
      device: 'cpu',
      use_case: 'Translation via Azure Translator (requires a key/API endpoint)',
      available: false,
      implemented: true,
    },
    {
      key: 'deepl_translate',
      supportsAutoSource: true,
      name: 'DeepL Translate',
      device: 'cpu',
      use_case: 'Translation via the DeepL API (requires your own key)',
      available: false,
      implemented: true,
    },
    {
      key: 'libretranslate',
      supportsAutoSource: true,
      name: 'LibreTranslate',
      device: 'cpu',
      use_case: 'Self-hosted translation via LibreTranslate',
      available: false,
      implemented: true,
    },
    ...TRANSLATION_MODELS_REGISTRY.map((model) => {
      const downloadOnly = getModelRuntimeSupport(model) === 'download_only';

      return {
        key: model.id,
        name: model.name,
        device: model.requirements.gpu ? 'gpu' : 'cpu_gpu',
        use_case: downloadOnly ? DOWNLOAD_ONLY_USE_CASE : model.description,
        languages: [...model.sourceLanguages],
        available: !downloadOnly,
        implemented: !downloadOnly,
        ...(model.minVramGb === undefined ? {} : { minVramGb: model.minVramGb }),
      };
    }),
  ],
  segmentText: [
    {
      key: 'baka_content_cc',
      name: 'Baka Content CC',
      device: 'cpu_gpu',
      use_case: 'Zero-download heuristic mask (Otsu + connected components) for clean B&W bubbles',
      available: true,
      implemented: true,
    },
    {
      key: 'ctd_text_seg',
      name: 'CTD Text Mask (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Recommended neural U-Net pixel text mask (reuses Comic Text Detector weights)',
      available: false,
      implemented: true,
    },
    {
      key: 'comic_text_mask',
      name: 'Comic Text Mask (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Standalone ResNet18 U-Net crop text mask for colored and multilingual pages',
      available: false,
      implemented: true,
    },
    {
      key: 'koharu_text_sam_ts_l',
      name: 'Koharu Hi-SAM (PageGlyphMap)',
      device: 'cpu_gpu',
      use_case: 'High-resolution page-level glyph stroke probability map (Hi-SAM / SAM-TS)',
      available: false,
      implemented: true,
      minVramGb: 6,
    },
    {
      key: 'sam2_text',
      name: 'SAM 2.1 Tiny (Interactive)',
      device: 'cpu_gpu',
      use_case: 'Interactive point + bbox segmentation for complex bubbles and SFX',
      available: false,
      implemented: true,
    },
  ],
  cleanImage: [
    {
      key: 'aot',
      name: 'AOT (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Lightweight (~22 MB) fast cleaner for clean flat speech bubbles & simple B&W manga',
      available: true,
      implemented: true,
    },
    {
      key: 'lama_manga',
      name: 'LaMa Manga Dynamic (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Recommended default — best quality on colored art, screentones & detailed backgrounds (GPU recommended)',
      available: true,
      implemented: true,
    },
    {
      key: 'opencv_lama',
      name: 'OpenCV LaMa (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Legacy OpenCV Zoo quantized LaMa export (prefer LaMa FP32 512 on CPU)',
      available: true,
      implemented: true,
    },
    {
      key: 'lama_fp32',
      name: 'LaMa FP32 512 (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Fastest high-quality LaMa on CPU (fixed 512px crops with accurate color preservation)',
      available: true,
      implemented: true,
    },
    {
      key: 'lama_large_onnx',
      name: 'LaMa Large Dynamic (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Dynamic 64-1024px LaMa-Large AnimeManga with joint reflect-pad & panel-bounded crops',
      available: false,
      implemented: true,
    },
    {
      key: 'lama_manga_int8',
      name: 'LaMa Manga INT8 (ONNX)',
      device: 'cpu_gpu',
      use_case: '4x smaller quantized LaMa Manga ONNX (~57 MB) for CPU/DirectML',
      available: false,
      implemented: true,
    },
    {
      key: 'migan_onnx',
      name: 'MI-GAN (ONNX)',
      device: 'cpu_gpu',
      use_case: 'Lightweight Mobile Inpainting GAN (~28 MB, <50ms/crop on CPU)',
      available: false,
      implemented: true,
    },
    {
      key: QWEN_TURBO_ID,
      name: LOCAL_IMAGE_EDIT_SPECS[QWEN_TURBO_ID].name,
      device: 'cpu_gpu',
      use_case: 'aio.model.qwenMaskHint',
      available: false,
      implemented: true,
    },
  ],
};

const NON_WEIGHT_OCR_OPTION_KEYS: ReadonlySet<string> = new Set([
  HIBI_GLOBAL_OCR_MODEL_KEY,
  HIBI_OCR_SPACE_MODEL_KEY,
  HIBI_GOOGLE_LENS_MODEL_KEY,
]);

const localModelKeys: ReadonlySet<string> = new Set([
  ...TRANSLATION_MODELS_REGISTRY.map((model) => model.id),
  ...BASE_AIO_STAGE_OPTIONS.detectText.map((option) => option.key),
  ...BASE_AIO_STAGE_OPTIONS.recognizeText
    .filter((option) => option.device !== 'cloud' && !NON_WEIGHT_OCR_OPTION_KEYS.has(option.key))
    .map((option) => option.key),
  ...BASE_AIO_STAGE_OPTIONS.segmentText.map((option) => option.key),
  ...BASE_AIO_STAGE_OPTIONS.cleanImage.map((option) => option.key),
]);

export function isLocalModelOptionKey(key: string): boolean {
  return localModelKeys.has(key);
}
