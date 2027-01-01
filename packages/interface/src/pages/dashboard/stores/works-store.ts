import { useEffect } from 'react';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';

import { clampGlossary, type GlossaryTerm } from '../../../utils/glossary';
import { isRecord } from '../../../utils/guards';
import { useImageCollectionStore } from './image-collection-store';

export type CharacterRegister = 'formal' | 'informal' | 'neutral';

export interface WorkCharacterProfile {
  id: string;
  name: string;
  pronouns: string;
  register: CharacterRegister;
  portraitDataUrl?: string;
}

export interface PendingGlossaryCandidate {
  id: string;
  category: string;
  source: string;
  target: string;
  aliases: string[];
  note: string;
}

export interface WorkRecord {
  id: string;
  name: string;
  chapterLabels: string[];
  terms: GlossaryTerm[];
  characters?: WorkCharacterProfile[];
  pendingGlossary?: PendingGlossaryCandidate[];
}

export type GlossarySelection = 'auto' | 'global' | { workId: string };

export function resolveGlossaryWork(works: readonly WorkRecord[], selection: GlossarySelection, label: string) {
  if (selection === 'global') return undefined;
  return selection === 'auto'
    ? works.find((work) => work.chapterLabels.includes(label))
    : works.find((work) => work.id === selection.workId);
}

export interface WorksStore {
  works: WorkRecord[];
  glossarySelection: GlossarySelection;
  setGlossarySelection: (selection: GlossarySelection) => void;

  createWork: (name: string) => string | null;
  renameWork: (workId: string, name: string) => void;
  deleteWork: (workId: string) => void;
  assignChapterToWork: (chapterLabel: string, workId: string | null) => void;
  setWorkTerms: (workId: string, terms: GlossaryTerm[]) => void;
  setWorkCharacters: (workId: string, characters: WorkCharacterProfile[]) => void;
  setPendingGlossary: (workId: string, candidates: PendingGlossaryCandidate[]) => void;
  acceptPendingGlossary: (workId: string, candidateId: string) => void;
  dismissPendingGlossary: (workId: string, candidateId: string) => void;
}

const WORKS_STORAGE_KEY = 'koma-studio.works.v1';

const isBrowser = (): boolean => typeof window !== 'undefined';

const sanitizeWorkRecords = (value: unknown): WorkRecord[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: unknown[] = value;
  const records: WorkRecord[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = String(entry.id ?? '').trim();
    const name = String(entry.name ?? '').trim();
    if (!id || !name) continue;
    const rawLabels: unknown[] = Array.isArray(entry.chapterLabels)
      ? entry.chapterLabels
      : [];
    const chapterLabels = rawLabels
      .map((label) => String(label ?? '').trim())
      .filter((label) => label.length > 0);
    records.push({
      id,
      name,
      chapterLabels,
      terms: clampGlossary(entry.terms),
    });
  }
  return records;
};

const loadPersistedWorks = (): WorkRecord[] => {
  if (!isBrowser()) {
    return [];
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(window.localStorage.getItem(WORKS_STORAGE_KEY) ?? 'null');
  } catch (error) {
    console.warn('Failed to parse persisted works registry.', error);
    return [];
  }
  return sanitizeWorkRecords(parsed);
};

const persistWorks = (works: WorkRecord[]): void => {
  if (!isBrowser()) {
    return;
  }
  try {
    window.localStorage.setItem(WORKS_STORAGE_KEY, JSON.stringify(works));
  } catch (error) {
    console.warn('Failed to persist the works registry.', error);
  }
};

export const useWorksStore = create<WorksStore>()(
  devtools(
    (set) => ({
      works: loadPersistedWorks(),
      glossarySelection: 'auto',
      setGlossarySelection: (glossarySelection) => set({ glossarySelection }),

      createWork: (name) => {
        const trimmed = name.trim();
        if (!trimmed) {
          return null;
        }
        const id = crypto.randomUUID();
        set((state) => ({
          works: [
            ...state.works,
            { id, name: trimmed, chapterLabels: [], terms: [] },
          ],
        }));
        return id;
      },
      renameWork: (workId, name) =>
        set((state) => {
          const trimmed = name.trim();
          if (!trimmed) {
            return state;
          }
          return {
            works: state.works.map((work) =>
              work.id === workId ? { ...work, name: trimmed } : work,
            ),
          };
        }),
      deleteWork: (workId) =>
        set((state) => ({
          glossarySelection: typeof state.glossarySelection === 'object' && state.glossarySelection.workId === workId
            ? 'auto' : state.glossarySelection,
          works: state.works.filter((work) => work.id !== workId),
        })),
      assignChapterToWork: (chapterLabel, workId) =>
        set((state) => {
          const label = chapterLabel.trim();
          if (!label) {
            return state;
          }
          return {
            works: state.works.map((work) => {
              const hasLabel = work.chapterLabels.includes(label);
              const shouldHave = work.id === workId;
              if (hasLabel === shouldHave) {
                return work;
              }
              return {
                ...work,
                chapterLabels: shouldHave
                  ? [...work.chapterLabels, label]
                  : work.chapterLabels.filter(
                      (existing) => existing !== label,
                    ),
              };
            }),
          };
        }),
      setWorkTerms: (workId, terms) =>
        set((state) => ({
          works: state.works.map((work) =>
            work.id === workId ? { ...work, terms: clampGlossary(terms) } : work,
          ),
        })),
      setWorkCharacters: (workId, characters) =>
        set((state) => ({
          works: state.works.map((work) =>
            work.id === workId ? { ...work, characters } : work,
          ),
        })),
      setPendingGlossary: (workId, candidates) =>
        set((state) => ({
          works: state.works.map((work) =>
            work.id === workId ? { ...work, pendingGlossary: candidates } : work,
          ),
        })),
      acceptPendingGlossary: (workId, candidateId) =>
        set((state) => ({
          works: state.works.map((work) => {
            if (work.id !== workId) return work;
            const pending = work.pendingGlossary ?? [];
            const chosen = pending.find((c) => c.id === candidateId);
            if (!chosen) return work;
            const nextTerms = clampGlossary([
              ...work.terms,
              {
                source: chosen.source,
                target: chosen.target,
                never_translate: false,
                aliases: chosen.aliases,
                note: chosen.note,
                category: chosen.category,
              },
            ]);
            return {
              ...work,
              terms: nextTerms,
              pendingGlossary: pending.filter((c) => c.id !== candidateId),
            };
          }),
        })),
      dismissPendingGlossary: (workId, candidateId) =>
        set((state) => ({
          works: state.works.map((work) =>
            work.id === workId
              ? {
                  ...work,
                  pendingGlossary: (work.pendingGlossary ?? []).filter(
                    (c) => c.id !== candidateId,
                  ),
                }
              : work,
          ),
        })),
    }),
    { name: 'works-store', enabled: import.meta.env.DEV },
  ),
);

export function useWorksPersistence(): void {
  useEffect(() => useImageCollectionStore.subscribe((state, previous) => {
    if (previous.images.length > 0 && state.images.length === 0) {
      useWorksStore.getState().setGlossarySelection('auto');
    }
  }), []);

  useEffect(() => {
    persistWorks(useWorksStore.getState().works);
    return useWorksStore.subscribe((state, prevState) => {
      if (state.works !== prevState.works) {
        persistWorks(state.works);
      }
    });
  }, []);
}
