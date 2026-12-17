import { describe, expect, it } from 'vitest';

import {
  aioModelPresetStateV2Schema,
  createAioPresetInputSchema,
  updateAioPresetInputSchema,
} from '@/types/aioModelPresets';

const stageModels = {
  detectText: 'detector',
  recognizeText: 'ocr',
  getTranslations: 'translator',
  segmentText: 'segmenter',
  cleanImage: 'cleaner',
};

const preset = {
  id: 'preset-1',
  name: 'Japanese',
  description: '',
  sourceLanguage: 'ja',
  stageModels,
  createdAt: 1,
  updatedAt: 1,
};

describe('AIO preset schemas', () => {
  it.each(['pt-BR', 'id', 'yue', 'zh-TW', 'ast', 'ceb', 'ilo'])('preserves IDs for %s', (language) => {
    const state = aioModelPresetStateV2Schema.parse({
      version: 2,
      presets: [{ ...preset, sourceLanguage: language }],
      activePresetBySourceLanguage: { [language]: preset.id },
    });
    const code = language.toLowerCase();
    expect(state.presets).toEqual([{ ...preset, sourceLanguage: code }]);
    expect(state.activePresetBySourceLanguage).toEqual({ [code]: preset.id });
  });

  it.each(['auto', 'xx', 'constructor', 42])('rejects invalid preset language %s', (sourceLanguage) => {
    expect(createAioPresetInputSchema.safeParse({ name: 'A', stageModels, sourceLanguage }).success).toBe(false);
    expect(updateAioPresetInputSchema.safeParse({ sourceLanguage }).success).toBe(false);
    expect(aioModelPresetStateV2Schema.safeParse({
      version: 2, presets: [{ ...preset, sourceLanguage }], activePresetBySourceLanguage: {},
    }).success).toBe(false);
  });

  it('validates a consistent persisted state', () => {
    expect(
      aioModelPresetStateV2Schema.safeParse({
        version: 2,
        presets: [preset],
        activePresetBySourceLanguage: { ja: preset.id },
      }).success,
    ).toBe(true);
  });

  it('rejects duplicate preset IDs', () => {
    expect(
      aioModelPresetStateV2Schema.safeParse({
        version: 2,
        presets: [preset, { ...preset }],
        activePresetBySourceLanguage: {},
      }).success,
    ).toBe(false);
  });

  it('rejects an active preset from another language', () => {
    expect(
      aioModelPresetStateV2Schema.safeParse({
        version: 2,
        presets: [preset],
        activePresetBySourceLanguage: { en: preset.id },
      }).success,
    ).toBe(false);
  });

  it('rejects an active preset that does not exist', () => {
    expect(
      aioModelPresetStateV2Schema.safeParse({
        version: 2,
        presets: [],
        activePresetBySourceLanguage: { ja: 'missing' },
      }).success,
    ).toBe(false);
  });

  it('trims a valid preset name', () => {
    const result = createAioPresetInputSchema.parse({
      name: '  My preset  ',
      sourceLanguage: 'ja',
      stageModels,
    });

    expect(result.name).toBe('My preset');
  });

  it('rejects blank names and empty model selections', () => {
    expect(
      createAioPresetInputSchema.safeParse({
        name: ' ',
        sourceLanguage: 'ja',
        stageModels: { ...stageModels, recognizeText: '' },
      }).success,
    ).toBe(false);
  });
});
