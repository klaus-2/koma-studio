import { describe, expect, it } from 'vitest';

import {
  AIO_LOCAL_MODELS_BY_STAGE,
  LOCAL_AIO_MODELS_BY_ID,
  listRegistryLanguages,
  modelSupportsLanguage,
} from '../../models/translation-models-registry';
import { buildInstallState, createMockModel } from '../../models/model-install-fixtures';
import type { AioLocalModelStage, InstallAllSummary, ModelInstallState } from '../../models/types';
import {
  applyHardwareOverrides,
  emptyHardware,
  getDeviceOverrides,
} from '../../models/hardware-compatibility';
import {
  buildScopedInstallSummary,
  getRecommendedModelIdsForStage,
} from './recommendedInstall';

const makeEntry = (id: string, stage: AioLocalModelStage): ModelInstallState =>
  buildInstallState({ ...createMockModel(id), stage }, 'not_installed');

const estimateBytes = (model: { id: string }): number =>
  model.id === 'hayai_ocr_v2_7' ? 300 : 500;

describe('getRecommendedModelIdsForStage', () => {
  it.each([['en', 'yue'], ['ast', 'en'], ['yue', 'hu'], ['es', 'ceb']])(
    'checks both directions before recommending a translator for %s to %s', (source, target) => {
      const ids = getRecommendedModelIdsForStage('translation', source, target);
      expect(ids).toHaveLength(1);
      for (const id of ids ?? []) {
        const model = LOCAL_AIO_MODELS_BY_ID[id];
        if (!model) throw new Error(id);
        expect(modelSupportsLanguage(model, source, target)).toBe(true);
      }
    },
  );

  it('keeps recommendations empty for an unsupported pair', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ast', 'yue')).toEqual([]);
  });

  it('recommends the stage-wide model for any language', () => {
    expect(getRecommendedModelIdsForStage('detectText', 'ru')).toEqual(['font_rtdetr_v2']);
    expect(getRecommendedModelIdsForStage('segmentText', 'zh-tw')).toEqual(['ctd_text_seg']);
    expect(getRecommendedModelIdsForStage('cleanImage', 'fi')).toEqual(['lama_manga']);
  });

  it('curates recognizeText per language', () => {
    expect(getRecommendedModelIdsForStage('recognizeText', 'ja')).toEqual(['hayai_ocr_v2_7']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'ko')).toEqual(['pororo']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'en')).toEqual(['baberu_ocr_v1_2']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'zh')).toEqual(['paddleocr_ch_v5']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'zh-cn')).toEqual(['paddleocr_ch_v5']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'zh-tw')).toEqual(['ppocr_v6_medium']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'ru')).toEqual(['paddleocr']);
    expect(getRecommendedModelIdsForStage('recognizeText', 'pt-BR')).toEqual([
      'paddleocr_latin_v5',
    ]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'fr')).toEqual(['paddleocr_latin_v5']);
  });

  it('keeps recognizeText disabled without a known language', () => {
    expect(getRecommendedModelIdsForStage('recognizeText', 'all')).toEqual([]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'xx')).toEqual([]);
  });

  it('picks the japanese translation model by target language', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'zh')).toEqual([
      'sakura_1_5b_qwen2_5_v1_0',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'en')).toEqual([
      'sugoi_v4_ja_en_ct2',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'pt-br')).toEqual([
      'hy_mt3_7b',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'fi')).toEqual([
      'm2m100_1_2b_ct2',
    ]);
  });

  it('falls through when hunyuan does not cover the target', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ko', 'en')).toEqual([
      'hy_mt3_7b',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ko', 'fi')).toEqual([
      'm2m100_1_2b_ct2',
    ]);
  });

  it('keeps the target-agnostic translation picks', () => {
    expect(getRecommendedModelIdsForStage('translation', 'en', 'ja')).toEqual([
      'm2m100_1_2b_ct2',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'de', 'ru')).toEqual([
      'm2m100_1_2b_ct2',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'es', 'en')).toEqual([
      'nllb-200-600m-int8',
    ]);
  });

  it('recommends hunyuan or m2m100 for the remaining registry languages', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ru', 'en')).toEqual([
      'hy_mt3_7b',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'zh', 'fr')).toEqual([
      'hy_mt3_7b',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'fr', 'fi')).toEqual([
      'm2m100_1_2b_ct2',
    ]);
  });

  it('keeps translation disabled without a known language', () => {
    expect(getRecommendedModelIdsForStage('translation', 'all', 'en')).toEqual([]);
    expect(getRecommendedModelIdsForStage('translation', 'xx', 'en')).toEqual([]);
  });

  it('keeps the legacy pick when the caller does not know the target', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ja')).toEqual([
      'sakura_1_5b_qwen2_5_v1_0',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ko')).toEqual(['hy_mt3_7b']);
    expect(getRecommendedModelIdsForStage('translation', 'es')).toEqual(['nllb-200-600m-int8']);
  });

  it('curates recognizeText for every language its models accept', () => {
    const ocrLanguages = new Set(
      AIO_LOCAL_MODELS_BY_STAGE.recognizeText.flatMap((model) => model.sourceLanguages).filter(
        (language) => language !== '*' && language !== 'multi',
      ),
    );

    const uncovered = [...ocrLanguages].filter((language) => {
      const recommended = getRecommendedModelIdsForStage('recognizeText', language) ?? [];
      return recommended.length === 0;
    });
    expect(uncovered).toEqual([]);
  });

  it('pins the picks for the selectable chinese target languages', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'zh-cn')).toEqual([
      'sakura_1_5b_qwen2_5_v1_0',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'zh-tw')).toEqual([
      'hy_mt3_7b',
    ]);
  });

  it('normalizes mixed-case target languages', () => {
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'pt-BR')).toEqual([
      'hy_mt3_7b',
    ]);
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'EN')).toEqual([
      'sugoi_v4_ja_en_ct2',
    ]);
  });

  it('only recommends model ids that exist in the registry', () => {
    const ocrLanguages = AIO_LOCAL_MODELS_BY_STAGE.recognizeText
      .flatMap((model) => model.sourceLanguages)
      .filter((language) => language !== '*' && language !== 'multi');
    const translationTargets = ['en', 'zh', 'zh-cn', 'zh-tw', 'pt-br', 'hu', 'fi'];

    const recommendedIds = new Set<string>();
    for (const language of ocrLanguages) {
      for (const id of getRecommendedModelIdsForStage('recognizeText', language) ?? []) {
        recommendedIds.add(id);
      }
    }
    for (const language of listRegistryLanguages()) {
      for (const target of translationTargets) {
        for (const id of getRecommendedModelIdsForStage('translation', language, target) ?? []) {
          recommendedIds.add(id);
        }
      }
    }

    const unknownIds = [...recommendedIds].filter((id) => !(id in LOCAL_AIO_MODELS_BY_ID));
    expect(unknownIds).toEqual([]);
  });

  it('recommends a model for every covered language and target pair', () => {
    const ocrLanguages = AIO_LOCAL_MODELS_BY_STAGE.recognizeText
      .flatMap((model) => model.sourceLanguages)
      .filter((language) => language !== '*' && language !== 'multi');
    const translationTargets = ['en', 'zh', 'zh-cn', 'zh-tw', 'pt-br', 'hu', 'fi'];

    const emptyResults: string[] = [];
    for (const language of ocrLanguages) {
      const recommended = getRecommendedModelIdsForStage('recognizeText', language) ?? [];
      if (recommended.length === 0) {
        emptyResults.push(`recognizeText ${language}`);
      }
    }
    for (const language of listRegistryLanguages()) {
      for (const target of translationTargets) {
        const recommended = getRecommendedModelIdsForStage('translation', language, target) ?? [];
        if (recommended.length === 0) {
          emptyResults.push(`translation ${language}->${target}`);
        }
      }
    }

    expect(emptyResults).toEqual([]);
  });

  it('returns null for stages without curation', () => {
    expect(getRecommendedModelIdsForStage('enhanceImage', 'ja', 'en')).toBeNull();
  });
});

describe('buildScopedInstallSummary', () => {
  const fallback: InstallAllSummary = {
    totalBytes: 999,
    requiredBytes: 999,
    eligibleModelIds: ['font_rtdetr_v2'],
  };

  it('scopes the summary to the recommended ids of the stage and language', () => {
    const entries = {
      hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText'),
      baberu_ocr_v1_2: makeEntry('baberu_ocr_v1_2', 'recognizeText'),
      font_rtdetr_v2: makeEntry('font_rtdetr_v2', 'detectText'),
    };

    const summary = buildScopedInstallSummary(
      entries,
      'recognizeText',
      'ja',
      'en',
      fallback,
      estimateBytes,
    );

    expect(summary.eligibleModelIds).toEqual(['hayai_ocr_v2_7']);
    expect(summary.totalBytes).toBe(300);
    expect(summary.requiredBytes).toBe(300);
  });

  it('uses the target language for the translation stage', () => {
    const entries = {
      sakura_1_5b_qwen2_5_v1_0: makeEntry('sakura_1_5b_qwen2_5_v1_0', 'translation'),
      sugoi_v4_ja_en_ct2: makeEntry('sugoi_v4_ja_en_ct2', 'translation'),
    };

    const zhSummary = buildScopedInstallSummary(
      entries,
      'translation',
      'ja',
      'zh',
      fallback,
      estimateBytes,
    );
    expect(zhSummary.eligibleModelIds).toEqual(['sakura_1_5b_qwen2_5_v1_0']);

    const enSummary = buildScopedInstallSummary(
      entries,
      'translation',
      'ja',
      'en',
      fallback,
      estimateBytes,
    );
    expect(enSummary.eligibleModelIds).toEqual(['sugoi_v4_ja_en_ct2']);
  });

  it('excludes models outside the eligible install statuses', () => {
    const entries = {
      hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText'),
      baberu_ocr_v1_2: buildInstallState(
        { ...createMockModel('baberu_ocr_v1_2'), stage: 'recognizeText' },
        'installed',
      ),
    };

    const summary = buildScopedInstallSummary(
      entries,
      'recognizeText',
      'ja',
      'en',
      fallback,
      estimateBytes,
    );
    expect(summary.eligibleModelIds).toEqual(['hayai_ocr_v2_7']);
  });

  it('keeps the summary empty for the all language filter', () => {
    const entries = {
      sakura_1_5b_qwen2_5_v1_0: makeEntry('sakura_1_5b_qwen2_5_v1_0', 'translation'),
    };

    const summary = buildScopedInstallSummary(
      entries,
      'translation',
      'all',
      'en',
      fallback,
      estimateBytes,
    );
    expect(summary.eligibleModelIds).toEqual([]);
  });

  it('returns the fallback summary when no stage filter is set', () => {
    const summary = buildScopedInstallSummary({}, null, 'ja', 'en', fallback, estimateBytes);
    expect(summary).toEqual(fallback);
  });

  it('recomputes from every eligible entry for a stage without curation', () => {
    const entries = { waifu2x_mock: makeEntry('waifu2x_mock', 'enhanceImage') };

    const summary = buildScopedInstallSummary(
      entries,
      'enhanceImage',
      'ja',
      'en',
      fallback,
      estimateBytes,
    );
    expect(summary.eligibleModelIds).toEqual(['waifu2x_mock']);
    expect(summary.totalBytes).toBe(500);
  });
});

describe('hardware-aware getRecommendedModelIdsForStage', () => {
  it('steps down heavy picks on a 4GB GPU and keeps them on a 16GB GPU', () => {
    const gtx1050 = applyHardwareOverrides(emptyHardware(), {
      ...getDeviceOverrides('gpu:GTX 1050 Ti'),
      systemRAM: 16,
    });
    const rtx4080 = applyHardwareOverrides(emptyHardware(), {
      ...getDeviceOverrides('gpu:RTX 4080'),
      systemRAM: 32,
    });

    // hy_mt3_7b needs 6GB VRAM -> 4GB GPU steps down to a fitting model
    const lowTrans = getRecommendedModelIdsForStage('translation', 'ja', 'pt-br', gtx1050);
    expect(lowTrans).not.toEqual(['hy_mt3_7b']);
    expect(lowTrans?.length).toBe(1);

    // 16GB GPU keeps hy_mt3_7b
    expect(getRecommendedModelIdsForStage('translation', 'ja', 'pt-br', rtx4080)).toEqual([
      'hy_mt3_7b',
    ]);

    // hayai_ocr_v2_7 needs 6GB VRAM -> 4GB GPU steps down to non-NC ONNX winner baberu_ocr_v1_2
    expect(getRecommendedModelIdsForStage('recognizeText', 'ja', 'pt-br', gtx1050)).toEqual([
      'baberu_ocr_v1_2',
    ]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'ja', 'pt-br', rtx4080)).toEqual([
      'hayai_ocr_v2_7',
    ]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'en', 'pt-br', gtx1050)).toEqual([
      'baberu_ocr_v1_2',
    ]);

    // imageEdit: flux2_klein_4b_gguf_q4 needs 8GB -> 4GB GPU steps down to 4GB model
    const lowImg = getRecommendedModelIdsForStage('imageEdit', 'all', undefined, gtx1050);
    expect(lowImg).not.toEqual(['flux2_klein_4b_gguf_q4']);
    expect(lowImg).toEqual(['flux2_klein_4b_gguf_q2']);
    expect(getRecommendedModelIdsForStage('imageEdit', 'all', undefined, rtx4080)).toEqual([
      'flux2_klein_4b_gguf_q4',
    ]);
  });

  it('steps down Japanese OCR on CPU-only hardware and honors the exact 6 GB VRAM boundary', () => {
    const cpuOnly = applyHardwareOverrides(emptyHardware(), {
      estimatedVRAM: null,
      systemRAM: 16,
      ramGB: 16,
    });
    const justBelow6Gb = applyHardwareOverrides(emptyHardware(), {
      estimatedVRAM: 5.9,
      systemRAM: 16,
    });
    const exact6Gb = applyHardwareOverrides(emptyHardware(), {
      estimatedVRAM: 6.0,
      systemRAM: 16,
    });

    expect(getRecommendedModelIdsForStage('recognizeText', 'ja', 'pt-br', cpuOnly)).toEqual([
      'baberu_ocr_v1_2',
    ]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'ja', 'pt-br', justBelow6Gb)).toEqual([
      'baberu_ocr_v1_2',
    ]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'ja', 'pt-br', exact6Gb)).toEqual([
      'hayai_ocr_v2_7',
    ]);
    expect(getRecommendedModelIdsForStage('recognizeText', 'zh-tw', 'en', cpuOnly)).toEqual([
      'ppocr_v6_medium',
    ]);
  });
});
