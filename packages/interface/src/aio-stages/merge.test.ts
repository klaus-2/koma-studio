import { describe, expect, it } from 'vitest';

import {
  mergeOcrIntoRegions,
  mergeSegmentIntoRegions,
  mergeTranslationIntoRegions,
} from './merge';
import type { AioTextRegion } from '../types/dashboard.types';

const region = (id: string, overrides: Partial<AioTextRegion> = {}): AioTextRegion =>
  ({
    id,
    bbox: [0, 0, 10, 10],
    score: 1,
    source: 'detect',
    modelKey: 'm',
    ...overrides,
  }) as AioTextRegion;

describe('mergeOcrIntoRegions', () => {
  it('matches by id and fills OCR fields', () => {
    const regions = [region('a', { renderText: '   ' }), region('b')];
    const next = mergeOcrIntoRegions(regions, {
      regions: [
        {
          id: 'a',
          text: 'hi',
          score: 0.9,
          ocr_model_key: 'ocr',
          foreground_gradient: {
            angle_degrees: 45,
            start_rgb: [10, 20, 30],
            end_rgb: [40, 50, 60],
          },
        },
        { id: 'b', text: 'yo', score: 0.8, ocr_model_key: 'ocr' },
      ],
    } as never);
    expect(next[0]?.renderText).toBeUndefined();
    expect(next[0]?.recognizedText).toBe('hi');
    expect(next[0]?.detectedGradient?.angle).toBe(45);
    expect(next[1]?.recognizedText).toBe('yo');
  });

  it('falls back to index when id is missing', () => {
    const next = mergeOcrIntoRegions([region('a')], {
      regions: [{ id: 'zz', text: 'x', score: 1, ocr_model_key: 'ocr' }],
    } as never);
    expect(next[0]?.recognizedText).toBe('x');
  });

  it('skips OCR writes for text-locked regions but still normalizes renderText', () => {
    const next = mergeOcrIntoRegions(
      [
        region('a', {
          lockedFields: { text: true },
          renderText: '  ',
          recognizedText: 'kept',
          ocrScore: 0.5,
          ocrModelKey: 'kept-ocr',
        }),
        region('b', { recognizedText: 'kept' }),
      ],
      {
        regions: [
          { id: 'a', text: 'new', score: 0.9, ocr_model_key: 'new-ocr' },
          { id: 'b', text: 'new', score: 0.9, ocr_model_key: 'new-ocr' },
        ],
      } as never,
    );
    expect(next[0]?.renderText).toBeUndefined();
    expect(next[0]?.recognizedText).toBe('kept');
    expect(next[0]?.ocrScore).toBe(0.5);
    expect(next[0]?.ocrModelKey).toBe('kept-ocr');
    expect(next[0]?.detectedGradient).toBeUndefined();
    expect(next[1]?.recognizedText).toBe('new');
    expect(next[1]?.ocrModelKey).toBe('new-ocr');
  });

  it('treats a legacy locked region as text-locked for the OCR merge', () => {
    const next = mergeOcrIntoRegions(
      [region('a', { locked: true, recognizedText: 'kept' })],
      {
        regions: [{ id: 'a', text: 'new', score: 0.9, ocr_model_key: 'new-ocr' }],
      } as never,
    );
    expect(next[0]?.recognizedText).toBe('kept');
    expect(next[0]?.ocrScore).toBeUndefined();
  });

  it('does not shift text across bubbles on partial, reordered, or missing-id responses with locked text', () => {
    const regions = [
      region('a', {
        lockedFields: { text: true },
        recognizedText: 'locked-a',
        ocrScore: 0.4,
        ocrModelKey: 'kept-ocr',
      }),
      region('b', { recognizedText: 'existing-b' }),
      region('c'),
    ];
    const next = mergeOcrIntoRegions(
      regions,
      {
        regions: [
          { id: 'c', text: 'text-c', score: 0.88, ocr_model_key: 'pororo' },
          { id: 'unknown-extra', text: 'foreign', score: 0.99, ocr_model_key: 'pororo' },
          { id: 'a', text: 'overwrite-a', score: 0.95, ocr_model_key: 'pororo' },
        ],
      } as never,
      { strictIdMatch: true },
    );
    expect(next.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(next[0]?.recognizedText).toBe('locked-a');
    expect(next[0]?.ocrModelKey).toBe('kept-ocr');
    expect(next[1]?.recognizedText).toBe('existing-b');
    expect(next[2]?.recognizedText).toBe('text-c');
    expect(next[2]?.ocrModelKey).toBe('pororo');
  });

  it('does not borrow another region text by index on a partial response', () => {
    const next = mergeOcrIntoRegions(
      [region('a'), region('b')],
      {
        regions: [{ id: 'b', text: 'only-b', score: 0.91, ocr_model_key: 'ocr' }],
      } as never,
    );
    expect(next[0]?.recognizedText).toBeUndefined();
    expect(next[1]?.recognizedText).toBe('only-b');
  });

  it('converts discovered hibi_global regions into editable regions at original dimensions when seeds are empty', () => {
    const next = mergeOcrIntoRegions(
      [],
      {
        model_used: 'hibi_global',
        image_width: 400,
        image_height: 600,
        regions: [
          {
            id: 'hibi-1',
            bbox: [20, 30, 120, 90],
            text: 'Olá mundo',
            score: 0.92,
            source: 'model',
            detector_model_key: 'hibi_geometry',
            ocr_model_key: 'paddleocr_latin_v5',
            foreground_gradient: {
              angle_degrees: 90,
              start_rgb: [1, 2, 3],
              end_rgb: [4, 5, 6],
            },
          },
          {
            id: 'hibi-1',
            bbox: [20, 30, 120, 90],
            text: 'duplicate',
            score: 0.5,
            source: 'model',
            detector_model_key: 'hibi_geometry',
            ocr_model_key: 'paddleocr_latin_v5',
          },
          {
            id: 'degenerate',
            bbox: [10, 10, 10, 10],
            text: 'zero-area',
            score: 0.9,
            source: 'model',
            detector_model_key: 'hibi_geometry',
            ocr_model_key: 'paddleocr_latin_v5',
          },
        ],
      },
      {
        allowDiscovery: true,
        strictIdMatch: true,
        targetSize: { width: 800, height: 1200 },
        minRegionSize: 8,
      },
    );

    expect(next).toHaveLength(1);
    expect(next[0]?.id).toBe('hibi-1');
    expect(next[0]?.bbox).toEqual([40, 60, 240, 180]);
    expect(next[0]?.recognizedText).toBe('Olá mundo');
    expect(next[0]?.ocrModelKey).toBe('paddleocr_latin_v5');
    expect(next[0]?.detectorModelKey).toBe('hibi_geometry');
    expect(next[0]?.detectedGradient?.angle).toBe(90);
    expect(next[0]?.shape).toBeDefined();
    expect(next[0]?.renderMode).toBe('auto');
  });

  it('never appends discovered boxes when allowDiscovery is false or regions already exist', () => {
    const payload = {
      model_used: 'hibi_global',
      image_width: 400,
      image_height: 600,
      regions: [
        {
          id: 'new-box',
          bbox: [20, 30, 120, 90] as [number, number, number, number],
          text: 'extra',
          score: 0.9,
          source: 'model' as const,
          detector_model_key: 'hibi_geometry',
          ocr_model_key: 'paddleocr_en_v5',
        },
      ],
    };

    expect(mergeOcrIntoRegions([], payload)).toEqual([]);
    const existing = mergeOcrIntoRegions([region('existing')], payload, {
      allowDiscovery: true,
      strictIdMatch: true,
      targetSize: { width: 400, height: 600 },
    });
    expect(existing.map((item) => item.id)).toEqual(['existing']);
    expect(existing[0]?.recognizedText).toBeUndefined();
  });
});

describe('mergeTranslationIntoRegions', () => {
  it('replaces automatic lettering on retranslation and preserves hand-edited text', () => {
    const regions = ['Old output', 'Manual correction'].map((renderText) =>
      region(renderText, { translatedText: 'Old output', renderText }),
    );
    const payload = { regions: regions.map(({ id }) => ({
      id,
      source_text: '안 나오면 뒤진다',
      translated_text: 'New output',
      source: 'model' as const,
      detector_model_key: 'detect',
      ocr_model_key: 'ocr',
      translator_model_key: 'translate',
    })) };
    const [automatic, manual] = mergeTranslationIntoRegions(regions, payload);
    expect(automatic?.translatedText).toBe('New output');
    expect(automatic?.renderText).toBeUndefined();
    expect(manual?.renderText).toBe('Manual correction');
  });

  it('writes translation fields and clears note overlay', () => {
    const next = mergeTranslationIntoRegions(
      [region('a', { translationNoteOverlay: undefined })],
      {
        regions: [
          {
            id: 'a',
            translated_text: 'olá',
            translation_notes: 'n',
            translator_model_key: 't',
          },
        ],
      } as never,
    );
    expect(next[0]?.translatedText).toBe('olá');
    expect(next[0]?.translationNoteOverlay).toBeUndefined();
    expect(next[0]?.translatorModelKey).toBe('t');
  });

  it('copies translation_source provenance onto the merged region', () => {
    const next = mergeTranslationIntoRegions(
      [region('a'), region('b', { translationSource: 'tm' })],
      {
        regions: [
          {
            id: 'a',
            source_text: 'olá',
            translated_text: 'hi',
            source: 'model',
            detector_model_key: 'd',
            ocr_model_key: 'o',
            translator_model_key: 't',
            translation_source: 'tm',
          },
          {
            id: 'b',
            source_text: 'olá',
            translated_text: 'hello',
            source: 'model',
            detector_model_key: 'd',
            ocr_model_key: 'o',
            translator_model_key: 't',
            translation_source: null,
          },
        ],
      },
    );
    expect(next[0]?.translationSource).toBe('tm');
    expect(next[1]?.translationSource).toBeNull();
  });

  it('skips all translation-derived writes for text-locked regions', () => {
    const next = mergeTranslationIntoRegions(
      [
        region('a', {
          lockedFields: { text: true },
          recognizedText: 'kept',
          translatorModelKey: 'kept-translator',
          translationSource: 'cache',
        }),
        region('b', { recognizedText: 'old' }),
      ],
      {
        regions: [
          {
            id: 'a',
            source_text: 'original',
            translated_text: 'new',
            translation_notes: ['note'],
            source: 'model',
            detector_model_key: 'detector',
            ocr_model_key: 'ocr',
            translator_model_key: 'new-translator',
            translation_source: 'engine',
          },
          {
            id: 'b',
            source_text: 'original',
            translated_text: 'new',
            translation_notes: ['note'],
            source: 'model',
            detector_model_key: 'detector',
            ocr_model_key: 'ocr',
            translator_model_key: 'new-translator',
            translation_source: 'engine',
          },
        ],
      },
    );
    expect(next[0]?.translatedText).toBeUndefined();
    expect(next[0]?.translationNotes).toBeUndefined();
    expect(next[0]?.translatorModelKey).toBe('kept-translator');
    expect(next[0]?.translationSource).toBe('cache');
    expect(next[0]?.translationNoteOverlay).toBeUndefined();
    expect(next[1]?.translatedText).toBe('new');
    expect(next[1]?.translatorModelKey).toBe('new-translator');
    expect(next[1]?.translationSource).toBe('engine');
  });
});

describe('mergeSegmentIntoRegions', () => {
  it('writes segment boxes and mask', () => {
    const next = mergeSegmentIntoRegions([region('a')], {
      regions: [
        {
          id: 'a',
          segment_boxes: [[0, 0, 1, 1]],
          merged_boxes: [[0, 0, 2, 2]],
          segment_model_key: 's',
          mask_base64: 'm',
        },
      ],
    } as never);
    expect(next[0]?.segmentBoxes).toEqual([[0, 0, 1, 1]]);
    expect(next[0]?.maskBase64).toBe('m');
  });
});
