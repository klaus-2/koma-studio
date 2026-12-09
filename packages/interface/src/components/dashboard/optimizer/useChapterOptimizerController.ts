import { hasDirectoryPicker } from '@shared/fs-access';

import type { OptimizationPreset, OptimizationRecipe } from '../../../types';
import {
  normalizeRecipe,
  PRESET_RECIPES,
  STORAGE_KEY,
  type OptimizerPersistedRecipe,
} from './optimizerRecipe';
import type { ChapterOptimizerWorkspaceState } from './ChapterOptimizerWorkspace.types';

export function readStoredOptimizerRecipe(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function resolveInitialRecipe(
  workspaceState: ChapterOptimizerWorkspaceState | null | undefined,
  storedRecipe: string | null = readStoredOptimizerRecipe(),
): OptimizationRecipe {
  if (workspaceState?.recipe) return normalizeRecipe(workspaceState.recipe);
  if (!storedRecipe) return PRESET_RECIPES['web-light'];
  try {
    const parsed = JSON.parse(storedRecipe) as OptimizerPersistedRecipe;
    return normalizeRecipe(parsed);
  } catch {
    return PRESET_RECIPES['web-light'];
  }
}

export function resolveInitialPreset(
  workspaceState: ChapterOptimizerWorkspaceState | null | undefined,
  recipe: OptimizationRecipe,
): OptimizationPreset {
  return workspaceState?.selectedPreset ?? recipe.preset;
}

export function resolveInitialActiveImageId(
  workspaceState: ChapterOptimizerWorkspaceState | null | undefined,
  images: ReadonlyArray<{ id: string }>,
): string | null {
  if (workspaceState?.activeImageId) return workspaceState.activeImageId;
  return images[0]?.id ?? null;
}

export function canSaveToFolder(): boolean {
  return typeof window !== 'undefined' && hasDirectoryPicker(window);
}
