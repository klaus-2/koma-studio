import { describe, expect, it } from 'vitest';

import {
  aioDeviceInfoSchema,
  buildAioStageCatalog,
  DEFAULT_AIO_STAGE_OPTIONS,
  isStageOptionSelectable,
  mergeStageOptions,
  ocrStageOptionSupportsLanguage,
  parseTranslationServiceAvailability,
  SOURCE_LANGUAGE_OPTIONS,
  TARGET_LANGUAGE_OPTIONS,
} from '@/models/aioStageCatalog';
import type {
  AioStageOption,
  LocalModelEntries,
} from '@/models/aioStageCatalog';
import { getLocalAioModelById, TRANSLATION_MODELS_REGISTRY } from '@/models/translation-models-registry';
import type { ModelInstallState } from '@/models/types';
import { QWEN_TURBO_ID } from '@/utils/imageEditLocalModels';

const NLLB_LOCAL_IDS = [
  'nllb-200-600m-int8',
  'nllb-200-1.3b',
  'nllb-200-1.3b-int8-ct2',
] as const;

function createOption(
  overrides: Partial<AioStageOption> = {},
): AioStageOption {
  return {
    key: 'cloud-model',
    name: 'Cloud model',
    device: 'cloud',
    use_case: 'OCR',
    available: true,
    implemented: true,
    ...overrides,
  };
}

describe('AIO language options', () => {
  it('offers every explicit translation language once in both directions', () => {
    const codes = new Set(TRANSLATION_MODELS_REGISTRY.flatMap((model) => [
      ...model.sourceLanguages.filter((code) => code !== 'auto'), ...model.targetLanguages,
    ]).filter((code) => code !== '*'));
    expect(codes.size).toBe(107);
    for (const options of [SOURCE_LANGUAGE_OPTIONS, TARGET_LANGUAGE_OPTIONS]) {
      expect(options).toHaveLength(codes.size);
      expect(new Set(options.map((option) => option.value))).toEqual(codes);
      for (const option of options) {
        expect(option.label.toLowerCase()).toBe(`aiostage.lang.${option.value}`);
      }
    }
  });
});

describe('ocrStageOptionSupportsLanguage', () => {
  it.each([
    [['ja'], 'ja', true],
    [['ja'], 'en', false],
    [['multi'], 'en', true],
    [[], 'en', true],
    [['ZH_CN'], ' zh ', true],
    [['zh'], 'ZH_TW', true],
    [['zh-cn'], 'zh-tw', false],
    [['zh', 'zh-cn'], 'zh-Hant', false],
    [['pt'], 'PT_BR', true],
    [['pt-br'], 'pt', false],
  ])(
    'languages=%j source=%s supported=%s',
    (languages, source, expected) => {
      expect(
        ocrStageOptionSupportsLanguage(
          createOption({ languages }),
          source,
        ),
      ).toBe(expected);
    },
  );
});

describe('mergeStageOptions', () => {
  it('deduplicates by key and keeps deterministic order', () => {
    const result = mergeStageOptions(
      [
        createOption({ key: 'first', name: 'Original' }),
        createOption({ key: 'second' }),
      ],
      [
        createOption({ key: 'first', name: 'Updated' }),
        createOption({ key: 'third' }),
      ],
    );

    expect(result.map((option) => option.key)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(result[0]?.name).toBe('Updated');
  });

  it('does not share mutable language arrays with inputs', () => {
    const original = createOption({ languages: ['ja'] });
    const merged = mergeStageOptions([original], []);

    merged[0]?.languages?.push('en');

    expect(original.languages).toEqual(['ja']);
  });
});

describe('isStageOptionSelectable', () => {
  const entries: LocalModelEntries = {
    manga_ocr: {
      status: 'installed',
      model: { id: 'manga_ocr', name: 'Manga OCR' },
    },
    aot: {
      status: 'update_available',
      model: { id: 'aot', name: 'AOT' },
    },
  };

  it('rejects placeholders and missing options', () => {
    expect(isStageOptionSelectable(null, entries)).toBe(false);
    expect(
      isStageOptionSelectable(createOption({ key: 'custom' }), entries),
    ).toBe(false);
    expect(
      isStageOptionSelectable(createOption({ key: 'custom_ocr' }), entries),
    ).toBe(false);
  });

  it('does not make unimplemented local models executable', () => {
    expect(
      isStageOptionSelectable(
        createOption({ key: 'manga_ocr', implemented: false }),
        entries,
      ),
    ).toBe(false);
  });

  it('accepts installed models and models with updates available', () => {
    expect(
      isStageOptionSelectable(
        createOption({ key: 'manga_ocr', available: false }),
        entries,
      ),
    ).toBe(true);
    expect(
      isStageOptionSelectable(createOption({ key: 'aot' }), entries),
    ).toBe(true);
  });

  it('rejects known local models when install state has not hydrated', () => {
    expect(
      isStageOptionSelectable(createOption({ key: 'manga_ocr' }), {}),
    ).toBe(false);
  });

  it('preserves cloud availability gating', () => {
    expect(
      isStageOptionSelectable(createOption({ available: false }), {}),
    ).toBe(false);
  });
});

const installedEntry = (modelId: string): ModelInstallState => {
  const model = getLocalAioModelById(modelId);
  if (!model) {
    throw new Error(`Unknown test model: ${modelId}`);
  }

  return {
    model,
    status: 'installed',
    installedVersion: model.version,
    availableVersion: model.version,
    installedAt: null,
    checksumSHA256: null,
    updateAvailable: false,
    error: null,
    errorCode: null,
    progress: null,
    incomplete: false,
  };
};

describe('buildAioStageCatalog', () => {
  it('offers masked Qwen cleanup only with the installed image editor', () => {
    const localModelEntries = { [QWEN_TURBO_ID]: installedEntry(QWEN_TURBO_ID) };
    const { cleanImage } = buildAioStageCatalog({ sourceLanguage: 'ko', localModelEntries });
    const editor = cleanImage.find((model) => model.key === QWEN_TURBO_ID);
    expect(editor?.available).toBe(true);
    expect(isStageOptionSelectable(editor, localModelEntries)).toBe(true);
    expect(isStageOptionSelectable(editor, {})).toBe(false);
    expect(cleanImage[0]?.key).not.toBe(QWEN_TURBO_ID);
  });

  it('offers implemented segmentation engines including sam2_text', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'ja' });

    expect(
      catalog.segmentText.some((option) => option.key === 'sam2_text'),
    ).toBe(true);
    expect(
      DEFAULT_AIO_STAGE_OPTIONS.segmentText.every(
        (option) => option.implemented,
      ),
    ).toBe(true);
  });

  it('does not advertise missing local installations as available', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'ja' });

    expect(
      catalog.detectText.find((option) => option.key === 'font_rtdetr_v2')
        ?.available,
    ).toBe(false);
    expect(
      catalog.recognizeText.find((option) => option.key === 'manga_ocr')
        ?.available,
    ).toBe(false);
  });

  it('filters incompatible OCR without falling back to incompatible models', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'en' });

    expect(
      catalog.recognizeText.some((option) => option.key === 'manga_ocr'),
    ).toBe(false);
    expect(
      catalog.recognizeText.every((option) =>
        ocrStageOptionSupportsLanguage(option, 'en'),
      ),
    ).toBe(true);
  });

  it.each(['pt-br', 'id', 'ar', 'th'])('offers the EasyOCR language pack for %s', (sourceLanguage) => {
    const catalog = buildAioStageCatalog({ sourceLanguage });
    expect(catalog.recognizeText.map((option) => option.key)).toContain('easyocr');
  });

  it('keeps unrelated installed OCR models out of the Cantonese selection', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'yue' });
    const entries = { easyocr: { status: 'installed', model: { id: 'easyocr', name: 'EasyOCR' } } } as const;
    expect(catalog.recognizeText.filter((option) => isStageOptionSelectable(option, entries))).toEqual([]);
  });

  it('does not leak mutations between builds', () => {
    const first = buildAioStageCatalog({ sourceLanguage: 'ja' });
    const option = first.recognizeText.find(
      (candidate) => candidate.key === 'manga_ocr',
    );
    option?.languages?.push('en');

    const second = buildAioStageCatalog({ sourceLanguage: 'ja' });

    expect(
      second.recognizeText.find(
        (candidate) => candidate.key === 'manga_ocr',
      )?.languages,
    ).toEqual(['ja']);
  });
});

describe('managed NLLB translation entries', () => {
  it('offers them as implemented local options', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'ja' });

    for (const modelId of NLLB_LOCAL_IDS) {
      const option = catalog.getTranslations.find(
        (candidate) => candidate.key === modelId,
      );

      expect(option).toBeDefined();
      expect(option?.implemented).toBe(true);
      expect(option?.available).toBe(false);
      expect(option?.use_case).not.toContain('Download only');
    }
  });

  it('makes them selectable once installed and not before', () => {
    const entries: Record<string, ModelInstallState> = {
      'nllb-200-600m-int8': installedEntry('nllb-200-600m-int8'),
      'nllb-200-1.3b': installedEntry('nllb-200-1.3b'),
      'nllb-200-1.3b-int8-ct2': installedEntry('nllb-200-1.3b-int8-ct2'),
    };
    const installedCatalog = buildAioStageCatalog({
      sourceLanguage: 'ja',
      localModelEntries: entries,
    });
    const emptyCatalog = buildAioStageCatalog({ sourceLanguage: 'ja' });

    for (const modelId of NLLB_LOCAL_IDS) {
      const installedOption = installedCatalog.getTranslations.find(
        (candidate) => candidate.key === modelId,
      );
      const notInstalledOption = emptyCatalog.getTranslations.find(
        (candidate) => candidate.key === modelId,
      );
      expect(isStageOptionSelectable(installedOption, entries)).toBe(true);
      expect(isStageOptionSelectable(notInstalledOption, {})).toBe(false);
    }
  });

  it('keeps the default translation model selectable', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'ja' });
    const option = catalog.getTranslations.find(
      (candidate) => candidate.key === 'google_translate',
    );

    expect(option?.implemented).toBe(true);
    expect(isStageOptionSelectable(option, {})).toBe(true);
  });
});

describe('translation service availability hydration', () => {
  it('maps the /translate/models payload onto the UI service keys only', () => {
    const availability = parseTranslationServiceAvailability({
      models: [
        { key: 'deepl', implemented: true, available: true },
        { key: 'libretranslate', implemented: true, available: false },
        { key: 'microsoft_translator', implemented: true, available: true },
        { key: 'nllb-200-1.3b', implemented: true, available: true },
        { key: 'broken', available: 'yes' },
      ],
    });

    expect(availability).toEqual({
      deepl_translate: true,
      libretranslate: false,
    });
  });

  it('returns null for payloads without a models list', () => {
    expect(parseTranslationServiceAvailability(null)).toBeNull();
    expect(parseTranslationServiceAvailability({})).toBeNull();
    expect(parseTranslationServiceAvailability('nope')).toBeNull();
  });

  it('lists unconfigured service engines as selectable-but-unavailable', () => {
    const catalog = buildAioStageCatalog({ sourceLanguage: 'ja' });

    for (const key of ['deepl_translate', 'libretranslate']) {
      const option = catalog.getTranslations.find(
        (candidate) => candidate.key === key,
      );
      expect(option?.implemented).toBe(true);
      expect(option?.available).toBe(false);
      expect(isStageOptionSelectable(option, {})).toBe(true);
    }
  });

  it('reports backend-configured engines available while unconfigured stay listed', () => {
    const catalog = buildAioStageCatalog({
      sourceLanguage: 'ja',
      translationServiceAvailability: {
        deepl_translate: true,
        libretranslate: false,
      },
    });

    const deepl = catalog.getTranslations.find(
      (candidate) => candidate.key === 'deepl_translate',
    );
    const libre = catalog.getTranslations.find(
      (candidate) => candidate.key === 'libretranslate',
    );
    expect(deepl?.available).toBe(true);
    expect(isStageOptionSelectable(deepl, {})).toBe(true);
    expect(libre?.available).toBe(false);
    expect(isStageOptionSelectable(libre, {})).toBe(true);
  });

  it('does not promote non-service options through the availability map', () => {
    const catalog = buildAioStageCatalog({
      sourceLanguage: 'ja',
      translationServiceAvailability: { 'nllb-200-1.3b': true },
    });

    const nllb = catalog.getTranslations.find(
      (candidate) => candidate.key === 'nllb-200-1.3b',
    );
    expect(nllb?.available).toBe(false);
    expect(isStageOptionSelectable(nllb, {})).toBe(false);
  });

  it('includes osd_script_router in recognizeText and excludes auxiliary style_classifier_8head from primary options', () => {
    const osd = DEFAULT_AIO_STAGE_OPTIONS.recognizeText.find(
      (candidate) => candidate.key === 'osd_script_router',
    );
    expect(osd).toBeDefined();
    expect(osd?.implemented).toBe(true);

    const styleClassifier = DEFAULT_AIO_STAGE_OPTIONS.detectText.find(
      (candidate) => candidate.key === 'style_classifier_8head',
    );
    expect(styleClassifier).toBeUndefined();
  });
});

describe('aioDeviceInfoSchema', () => {
  it('validates and preserves optional DirectML, WebGPU, active_profile and split capability flags', () => {
    const parsed = aioDeviceInfoSchema.parse({
      name: 'AMD Radeon RX 7800 XT',
      has_gpu: true,
      provider: 'DmlExecutionProvider',
      vram_gb: 16,
      profile: 'windows-directml',
      active_profile: 'windows-directml',
      fallback_reason: null,
      available_providers: ['DmlExecutionProvider', 'CPUExecutionProvider'],
      windows_directml_available: true,
      webgpu_available: false,
      torch_gpu_available: false,
      onnx_gpu_available: true,
      system_ram_gb: 32,
      ram_bandwidth_gbs: 51.2,
    });

    expect(parsed.windows_directml_available).toBe(true);
    expect(parsed.webgpu_available).toBe(false);
    expect(parsed.active_profile).toBe('windows-directml');
    expect(parsed.torch_gpu_available).toBe(false);
    expect(parsed.onnx_gpu_available).toBe(true);
    expect(parsed.ram_bandwidth_gbs).toBe(51.2);
  });

  it('rejects non-boolean DirectML and WebGPU flags', () => {
    expect(() =>
      aioDeviceInfoSchema.parse({
        name: 'GPU',
        has_gpu: true,
        provider: 'DmlExecutionProvider',
        vram_gb: 8,
        windows_directml_available: 'yes',
      }),
    ).toThrow('Invalid AIO device info payload.');

    expect(() =>
      aioDeviceInfoSchema.parse({
        name: 'GPU',
        has_gpu: true,
        provider: 'WebGpuExecutionProvider',
        vram_gb: 8,
        webgpu_available: 1,
      }),
    ).toThrow('Invalid AIO device info payload.');
  });
});
