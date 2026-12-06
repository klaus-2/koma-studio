import type {
  CompatibilityFilter,
  ModelEvaluation,
  ModelSortOrder,
} from '../../models/hardware-compatibility';
import { modelSupportsLanguage } from '../../models/translation-models-registry';
import type { ModelFilterState, ModelInstallState } from '../../models/types';

export const statusMatchesFilter = (
  entry: ModelInstallState,
  status: ModelFilterState['status'],
): boolean => {
  if (status === 'all') return true;
  if (status === 'installed') {
    return entry.status === 'installed' || entry.status === 'update_available';
  }
  if (status === 'update_available') return entry.status === 'update_available';
  return (
    entry.status === 'not_installed' ||
    entry.status === 'failed' ||
    entry.status === 'incomplete'
  );
};

export const languageMatchesFilter = (
  entry: ModelInstallState,
  sourceLang: string,
  targetLang: string = 'all',
): boolean => {
  const effectiveSource = sourceLang === 'all' ? '*' : sourceLang;
  const effectiveTarget =
    entry.model.stage === 'translation' && targetLang !== 'all'
      ? targetLang
      : '*';
  return modelSupportsLanguage(entry.model, effectiveSource, effectiveTarget);
};

export const compatibilityMatchesFilter = (
  ev: ModelEvaluation | undefined,
  filter: CompatibilityFilter,
): boolean => {
  if (filter === 'all' || !ev) return true;
  if (filter === 'recommended') return ev.recommendedForHardware && !ev.aboveHardware;
  return (
    ev.status === 'can-run' ||
    ev.status === 'tight' ||
    ev.status === 'can-run-slow' ||
    ev.status === 'unknown'
  );
};

export const sortEntriesByOrder = (
  list: ModelInstallState[],
  evaluations: Map<string, ModelEvaluation>,
  order: ModelSortOrder,
): ModelInstallState[] =>
  [...list].sort((a, b) => {
    const evA = evaluations.get(a.model.id);
    const evB = evaluations.get(b.model.id);
    if (order === 'name') return a.model.name.localeCompare(b.model.name);
    if (order === 'vram_asc') {
      const diff = (evA?.vramNeededGB ?? 0) - (evB?.vramNeededGB ?? 0);
      return diff !== 0 ? diff : a.model.name.localeCompare(b.model.name);
    }
    if (order === 'grade') {
      const diff = (evB?.score ?? 0) - (evA?.score ?? 0);
      return diff !== 0 ? diff : (evB?.rank ?? 0) - (evA?.rank ?? 0);
    }
    const recDiff =
      Number(Boolean(evB?.recommendedForHardware && !evB.aboveHardware)) -
      Number(Boolean(evA?.recommendedForHardware && !evA.aboveHardware));
    if (recDiff !== 0) return recDiff;
    const rankDiff = (evB?.rank ?? 0) - (evA?.rank ?? 0);
    return rankDiff !== 0 ? rankDiff : a.model.name.localeCompare(b.model.name);
  });
