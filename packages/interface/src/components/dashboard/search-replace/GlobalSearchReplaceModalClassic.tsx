import { useMemo, useState } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { Search, X } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  applyGlobalReplacements,
  findGlobalMatches,
  type GlobalReplacePage,
  type GlobalReplaceUndoSnapshot,
  type SearchReplaceOptions,
} from './searchReplaceEngine';

export interface GlobalSearchReplaceModalProps {
  open: boolean;
  pages: readonly GlobalReplacePage[];
  onClose: () => void;
  onApply: (
    updatedPages: GlobalReplacePage[],
    undoSnapshot: GlobalReplaceUndoSnapshot,
  ) => void;
}

export function GlobalSearchReplaceModalClassic({
  open,
  pages,
  onClose,
  onApply,
}: GlobalSearchReplaceModalProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [preserveCase, setPreserveCase] = useState(true);
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());

  const options = useMemo<SearchReplaceOptions>(
    () => ({ query, replacement, useRegex, caseSensitive, wholeWord, preserveCase }),
    [query, replacement, useRegex, caseSensitive, wholeWord, preserveCase],
  );
  const matches = useMemo(() => findGlobalMatches(pages, options), [pages, options]);

  const toggleMatch = (id: string) => {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleApply = () => {
    const selected = new Set(
      matches.map((m) => m.matchId).filter((id) => !excludedIds.has(id)),
    );
    const result = applyGlobalReplacements(pages, options, selected);
    onApply(result.updatedPages, result.undoSnapshot);
    onClose();
  };

  return (
    <KomaDialog
      open={open}
      onClose={onClose}
      layerClassName="koma-compare-backdrop"
      modalClassName="koma-compare-modal"
      label={t('dashboard.searchReplace.title')}
    >
      <div className="koma-compare-modal__header">
        <div className="koma-compare-modal__title">
          <Search size={14} aria-hidden="true" />
          <span>{t('dashboard.searchReplace.title')}</span>
        </div>
        <button
          type="button"
          className="koma-compare-modal__close"
          onClick={onClose}
          aria-label={t('dashboard.compareReview.close')}
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex flex-col gap-3 p-4 text-xs">
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('dashboard.searchReplace.findPlaceholder')}
            className="rounded border border-current/20 px-2 py-1"
          />
          <input
            type="text"
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            placeholder={t('dashboard.searchReplace.replacePlaceholder')}
            className="rounded border border-current/20 px-2 py-1"
          />
        </div>
        <div className="flex flex-wrap gap-3">
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={useRegex} onChange={(e) => setUseRegex(e.target.checked)} />
            <span>{t('dashboard.searchReplace.regex')}</span>
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
            <span>{t('dashboard.searchReplace.caseSensitive')}</span>
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={wholeWord} onChange={(e) => setWholeWord(e.target.checked)} />
            <span>{t('dashboard.searchReplace.wholeWord')}</span>
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={preserveCase} onChange={(e) => setPreserveCase(e.target.checked)} />
            <span>{t('dashboard.searchReplace.preserveCase')}</span>
          </label>
        </div>
        <div className="max-h-56 overflow-y-auto rounded border border-current/15 p-2">
          {matches.map((m) => (
            <label key={m.matchId} className="flex items-start gap-2 border-b border-current/10 py-1">
              <input
                type="checkbox"
                checked={!excludedIds.has(m.matchId)}
                onChange={() => toggleMatch(m.matchId)}
              />
              <span className="flex-1 truncate">
                {m.beforeText} &rarr; {m.afterText}
              </span>
            </label>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={handleApply} className="rounded border border-current/25 px-3 py-1 font-medium">
            {t('dashboard.searchReplace.applyAll')} ({matches.length})
          </button>
        </div>
      </div>
    </KomaDialog>
  );
}
