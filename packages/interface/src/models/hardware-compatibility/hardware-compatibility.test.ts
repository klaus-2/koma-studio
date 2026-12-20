import { describe, expect, it } from 'vitest';

import {
  AIO_LOCAL_MODELS_BY_STAGE,
  LOCAL_AIO_MODELS_REGISTRY,
} from '../translation-models-registry';
import type { AioLocalModelStage } from '../types';
import { getModelQualityBadge } from '../untested-models';
import {
  CPU_ONLY_DEVICE_KEY,
  applyHardwareOverrides,
  emptyHardware,
  estimateTokensPerSecond,
  evaluateAndRankStageModels,
  evaluateKomaModel,
  evaluateModel,
  evaluateModelComplete,
  getDeviceOverrides,
  getMemoryUsageStyle,
  getModelHardwareProfile,
  matchApple,
  matchGPU,
  matchJetsonAGXOrin,
  memoryPercentage,
  resolveHardwareFromSources,
  scoreToGrade,
  type HardwareInfo,
} from './index';

function presetHw(deviceKey: string, systemRAM?: number): HardwareInfo {
  const preset = getDeviceOverrides(deviceKey);
  if (!preset) throw new Error(`Unknown preset: ${deviceKey}`);
  return applyHardwareOverrides(emptyHardware(), {
    ...preset,
    ...(systemRAM !== undefined ? { systemRAM } : {}),
  });
}

describe('hardware-compatibility GPU DB & matching', () => {
  it('matches discrete, integrated, Apple Silicon, and Jetson hardware', () => {
    expect(matchGPU('NVIDIA GeForce RTX 4060')?.vram).toBe(8);
    expect(matchGPU('NVIDIA GeForce GTX 1050 Ti')?.vram).toBe(4);
    expect(matchGPU('AMD Radeon 780M Graphics')?.vram).toBe(0);
    expect(matchGPU('Intel Arc A770')?.vram).toBe(16);
    expect(matchApple('Apple M3 Pro')?.bw).toBe(150);
    expect(matchJetsonAGXOrin('NVIDIA Jetson AGX Orin 64GB')?.ram).toBe(64);
  });

  it('resolves backend device info and keeps jsdom CPU-without-RAM as unknown', () => {
    const unknown = resolveHardwareFromSources({
      deviceInfo: {
        name: 'CPU',
        has_gpu: false,
        provider: 'CPUExecutionProvider',
        vram_gb: null,
      },
      runtimeState: null,
      browserHw: null,
    });
    expect(unknown.source).toBe('unknown');

    const cpuWithRam = resolveHardwareFromSources({
      deviceInfo: {
        name: 'CPU',
        has_gpu: false,
        provider: 'CPUExecutionProvider',
        vram_gb: null,
        system_ram_gb: 16,
      },
      runtimeState: null,
      browserHw: null,
    });
    expect(cpuWithRam.source).toBe('backend');
    expect(cpuWithRam.totalUsableRAM).toBe(16);

    const rtx4060 = resolveHardwareFromSources({
      deviceInfo: {
        name: 'NVIDIA GeForce RTX 4060',
        has_gpu: true,
        provider: 'CUDAExecutionProvider',
        vram_gb: 7.99,
        system_ram_gb: 32,
      },
      runtimeState: null,
      browserHw: null,
    });
    expect(rtx4060.source).toBe('backend');
    expect(rtx4060.estimatedVRAM).toBe(8);
    expect(rtx4060.memoryBandwidth).toBe(272);
    expect(rtx4060.systemRAM).toBe(32);
  });
});

describe('canirun.ai core evaluation formulas', () => {
  it('evaluates discrete GPU VRAM fit, tight fit, CPU offload, and cannot-run', () => {
    const hw = presetHw('gpu:RTX 4060', 32); // 8 GB VRAM, 32 GB RAM
    expect(evaluateModel(4, hw)).toBe('can-run');
    expect(evaluateModel(8, hw)).toBe('tight');
    expect(evaluateModel(14, hw)).toBe('can-run-slow');
    expect(evaluateModel(64, hw)).toBe('cannot-run');
  });

  it('scales VRAM and sub-linear bandwidth with multi-GPU count', () => {
    const single = presetHw('gpu:RTX 4090', 64);
    const dual = applyHardwareOverrides(single, { gpuCount: 2 });
    const eight = applyHardwareOverrides(single, { gpuCount: 8 });
    expect(memoryPercentage(24, single)).toBe(100);
    expect(memoryPercentage(24, dual)).toBe(50);
    const singleToks = estimateTokensPerSecond(12, single);
    const dualToks = estimateTokensPerSecond(12, dual);
    const eightToks = estimateTokensPerSecond(12, eight);
    expect(singleToks).not.toBeNull();
    expect(dualToks).toBeGreaterThan(singleToks ?? 0);
    expect(dualToks).toBeLessThan((singleToks ?? 0) * 2);
    expect(eightToks).toBeLessThan((singleToks ?? 0) * 4);
  });

  it('evaluates Apple Silicon unified memory and suppresses tok/s for diffusion', () => {
    const m4Max = presetHw('apple:m4 max');
    const llm = evaluateModelComplete(8, m4Max, 7, { memoryProfile: 'autoregressive' });
    const diff = evaluateModelComplete(8, m4Max, 4, { memoryProfile: 'diffusion' });
    expect(llm.status).toBe('can-run');
    expect(llm.toksPerSec).toBeGreaterThan(20);
    expect(diff.toksPerSec).toBeNull();
    expect(scoreToGrade(0, 'cannot-run')).toBe('F');
    expect(scoreToGrade(0, 'unknown')).toBe('?');
  });

  it('maps memory usage percentage to green, amber, orange, and red tones', () => {
    expect(getMemoryUsageStyle(25)).toEqual({ color: '#22c55e', tone: 'mint' });
    expect(getMemoryUsageStyle(60)).toEqual({ color: '#22c55e', tone: 'mint' });
    expect(getMemoryUsageStyle(75)).toEqual({ color: '#f59e0b', tone: 'gold' });
    expect(getMemoryUsageStyle(85)).toEqual({ color: '#f59e0b', tone: 'gold' });
    expect(getMemoryUsageStyle(95)).toEqual({ color: '#f97316', tone: 'orange' });
    expect(getMemoryUsageStyle(100)).toEqual({ color: '#f97316', tone: 'orange' });
    expect(getMemoryUsageStyle(150)).toEqual({ color: '#ef4444', tone: 'crimson' });
    expect(getMemoryUsageStyle(400)).toEqual({ color: '#ef4444', tone: 'crimson' });
  });
});

describe('all 7 KŌMA Studio stages catalog coverage', () => {
  const tiers: ReadonlyArray<[string, HardwareInfo]> = [
    ['CPU-only 16GB', presetHw(CPU_ONLY_DEVICE_KEY, 16)],
    ['GTX 1050 Ti 4GB', presetHw('gpu:GTX 1050 Ti', 16)],
    ['RTX 4060 8GB', presetHw('gpu:RTX 4060', 16)],
    ['RTX 4090 24GB', presetHw('gpu:RTX 4090', 64)],
    ['Apple M4 Max 36GB', presetHw('apple:m4 max')],
    ['Unknown', emptyHardware()],
  ];

  it('produces valid finite profiles and evaluations for every model in the registry', () => {
    for (const model of LOCAL_AIO_MODELS_REGISTRY) {
      const profile = getModelHardwareProfile(model);
      expect(profile.vramNeededGB).toBeGreaterThan(0);
      for (const [, hw] of tiers) {
        const ev = evaluateKomaModel(model, hw);
        expect(Number.isFinite(ev.score)).toBe(true);
        expect(Number.isFinite(ev.rank)).toBe(true);
      }
    }
  });

  it('recommends hardware-appropriate, benchmark-aligned models across all 7 stages', () => {
    const stages = Object.keys(AIO_LOCAL_MODELS_BY_STAGE) as AioLocalModelStage[];
    expect(stages.length).toBe(7);

    const gtx1050 = presetHw('gpu:GTX 1050 Ti', 16);
    const rtx4090 = presetHw('gpu:RTX 4090', 64);

    for (const stage of stages) {
      const models = AIO_LOCAL_MODELS_BY_STAGE[stage];
      const lowEval = evaluateAndRankStageModels(models, gtx1050);
      const highEval = evaluateAndRankStageModels(models, rtx4090);

      const lowRecs = models.filter((m) => lowEval.get(m.id)?.recommendedForHardware);
      const highRecs = models.filter((m) => highEval.get(m.id)?.recommendedForHardware);

      if (stage === 'translation') {
        expect(lowRecs).toHaveLength(0);
        expect(highRecs).toHaveLength(0);
      } else {
        expect(lowRecs.length).toBeGreaterThanOrEqual(1);
        expect(highRecs.length).toBeGreaterThanOrEqual(1);
      }
      for (const rec of lowRecs) {
        expect(lowEval.get(rec.id)?.aboveHardware).toBe(false);
      }
    }

    const transModels = AIO_LOCAL_MODELS_BY_STAGE.translation;
    const lowEsEn = evaluateAndRankStageModels(transModels, gtx1050, {
      sourceLanguage: 'es',
      targetLanguage: 'en',
    });
    expect(lowEsEn.get('hy_mt3_1_8b')?.recommendedForHardware).toBe(true);
    expect(lowEsEn.get('nllb-200-600m-int8')?.recommendedForHardware).toBe(false);

    const highIdEn = evaluateAndRankStageModels(transModels, rtx4090, {
      sourceLanguage: 'id',
      targetLanguage: 'en',
    });
    expect(highIdEn.get('index_translate_9b')?.recommendedForHardware).toBe(true);

    const imageEditModels = AIO_LOCAL_MODELS_BY_STAGE.imageEdit;
    const lowImg = evaluateAndRankStageModels(imageEditModels, gtx1050);
    expect(lowImg.get('qwen_image_edit_2511')?.aboveHardware).toBe(true);
    expect(lowImg.get('qwen_image_edit_2511')?.recommendedForHardware).toBe(false);
    expect(lowImg.get('flux2_klein_4b_gguf_q2')?.aboveHardware).toBe(false);
  });

  it('never marks any BAD or untested model as REC in benchmarked stages across languages and hardware tiers', () => {
    const benchmarkedStages: ReadonlyArray<AioLocalModelStage> = [
      'detectText',
      'recognizeText',
      'segmentText',
      'cleanImage',
      'translation',
    ];
    const ocrLanguages: ReadonlyArray<string | null> = [
      null,
      'en',
      'ja',
      'ko',
      'zh-tw',
      'pt-br',
      'es',
      'id',
      'de',
      'ru',
      'fr',
    ];
    const translationPairs: ReadonlyArray<readonly [string | null, string | null]> = [
      [null, null],
      ['ja', 'en'],
      ['ja', 'pt-br'],
      ['en', 'pt-br'],
      ['ko', 'en'],
      ['ko', 'pt-br'],
      ['es', 'en'],
      ['es', 'pt-br'],
      ['id', 'en'],
      ['id', 'pt-br'],
      ['de', 'en'],
      ['zh-tw', 'en'],
    ];

    for (const [, hw] of tiers) {
      for (const stage of benchmarkedStages) {
        const models = AIO_LOCAL_MODELS_BY_STAGE[stage];
        const scopes: ReadonlyArray<readonly [string | null, string | null]> =
          stage === 'recognizeText'
            ? ocrLanguages.map((lang) => [lang, null] as const)
            : stage === 'translation'
              ? translationPairs
              : [[null, null] as const];

        for (const [sourceLanguage, targetLanguage] of scopes) {
          const evs = evaluateAndRankStageModels(models, hw, {
            sourceLanguage,
            targetLanguage,
          });
          for (const model of models) {
            if (!evs.get(model.id)?.recommendedForHardware) continue;
            const badge = getModelQualityBadge(model.id, {
              stage: model.stage,
              sourceLanguage,
              targetLanguage,
            });
            expect(badge?.kind).toBe('measured');
            expect(badge?.rating).not.toBe('bad');
          }
        }
      }
    }

    const gtx1050 = presetHw('gpu:GTX 1050 Ti', 16);
    const enOcr = evaluateAndRankStageModels(AIO_LOCAL_MODELS_BY_STAGE.recognizeText, gtx1050, {
      sourceLanguage: 'en',
    });
    expect(enOcr.get('baberu_ocr_v1_2')?.recommendedForHardware).toBe(true);
    expect(enOcr.get('ppocr_v6_medium')?.recommendedForHardware).toBe(false);
    expect(enOcr.get('paddleocr_en_v5')?.recommendedForHardware).toBe(false);

    const detect = evaluateAndRankStageModels(AIO_LOCAL_MODELS_BY_STAGE.detectText, gtx1050);
    expect(detect.get('font_rtdetr_v2')?.recommendedForHardware).toBe(true);
    expect(detect.get('koharu_layout_highres')?.recommendedForHardware).toBe(false);
    expect(detect.get('pp_doclayout_v3')?.recommendedForHardware).toBe(false);

    const allStages = evaluateAndRankStageModels(LOCAL_AIO_MODELS_REGISTRY, gtx1050);
    expect(allStages.get('font_rtdetr_v2')?.recommendedForHardware).toBe(true);
    expect(allStages.get('ctd_text_seg')?.recommendedForHardware).toBe(true);
    expect(allStages.get('lama_manga')?.recommendedForHardware).toBe(true);
  });

  it('never estimates faster tok/s for offloading MoE models than fitting dense models on 4GB VRAM', () => {
    const gtx1050 = presetHw('gpu:GTX 1050 Ti', 16);
    const trans = AIO_LOCAL_MODELS_BY_STAGE.translation;
    const findModel = (id: string) => {
      const m = trans.find((item) => item.id === id);
      if (!m) throw new Error(`Missing model ${id}`);
      return m;
    };

    const galtransl = evaluateKomaModel(findModel('galtransl_v4_4b'), gtx1050);
    const hy7b = evaluateKomaModel(findModel('hy_mt3_7b'), gtx1050);
    const hy30bMoe = evaluateKomaModel(findModel('hy_mt3_30b_a3b'), gtx1050);
    const gemma26bMoe = evaluateKomaModel(findModel('gemma4_26b_a4b_mt'), gtx1050);

    expect(galtransl.toksPerSec).toBeGreaterThan(hy7b.toksPerSec ?? 0);
    expect(galtransl.toksPerSec).toBeGreaterThan(hy30bMoe.toksPerSec ?? 0);
    expect(galtransl.toksPerSec).toBeGreaterThan(gemma26bMoe.toksPerSec ?? 0);
    expect(hy30bMoe.toksPerSec ?? 0).toBeLessThan(10);
    expect(gemma26bMoe.toksPerSec ?? 0).toBeLessThan(10);
  });

  it('respects benchmark evidence and language scope when ranking models', () => {
    const rtx4060 = presetHw('gpu:RTX 4060', 32);
    const ocrModels = AIO_LOCAL_MODELS_BY_STAGE.recognizeText;

    const enEval = evaluateAndRankStageModels(ocrModels, rtx4060, { sourceLanguage: 'en' });
    expect(enEval.get('baberu_ocr_v1_2')?.recommendedForHardware).toBe(true);
    expect(enEval.get('meiki_ocr')?.recommendedForHardware).toBe(false);
    expect(enEval.get('hunyuan_ocr_1_5_gguf')?.recommendedForHardware).toBe(false);
    expect(enEval.get('baberu_ocr_v1_2')?.rank ?? 0).toBeGreaterThan(
      enEval.get('paddleocr_en_v5')?.rank ?? 0,
    );

    const jaEval = evaluateAndRankStageModels(ocrModels, rtx4060, { sourceLanguage: 'ja' });
    expect(jaEval.get('hayai_ocr_v2_7')?.recommendedForHardware).toBe(true);
    expect(jaEval.get('meiki_ocr')?.recommendedForHardware).toBe(false);

    const cleanEval = evaluateAndRankStageModels(AIO_LOCAL_MODELS_BY_STAGE.cleanImage, rtx4060);
    expect(cleanEval.get('opencv_lama')?.recommendedForHardware).toBe(false);
    expect(cleanEval.get('lama_manga_int8')?.recommendedForHardware).toBe(false);
    expect(cleanEval.get('lama_manga')?.recommendedForHardware).toBe(true);
  });
});
