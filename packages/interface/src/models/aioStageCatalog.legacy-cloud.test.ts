import { describe, expect, it } from 'vitest';

import {
  buildAioStageCatalog,
  DEFAULT_AIO_STAGE_OPTIONS,
  HIBI_GLOBAL_OCR_MODEL_KEY,
  HIBI_GOOGLE_LENS_MODEL_KEY,
  HIBI_OCR_SPACE_MODEL_KEY,
  isStageOptionSelectable,
  LEGACY_CLOUD_STAGE_OPTION_KEYS,
  parseOcrServiceAvailability,
} from './aioStageCatalog';
import { dropLegacyCloudStageSelection, useAioPipelineStore } from '../pages/dashboard/stores/aio-pipeline-store';
import { isCloudOcrModelKey, isRemoteHibiOcrModelKey } from '../utils/customLlm';
import { getLocalAioModelById } from './translation-models-registry';
import type { ModelInstallState } from './types';

const selection = {
  detectText: 'font_rtdetr_v2',
  recognizeText: 'hayai_ocr_v2_7',
  getTranslations: 'google_translate',
  segmentText: 'baka_content_cc',
  cleanImage: 'aot',
};

describe('legacy cloud stage options', () => {
  it('keeps the legacy cloud models out of the OCR and translation selects', () => {
    expect(LEGACY_CLOUD_STAGE_OPTION_KEYS.has('gpt_4_1_mini')).toBe(true);
    expect(LEGACY_CLOUD_STAGE_OPTION_KEYS.has('gpt_4_1_mini_ocr')).toBe(true);
    const listed = [
      ...DEFAULT_AIO_STAGE_OPTIONS.recognizeText,
      ...DEFAULT_AIO_STAGE_OPTIONS.getTranslations,
    ].map((option) => option.key);
    expect(listed.filter((key) => LEGACY_CLOUD_STAGE_OPTION_KEYS.has(key))).toEqual([]);
  });

  it('resets a saved legacy OCR or translation selection to the defaults', () => {
    expect(
      dropLegacyCloudStageSelection({
        ...selection,
        recognizeText: 'gpt_4_1_mini_ocr',
        getTranslations: 'gpt_4_1_mini',
      }),
    ).toEqual(selection);
  });

  it('keeps a selection without legacy keys untouched', () => {
    const custom = { ...selection, getTranslations: 'custom:profile-1' };
    expect(dropLegacyCloudStageSelection(custom)).toBe(custom);
  });

  it('applies the reset through the store setter', () => {
    useAioPipelineStore.getState().setAioStageSelection((previous) => ({
      ...previous,
      getTranslations: 'claude_3_5_haiku',
    }));
    expect(useAioPipelineStore.getState().aioStageSelection.getTranslations).toBe('google_translate');
  });

  it('keeps hibi_global and explicit remote Hibi OCR services out of the legacy cloud drop list', () => {
    for (const key of [
      HIBI_GLOBAL_OCR_MODEL_KEY,
      HIBI_OCR_SPACE_MODEL_KEY,
      HIBI_GOOGLE_LENS_MODEL_KEY,
    ]) {
      expect(LEGACY_CLOUD_STAGE_OPTION_KEYS.has(key)).toBe(false);
      const next = { ...selection, recognizeText: key };
      expect(dropLegacyCloudStageSelection(next)).toBe(next);
    }

    expect(isCloudOcrModelKey(HIBI_GLOBAL_OCR_MODEL_KEY)).toBe(false);
    expect(isRemoteHibiOcrModelKey(HIBI_GLOBAL_OCR_MODEL_KEY)).toBe(false);
    expect(isCloudOcrModelKey(HIBI_OCR_SPACE_MODEL_KEY)).toBe(true);
    expect(isRemoteHibiOcrModelKey(HIBI_OCR_SPACE_MODEL_KEY)).toBe(true);
    expect(isCloudOcrModelKey(HIBI_GOOGLE_LENS_MODEL_KEY)).toBe(true);
    expect(isRemoteHibiOcrModelKey(HIBI_GOOGLE_LENS_MODEL_KEY)).toBe(true);
  });

  it('derives hibi_global and remote Hibi OCR availability and scopes auto source to hibi_global', () => {
    const mangaModel = getLocalAioModelById('manga_ocr');
    if (!mangaModel) throw new Error('Expected manga_ocr in local registry');
    const entries: Record<string, ModelInstallState> = {
      manga_ocr: {
        model: mangaModel,
        status: 'installed',
        installedVersion: mangaModel.version,
        availableVersion: mangaModel.version,
        installedAt: null,
        checksumSHA256: null,
        updateAvailable: false,
        error: null,
        errorCode: null,
        progress: null,
        incomplete: false,
      },
    };

    const availability = parseOcrServiceAvailability({
      models: [
        { key: 'hibi_ocr_space', available: true },
        { key: 'hibi_google_lens', available: false },
      ],
    });
    expect(availability).toEqual({
      hibi_ocr_space: true,
      hibi_google_lens: false,
    });

    const catalog = buildAioStageCatalog({
      sourceLanguage: 'auto',
      localModelEntries: entries,
      ocrServiceAvailability: availability ?? {},
    });
    const hibiGlobal = catalog.recognizeText.find((o) => o.key === HIBI_GLOBAL_OCR_MODEL_KEY);
    const ocrSpace = catalog.recognizeText.find((o) => o.key === HIBI_OCR_SPACE_MODEL_KEY);
    const googleLens = catalog.recognizeText.find((o) => o.key === HIBI_GOOGLE_LENS_MODEL_KEY);

    expect(hibiGlobal?.available).toBe(true);
    expect(hibiGlobal?.supportsAutoSource).toBe(true);
    expect(isStageOptionSelectable(hibiGlobal, entries)).toBe(true);
    expect(ocrSpace?.available).toBe(true);
    expect(isStageOptionSelectable(ocrSpace, entries)).toBe(true);
    expect(googleLens?.available).toBe(false);
    expect(isStageOptionSelectable(googleLens, entries)).toBe(false);

    const store = useAioPipelineStore.getState();
    store.setAioStageSelection((prev) => ({ ...prev, recognizeText: HIBI_GLOBAL_OCR_MODEL_KEY }));
    store.setAioSrcLang('auto');
    expect(useAioPipelineStore.getState().aioSrcLang).toBe('auto');

    store.setAioStageSelection((prev) => ({ ...prev, recognizeText: 'manga_ocr' }));
    expect(useAioPipelineStore.getState().aioSrcLang).toBe('ja');
  });
});
