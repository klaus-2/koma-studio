import { useI18n } from '@/i18n';
import type { GlossaryTerm } from '../../../utils/glossary';
import { AioChecklistOption } from './AioRightPanel.skin';

export interface GlossaryDraftRow {
  id: number;
  term: GlossaryTerm;
}

interface GlossaryTermRowProps {
  noir: boolean;
  row: GlossaryDraftRow;
  inputClass: string;
  removeButtonClass: string;
  onChange: (next: GlossaryTerm) => void;
  onRemove: () => void;
}

export const glossaryTermsEqual = (
  a: GlossaryTerm[],
  b: GlossaryTerm[],
): boolean =>
  a.length === b.length &&
  a.every((term, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      term.source === other.source &&
      term.target === other.target &&
      term.never_translate === other.never_translate &&
      term.enforce === other.enforce
    );
  });

export function GlossaryTermRow({
  noir,
  row,
  inputClass,
  removeButtonClass,
  onChange,
  onRemove,
}: GlossaryTermRowProps) {
  const { t } = useI18n();
  const neverTranslate = row.term.never_translate === true;
  const enforceTranslation = row.term.enforce === true && !neverTranslate;
  const compactInputClass = `${inputClass} min-w-0 flex-1`;

  const setEnforceTranslation = (checked: boolean): void => {
    const next: GlossaryTerm = {
      ...row.term,
      enforce: checked,
      never_translate: checked ? false : row.term.never_translate,
    };
    onChange(next);
  };

  const setNeverTranslate = (checked: boolean): void => {
    const next: GlossaryTerm = {
      ...row.term,
      never_translate: checked,
      enforce: false,
    };
    onChange(next);
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1.5">
        <input
          className={compactInputClass}
          value={row.term.source}
          aria-label={t('dashboard.aio.glossary.sourcePlaceholder')}
          placeholder={t('dashboard.aio.glossary.sourcePlaceholder')}
          onChange={(event) =>
            onChange({ ...row.term, source: event.target.value })
          }
        />
        <input
          className={compactInputClass}
          value={row.term.target}
          aria-label={t('dashboard.aio.glossary.targetPlaceholder')}
          placeholder={t('dashboard.aio.glossary.targetPlaceholder')}
          onChange={(event) =>
            onChange({ ...row.term, target: event.target.value })
          }
        />
        <button
          type="button"
          className={removeButtonClass}
          aria-label={t('dashboard.aio.glossary.remove')}
          title={t('dashboard.aio.glossary.remove')}
          onClick={onRemove}
        >
          ×
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <AioChecklistOption
          noir={noir}
          checked={enforceTranslation}
          label={t('dashboard.aio.glossary.enforceTranslation')}
          onChange={setEnforceTranslation}
        />
        <AioChecklistOption
          noir={noir}
          checked={neverTranslate}
          label={t('dashboard.aio.glossary.neverTranslate')}
          onChange={setNeverTranslate}
        />
      </div>
    </div>
  );
}
