import { isDownloadOnlyModel } from '../translation-models-registry';
import type { TranslationModel } from '../types';
import { getModelQualityBadge } from '../untested-models';
import { cleanGPUName } from './gpu-db';
import { getModelHardwareProfile } from './model-profiles';
import type {
  Grade,
  GradeInfo,
  HardwareInfo,
  MemoryProfile,
  ModelEvaluation,
  ModelStatus,
} from './types';

const MAX_IDENTICAL_GPUS = 4;
const SYSTEM_RAM_BW_GBS = 40;
const MULTI_GPU_SCALING_EFFICIENCY = 0.72;

export function usesUnifiedMemory(
  hw: Pick<HardwareInfo, 'isAppleSilicon' | 'isUnifiedMemory'>,
): boolean {
  return Boolean(hw.isAppleSilicon || hw.isUnifiedMemory);
}

export function bandwidthIsLocked(
  hw: Pick<HardwareInfo, 'isAppleSilicon' | 'isSbc'>,
): boolean {
  return Boolean(hw.isAppleSilicon || hw.isSbc);
}

export function acceleratorCount(hw: HardwareInfo): number {
  if (usesUnifiedMemory(hw) || hw.isSbc) return 1;
  const count = hw.gpuCount;
  if (!Number.isFinite(count) || count < 1) return 1;
  return Math.min(MAX_IDENTICAL_GPUS, Math.round(count));
}

export function dedicatedVramGB(hw: HardwareInfo): number | null {
  if (hw.estimatedVRAM === null || hw.estimatedVRAM <= 0) return hw.estimatedVRAM;
  return hw.estimatedVRAM * acceleratorCount(hw);
}

export function scaledBandwidth(hw: HardwareInfo): number | null {
  if (hw.memoryBandwidth === null) return null;
  const count = acceleratorCount(hw);
  if (count <= 1) return hw.memoryBandwidth;
  return Math.round(hw.memoryBandwidth * (1 + (count - 1) * MULTI_GPU_SCALING_EFFICIENCY));
}

export function evaluateModel(vramNeeded: number, hw: HardwareInfo): ModelStatus {
  if (hw.source === 'unknown') return 'unknown';

  if (usesUnifiedMemory(hw) && hw.totalUsableRAM) {
    const usable = hw.totalUsableRAM * 0.75;
    if (vramNeeded <= usable * 0.7) return 'can-run';
    if (vramNeeded <= usable) return 'tight';
    return 'cannot-run';
  }

  const vram = dedicatedVramGB(hw);
  if (vram) {
    if (vramNeeded <= vram * 0.85) return 'can-run';
    if (vramNeeded <= vram * 1.1) return 'tight';
    if (hw.systemRAM && hw.systemRAM > vram) {
      const usableRAM = hw.systemRAM * 0.7;
      if (vramNeeded <= vram + usableRAM) return 'can-run-slow';
    }
    return 'cannot-run';
  }

  if (hw.totalUsableRAM) {
    const usable = hw.totalUsableRAM * 0.7;
    if (vramNeeded <= usable * 0.7) return 'can-run';
    if (vramNeeded <= usable) return 'tight';
    return 'cannot-run';
  }

  return 'unknown';
}

export interface TokenSpeedOptions {
  residentModelGB?: number;
  isMoE?: boolean;
}

export function estimateTokensPerSecond(
  modelWorkingSetGB: number,
  hw: HardwareInfo,
  options: TokenSpeedOptions = {},
): number | null {
  if (modelWorkingSetGB <= 0) return null;
  const bandwidth = scaledBandwidth(hw);
  if (!bandwidth) return null;
  const vram = dedicatedVramGB(hw);
  const isCpuOnly = !vram && !usesUnifiedMemory(hw);
  const efficiency = isCpuOnly ? 0.45 : usesUnifiedMemory(hw) ? 0.65 : 0.7;
  const residentModelGB = Math.max(
    modelWorkingSetGB,
    options.residentModelGB ?? modelWorkingSetGB,
  );

  const ramBw = hw.ramBandwidthGbs ?? SYSTEM_RAM_BW_GBS;

  if (vram && residentModelGB > vram && hw.systemRAM) {
    if (options.isMoE) {
      const toks = (ramBw / modelWorkingSetGB) * 0.4 * 0.75;
      return Math.max(1, Math.round(toks));
    }
    const fractionVRAM = Math.min(1, vram / residentModelGB);
    const fractionRAM = 1 - fractionVRAM;
    const effectiveBW = 1 / (fractionVRAM / bandwidth + fractionRAM / ramBw);
    const toks = (effectiveBW / modelWorkingSetGB) * 0.45 * 0.75;
    return Math.max(1, Math.round(toks));
  }

  return Math.max(1, Math.round((bandwidth / modelWorkingSetGB) * efficiency));
}

export function memoryPercentage(vramNeeded: number, hw: HardwareInfo): number | null {
  if (hw.source === 'unknown') return null;
  if (usesUnifiedMemory(hw)) {
    if (!hw.totalUsableRAM) return null;
    return Math.round((vramNeeded / hw.totalUsableRAM) * 100);
  }
  const vram = dedicatedVramGB(hw) ?? hw.totalUsableRAM;
  if (!vram) return null;
  return Math.round((vramNeeded / vram) * 100);
}

function lerp(x: number, x0: number, x1: number, y0: number, y1: number): number {
  return y0 + (y1 - y0) * ((x - x0) / (x1 - x0));
}

export function computeScore(
  status: ModelStatus,
  toksPerSec: number | null,
  paramsBillions: number,
  memPct: number | null = null,
): number {
  if (status === 'cannot-run' || status === 'unknown') return 0;

  let speedScore = 0;
  if (toksPerSec !== null) {
    if (toksPerSec >= 80) speedScore = 100;
    else if (toksPerSec >= 40) speedScore = lerp(toksPerSec, 40, 80, 80, 100);
    else if (toksPerSec >= 20) speedScore = lerp(toksPerSec, 20, 40, 55, 80);
    else if (toksPerSec >= 10) speedScore = lerp(toksPerSec, 10, 20, 35, 55);
    else if (toksPerSec >= 5) speedScore = lerp(toksPerSec, 5, 10, 15, 35);
    else speedScore = lerp(Math.max(toksPerSec, 0), 0, 5, 0, 15);
  } else {
    speedScore = status === 'can-run' ? 60 : 25;
  }

  let headroomScore = 45;
  if (memPct !== null) {
    if (memPct <= 20) headroomScore = 100;
    else if (memPct <= 40) headroomScore = lerp(memPct, 20, 40, 100, 75);
    else if (memPct <= 60) headroomScore = lerp(memPct, 40, 60, 75, 45);
    else if (memPct <= 80) headroomScore = lerp(memPct, 60, 80, 45, 20);
    else headroomScore = lerp(Math.min(memPct, 100), 80, 100, 20, 0);
  }

  const qualityBonus = Math.min(12, Math.log2(Math.max(0, paramsBillions) + 1) * 2);
  const fitMultiplier = status === 'can-run-slow' ? 0.6 : status === 'tight' ? 0.75 : 1;

  return Math.round((speedScore * 0.55 + headroomScore * 0.35 + qualityBonus) * fitMultiplier);
}

export function scoreToGrade(score: number, status: ModelStatus): Grade {
  if (status === 'cannot-run') return 'F';
  if (status === 'unknown') return '?';
  if (status === 'can-run-slow') {
    return score >= 40 ? 'C' : 'D';
  }
  if (status === 'tight' && score < 20) return 'D';
  if (score >= 85) return 'S';
  if (score >= 70) return 'A';
  if (score >= 55) return 'B';
  if (score >= 40) return 'C';
  if (score >= 20) return 'D';
  return 'F';
}

export interface CoreEvaluationOptions {
  activeParamsBillions?: number;
  memoryProfile?: MemoryProfile;
  residentModelGB?: number;
  weightSizeGB?: number;
}

export interface CoreEvaluationResult {
  status: ModelStatus;
  toksPerSec: number | null;
  memPct: number | null;
  score: number;
  grade: Grade;
}

export function evaluateModelComplete(
  vramGB: number,
  hw: HardwareInfo,
  paramsBillions: number,
  options: CoreEvaluationOptions = {},
): CoreEvaluationResult {
  const requestedActive = options.activeParamsBillions;
  const activeParams =
    requestedActive && requestedActive > 0
      ? Math.min(requestedActive, paramsBillions)
      : paramsBillions;
  const isMoE = paramsBillions > 0 && activeParams < paramsBillions;
  const residentGB = Math.max(vramGB, options.residentModelGB ?? vramGB);
  const speedWorkingSetGB = isMoE
    ? Math.max(0.5, residentGB * (activeParams / paramsBillions) + 0.6)
    : Math.max(0.4, options.weightSizeGB ?? vramGB);

  const status = evaluateModel(vramGB, hw);
  const toksPerSec =
    options.memoryProfile === 'autoregressive' && status !== 'unknown' && status !== 'cannot-run'
      ? estimateTokensPerSecond(speedWorkingSetGB, hw, { residentModelGB: residentGB, isMoE })
      : null;
  const memPct = memoryPercentage(vramGB, hw);
  const score = computeScore(status, toksPerSec, paramsBillions, memPct);
  const grade = scoreToGrade(score, status);
  return { status, toksPerSec, memPct, score, grade };
}

export function getDisplayName(hw: HardwareInfo): string {
  if (hw.deviceName) return hw.deviceName;
  if (hw.gpuRenderer) return cleanGPUName(hw.gpuRenderer);
  if (hw.gpuSanitized) return 'Unknown GPU';
  return 'Unknown';
}

export const GRADES: Readonly<Record<Grade, GradeInfo>> = {
  S: { letter: 'S', labelKey: 'modelCard.compat.grade.S', color: '#22c55e', tone: 'mint' },
  A: { letter: 'A', labelKey: 'modelCard.compat.grade.A', color: '#4ade80', tone: 'mint' },
  B: { letter: 'B', labelKey: 'modelCard.compat.grade.B', color: '#a3e635', tone: 'mint' },
  C: { letter: 'C', labelKey: 'modelCard.compat.grade.C', color: '#f59e0b', tone: 'gold' },
  D: { letter: 'D', labelKey: 'modelCard.compat.grade.D', color: '#f97316', tone: 'gold' },
  F: { letter: 'F', labelKey: 'modelCard.compat.grade.F', color: '#ef4444', tone: 'crimson' },
  '?': { letter: '?', labelKey: 'modelCard.compat.grade.unknown', color: '#6b7280', tone: 'neutral' },
};

export type MemoryUsageTone = 'mint' | 'gold' | 'orange' | 'crimson';

export interface MemoryUsageStyle {
  color: string;
  tone: MemoryUsageTone;
}

export function getMemoryUsageStyle(memPct: number): MemoryUsageStyle {
  if (memPct <= 60) return { color: '#22c55e', tone: 'mint' };
  if (memPct <= 85) return { color: '#f59e0b', tone: 'gold' };
  if (memPct <= 100) return { color: '#f97316', tone: 'orange' };
  return { color: '#ef4444', tone: 'crimson' };
}

export function getToksStyle(toksPerSec: number, offloading: boolean): MemoryUsageStyle {
  if (offloading || toksPerSec < 8) return { color: '#ef4444', tone: 'crimson' };
  if (toksPerSec < 15) return { color: '#f97316', tone: 'orange' };
  if (toksPerSec < 30) return { color: '#f59e0b', tone: 'gold' };
  return { color: '#22c55e', tone: 'mint' };
}

function memorySweetSpotScore(memPct: number | null): number {
  if (memPct === null) return 0;
  if (memPct >= 25 && memPct <= 75) return 8;
  if (memPct < 25) return 4;
  if (memPct <= 90) return 0;
  return -10;
}

function statusPreference(status: ModelStatus): number {
  switch (status) {
    case 'can-run':
      return 14;
    case 'tight':
      return 3;
    case 'can-run-slow':
      return -16;
    case 'cannot-run':
      return -100;
    default:
      return 0;
  }
}

export interface EvaluateKomaModelOptions {
  readonly sourceLanguage?: string | null;
  readonly targetLanguage?: string | null;
}

const KNOWN_BROKEN_MODEL_IDS: ReadonlySet<string> = new Set([
  'hunyuan_ocr_1_5_gguf',
  'opencv_lama',
  'lama_manga_int8',
  'koharu_text_sam_ts_l',
]);

const BENCHMARKED_STAGES: ReadonlySet<string> = new Set([
  'detectText',
  'recognizeText',
  'segmentText',
  'cleanImage',
  'translation',
]);

export function isBenchmarkEligibleForRecommendation(
  model: TranslationModel,
  options?: EvaluateKomaModelOptions,
): boolean {
  if (KNOWN_BROKEN_MODEL_IDS.has(model.id)) {
    return false;
  }
  if (!BENCHMARKED_STAGES.has(model.stage)) {
    return true;
  }
  const badge = getModelQualityBadge(model.id, {
    stage: model.stage,
    downloadOnly: isDownloadOnlyModel(model),
    extension: model.modelRole === 'extension',
    sourceLanguage: options?.sourceLanguage,
    targetLanguage: options?.targetLanguage,
  });
  if (!badge || badge.kind !== 'measured') {
    return false;
  }
  if (badge.rating === 'bad') {
    return false;
  }
  if (
    badge.failedPages !== undefined &&
    badge.coveredPages !== undefined &&
    badge.coveredPages > 0 &&
    badge.failedPages / badge.coveredPages >= 0.1
  ) {
    return false;
  }
  return true;
}

function computeBenchmarkRankAdjustment(
  model: TranslationModel,
  options?: EvaluateKomaModelOptions,
): number {
  if (KNOWN_BROKEN_MODEL_IDS.has(model.id)) {
    return -50;
  }
  const badge = getModelQualityBadge(model.id, {
    stage: model.stage,
    downloadOnly: isDownloadOnlyModel(model),
    extension: model.modelRole === 'extension',
    sourceLanguage: options?.sourceLanguage,
    targetLanguage: options?.targetLanguage,
  });
  if (!badge) return 0;
  if (badge.kind === 'measured' && badge.score !== undefined) {
    const scoreBoost = badge.score * 40;
    const ratingBonus =
      badge.rating === 'excellent'
        ? 24
        : badge.rating === 'good'
          ? 18
          : badge.rating === 'ok'
            ? 12
            : -28;
    const failurePenalty =
      badge.failedPages && badge.coveredPages
        ? (badge.failedPages / badge.coveredPages) * 40
        : 0;
    const scopedBonus = badge.isScoped ? 6 : 0;
    return scoreBoost + ratingBonus + scopedBonus - failurePenalty;
  }
  return badge.overallScore !== undefined ? badge.overallScore * 10 - 12 : -14;
}

export function evaluateKomaModel(
  model: TranslationModel,
  hw: HardwareInfo,
  options?: EvaluateKomaModelOptions,
): ModelEvaluation {
  const profile = getModelHardwareProfile(model);
  const base = evaluateModelComplete(profile.vramNeededGB, hw, profile.paramsBillions, {
    activeParamsBillions: profile.activeParamsBillions,
    memoryProfile: profile.memoryProfile,
    residentModelGB: profile.residentModelGB,
    weightSizeGB: profile.weightSizeGB,
  });

  let { status, toksPerSec, memPct, score, grade } = base;
  let ramLimited = false;

  const isCpuOnly =
    hw.source !== 'unknown' &&
    hw.estimatedVRAM === null &&
    !usesUnifiedMemory(hw) &&
    hw.totalUsableRAM !== null;

  if (isCpuOnly && profile.requiresGpu) {
    if (profile.memoryProfile === 'diffusion') {
      status = 'cannot-run';
      toksPerSec = null;
      score = 0;
      grade = 'F';
    } else if (status === 'can-run' || status === 'tight') {
      status = 'can-run-slow';
      score = computeScore(status, toksPerSec, profile.paramsBillions, memPct);
      grade = scoreToGrade(score, status);
    }
  }

  const availableSystemRam = usesUnifiedMemory(hw)
    ? hw.totalUsableRAM
    : hw.systemRAM;
  if (
    hw.source !== 'unknown' &&
    status !== 'cannot-run' &&
    status !== 'unknown' &&
    availableSystemRam !== null &&
    profile.ramMinGB >= 12 &&
    profile.ramMinGB > availableSystemRam
  ) {
    ramLimited = true;
    const ratio = profile.ramMinGB / Math.max(1, availableSystemRam);
    if (ratio > 2) {
      status = 'cannot-run';
      toksPerSec = null;
      score = 0;
      grade = 'F';
    } else if (ratio > 1.35) {
      status = 'can-run-slow';
      if (toksPerSec !== null) {
        toksPerSec = Math.max(1, Math.round(toksPerSec * 0.5));
      }
      score = computeScore(status, toksPerSec, profile.paramsBillions, memPct);
      grade = scoreToGrade(score, status);
    } else if (status === 'can-run') {
      status = 'tight';
      score = computeScore(status, toksPerSec, profile.paramsBillions, memPct);
      grade = scoreToGrade(score, status);
    }
  }

  const effectiveVram =
    dedicatedVramGB(hw) ?? (usesUnifiedMemory(hw) ? hw.totalUsableRAM : null);
  const aboveHardware =
    hw.source !== 'unknown' && status !== 'unknown'
      ? (model.minVramGb !== undefined &&
          effectiveVram !== null &&
          model.minVramGb > effectiveVram) ||
        status === 'cannot-run' ||
        (profile.requiresGpu && effectiveVram === null)
      : false;

  const rank =
    score * 0.45 +
    memorySweetSpotScore(memPct) +
    statusPreference(status) +
    profile.qualityTier * 3.5 +
    computeBenchmarkRankAdjustment(model, options) +
    (model.recommended ? 4 : 0) +
    (profile.quantBits ? Math.min(profile.quantBits, 16) * 0.25 : 0) +
    (isDownloadOnlyModel(model) ? -100 : 0) +
    (model.nonCommercial ? -6 : 0);

  const spread = hw.gpuEstimated ? 0.3 : 0.2;
  const toksPerSecRange: [number, number] | null =
    toksPerSec !== null
      ? [
          Math.max(1, Math.round(toksPerSec * (1 - spread))),
          Math.max(1, Math.round(toksPerSec * (1 + spread))),
        ]
      : null;

  return {
    status,
    toksPerSec,
    toksPerSecRange,
    memPct,
    score,
    grade,
    vramNeededGB: profile.vramNeededGB,
    ramMinGB: profile.ramMinGB,
    ramLimited,
    aboveHardware,
    recommendedForHardware:
      Boolean(model.recommended) &&
      !aboveHardware &&
      isBenchmarkEligibleForRecommendation(model, options),
    rank,
  };
}

const GOOD_GRADES: ReadonlySet<Grade> = new Set(['S', 'A', 'B']);

export function evaluateAndRankStageModels(
  models: readonly TranslationModel[],
  hw: HardwareInfo,
  options?: EvaluateKomaModelOptions,
): Map<string, ModelEvaluation> {
  const results = new Map<string, ModelEvaluation>();
  for (const model of models) {
    const ev = evaluateKomaModel(model, hw, options);
    results.set(model.id, {
      ...ev,
      recommendedForHardware:
        hw.source === 'unknown'
          ? Boolean(model.recommended) && isBenchmarkEligibleForRecommendation(model, options)
          : false,
    });
  }

  if (hw.source === 'unknown') return results;

  const byStage = new Map<string, TranslationModel[]>();
  for (const model of models) {
    const group = byStage.get(model.stage);
    if (group) {
      group.push(model);
    } else {
      byStage.set(model.stage, [model]);
    }
  }

  for (const stageModels of byStage.values()) {
    const eligible = stageModels
      .filter((model) => {
        const ev = results.get(model.id);
        if (!ev) return false;
        return (
          (ev.status === 'can-run' || ev.status === 'tight') &&
          !ev.aboveHardware &&
          !isDownloadOnlyModel(model) &&
          !model.nonCommercial &&
          model.modelRole !== 'extension' &&
          isBenchmarkEligibleForRecommendation(model, options)
        );
      })
      .sort((a, b) => {
        const rankA = results.get(a.id)?.rank ?? 0;
        const rankB = results.get(b.id)?.rank ?? 0;
        if (rankB !== rankA) return rankB - rankA;
        return a.name.localeCompare(b.name);
      });

    if (eligible.length === 0) continue;

    const goodCandidates = eligible.filter((model) => {
      const grade = results.get(model.id)?.grade;
      return grade !== undefined && GOOD_GRADES.has(grade);
    });

    const limit = eligible.length >= 3 ? 2 : 1;
    const picks =
      goodCandidates.length > 0 ? goodCandidates.slice(0, limit) : eligible.slice(0, 1);

    for (const model of picks) {
      const ev = results.get(model.id);
      if (ev) {
        results.set(model.id, { ...ev, recommendedForHardware: true });
      }
    }
  }

  return results;
}
