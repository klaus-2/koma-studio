import { memo, useState } from 'react';

import { useI18n } from '@/i18n';
import { aioPanelClasses } from './AioRightPanel.skin';
import { clampGlossary, type GlossaryTerm } from '../../../utils/glossary';
import { GlossaryTermRow } from './GlossaryTermRow';
import {
  glossaryTermsEqual,
  type GlossaryDraftRow,
} from './glossaryTermDraft';

interface AioGlossaryEditorProps {
  glossary: GlossaryTerm[];
  noir: boolean;
  onChange: (next: GlossaryTerm[]) => void;
}

let nextAioGlossaryRowId = 0;

export const AioGlossaryEditor = memo(({ glossary, noir, onChange }: AioGlossaryEditorProps) => {
  const { t } = useI18n();
  const classes = aioPanelClasses(noir);
  const [draft, setDraft] = useState<GlossaryDraftRow[]>(() =>
    glossary.map((term) => ({ id: nextAioGlossaryRowId++, term })),
  );
  const [syncedGlossary, setSyncedGlossary] = useState<GlossaryTerm[]>(glossary);

  if (!glossaryTermsEqual(glossary, syncedGlossary)) {
    if (!glossaryTermsEqual(glossary, clampGlossary(draft.map((row) => row.term)))) {
      setDraft(glossary.map((term) => ({ id: nextAioGlossaryRowId++, term })));
    }
    setSyncedGlossary(glossary);
  }

  const commit = (next: GlossaryDraftRow[]): void => {
    setDraft(next);
    onChange(clampGlossary(next.map((row) => row.term)));
  };

  const inputClass = noir
    ? 'panel-cut-sm min-w-0 flex-1 border border-paper/12 bg-ink px-2.5 py-2 font-mono text-[11px] text-paper placeholder:text-paper/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson'
    : 'koma-input koma-input--sm';

  return (
    <div className="koma-aio-llm-panel">
      <span className={classes.label}>{t('dashboard.aio.glossary.title')}</span>
      <div className="flex flex-col gap-2">
        {draft.length === 0 ? (
          <p className={classes.hint}>{t('dashboard.aio.glossary.empty')}</p>
        ) : (
          draft.map((row) => (
            <GlossaryTermRow
              key={row.id}
              noir={noir}
              row={row}
              inputClass={inputClass}
              removeButtonClass={classes.ghostButton}
              onChange={(term) =>
                commit(
                  draft.map((candidate) =>
                    candidate.id === row.id ? { ...candidate, term } : candidate,
                  ),
                )
              }
              onRemove={() =>
                commit(draft.filter((candidate) => candidate.id !== row.id))
              }
            />
          ))
        )}
      </div>
      <button
        type="button"
        className={classes.ghostButton}
        onClick={() =>
          setDraft([...draft, { id: nextAioGlossaryRowId++, term: { source: '', target: '', never_translate: false } }])
        }
      >
        {t('dashboard.aio.glossary.add')}
      </button>
      <p className={classes.hint}>{t('dashboard.aio.glossary.hint')}</p>
    </div>
  );
});

AioGlossaryEditor.displayName = 'AioGlossaryEditor';
