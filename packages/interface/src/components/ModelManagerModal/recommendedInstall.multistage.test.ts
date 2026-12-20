import { describe, expect, it } from 'vitest';

import { buildInstallState, createMockModel } from '../../models/model-install-fixtures';
import type { AioLocalModelStage, InstallAllSummary, ModelInstallState } from '../../models/types';
import {
  ALL_AIO_LOCAL_STAGES,
  buildMultiStageInstallSummary,
  buildScopedInstallSummary,
} from './recommendedInstall';

const makeEntry = (
  id: string,
  stage: AioLocalModelStage,
  status: ModelInstallState['status'] = 'not_installed',
): ModelInstallState => buildInstallState({ ...createMockModel(id), stage }, status);

const estimateBytes = (model: { id: string }): number =>
  model.id === 'hayai_ocr_v2_7' ? 300 : 500;

const EMPTY_SUMMARY: InstallAllSummary = {
  totalBytes: 0,
  requiredBytes: 0,
  eligibleModelIds: [],
};

describe('buildMultiStageInstallSummary', () => {
  it('returns an empty summary when no stages are provided', () => {
    const summary = buildMultiStageInstallSummary(
      { hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText') },
      [],
      'ja',
      'en',
      estimateBytes,
    );
    expect(summary).toEqual(EMPTY_SUMMARY);
  });

  it('matches buildScopedInstallSummary for a single stage', () => {
    const entries = {
      hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText'),
      baberu_ocr_v1_2: makeEntry('baberu_ocr_v1_2', 'recognizeText'),
    };
    const multi = buildMultiStageInstallSummary(
      entries,
      ['recognizeText'],
      'ja',
      'en',
      estimateBytes,
    );
    const scoped = buildScopedInstallSummary(
      entries,
      'recognizeText',
      'ja',
      'en',
      EMPTY_SUMMARY,
      estimateBytes,
    );
    expect(multi).toEqual(scoped);
  });

  it('aggregates stages and dedupes repeated ids preserving the first occurrence', () => {
    const entries = {
      hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText'),
      font_rtdetr_v2: makeEntry('font_rtdetr_v2', 'detectText'),
      ctd_text_seg: makeEntry('ctd_text_seg', 'segmentText'),
      lama_manga: makeEntry('lama_manga', 'cleanImage'),
      baberu_ocr_v1_2: makeEntry('baberu_ocr_v1_2', 'recognizeText'),
    };
    const summary = buildMultiStageInstallSummary(
      entries,
      ['recognizeText', 'detectText', 'recognizeText', 'segmentText', 'cleanImage'],
      'ja',
      'en',
      estimateBytes,
    );

    expect(summary.eligibleModelIds).toEqual([
      'hayai_ocr_v2_7',
      'font_rtdetr_v2',
      'ctd_text_seg',
      'lama_manga',
    ]);
    expect(summary.totalBytes).toBe(300 + 500 + 500 + 500);
    expect(summary.requiredBytes).toBe(summary.totalBytes);
  });

  it('applies the modal language parameters to every stage', () => {
    const entries = {
      hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText'),
      baberu_ocr_v1_2: makeEntry('baberu_ocr_v1_2', 'recognizeText'),
    };

    expect(
      buildMultiStageInstallSummary(entries, ['recognizeText'], 'ja', 'en', estimateBytes)
        .eligibleModelIds,
    ).toEqual(['hayai_ocr_v2_7']);
    expect(
      buildMultiStageInstallSummary(entries, ['recognizeText'], 'en', 'en', estimateBytes)
        .eligibleModelIds,
    ).toEqual(['baberu_ocr_v1_2']);
  });

  it('installs across all six stages even when a single-stage filter would scope the modal', () => {
    const entries = {
      sugoi_v4_ja_en_ct2: makeEntry('sugoi_v4_ja_en_ct2', 'translation'),
      font_rtdetr_v2: makeEntry('font_rtdetr_v2', 'detectText'),
      hayai_ocr_v2_7: makeEntry('hayai_ocr_v2_7', 'recognizeText'),
      ctd_text_seg: makeEntry('ctd_text_seg', 'segmentText'),
      lama_manga: makeEntry('lama_manga', 'cleanImage'),
      waifu2x_mock: makeEntry('waifu2x_mock', 'enhanceImage'),
    };

    const scopedToRecognize = buildScopedInstallSummary(
      entries,
      'recognizeText',
      'ja',
      'en',
      EMPTY_SUMMARY,
      estimateBytes,
    );
    expect(scopedToRecognize.eligibleModelIds).toEqual(['hayai_ocr_v2_7']);

    const multi = buildMultiStageInstallSummary(
      entries,
      ALL_AIO_LOCAL_STAGES,
      'ja',
      'en',
      estimateBytes,
    );

    expect(multi.eligibleModelIds).toEqual([
      'sugoi_v4_ja_en_ct2',
      'font_rtdetr_v2',
      'hayai_ocr_v2_7',
      'ctd_text_seg',
      'lama_manga',
      'waifu2x_mock',
    ]);
    expect(multi.totalBytes).toBe(300 + 500 + 500 + 500 + 500 + 500);
    expect(multi.requiredBytes).toBe(multi.totalBytes);
  });

  it('excludes ineligible statuses but keeps uncurated stages eligible', () => {
    const entries = {
      installed_ocr: makeEntry('hayai_ocr_v2_7', 'recognizeText', 'installed'),
      waifu2x_mock: makeEntry('waifu2x_mock', 'enhanceImage'),
    };
    const summary = buildMultiStageInstallSummary(
      entries,
      ['recognizeText', 'enhanceImage'],
      'ja',
      'en',
      estimateBytes,
    );

    expect(summary.eligibleModelIds).toEqual(['waifu2x_mock']);
    expect(summary.totalBytes).toBe(500);
  });

  it('exposes the six selectable AIO stages in pipeline order', () => {
    expect(ALL_AIO_LOCAL_STAGES).toEqual([
      'translation',
      'detectText',
      'recognizeText',
      'segmentText',
      'cleanImage',
      'enhanceImage',
    ]);
  });
});
