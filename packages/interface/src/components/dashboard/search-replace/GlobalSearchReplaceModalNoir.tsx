import { useMemo, useState } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { Search, X } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  applyGlobalReplacements,
  findGlobalMatches,
  type SearchReplaceOptions,
} from './searchReplaceEngine';
import type { GlobalSearchReplaceModalProps } from './GlobalSearchReplaceModalClassic';

export default function GlobalSearchReplaceModalNoir({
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
      layerClassName="fixed inset-0 z-[150] flex items-center justify-center bg-ink/85 p-4 backdrop-blur-md"
      modalClassName="glass panel-cut relative flex w-full max-w-2xl flex-col overflow-hidden border border-paper/15"
      label={t('dashboard.searchReplace.title')}
    >
      <header className="flex items-center justify-between border-b border-paper/10 px-4 py-3">
        <div className="flex items-center gap-2 text-paper">
          <Search size={14} aria-hidden="true" />
          <strong className="font-display text-sm uppercase tracking-wider">
            {t('dashboard.searchReplace.title')}
          </strong>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('dashboard.compareReview.close')}
          className="panel-cut-sm grid size-7 place-items-center text-paper/50 hover:bg-crimson hover:text-ink"
        >
          <X size={14} />
        </button>
      </header>
      <div className="flex flex-col gap-3 p-4 font-mono text-xs text-paper">
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('dashboard.searchReplace.findPlaceholder')}
            className="border border-paper/15 bg-ink/70 px-2.5 py-1.5 text-paper"
          />
          <input
            type="text"
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            placeholder={t('dashboard.searchReplace.replacePlaceholder')}
            className="border border-paper/15 bg-ink/70 px-2.5 py-1.5 text-paper"
          />
        </div>
        <div className="flex flex-wrap gap-3 text-[11px] text-paper/75">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={useRegex} onChange={(e) => setUseRegex(e.target.checked)} />
            <span>{t('dashboard.searchReplace.regex')}</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
            <span>{t('dashboard.searchReplace.caseSensitive')}</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={wholeWord} onChange={(e) => setWholeWord(e.target.checked)} />
            <span>{t('dashboard.searchReplace.wholeWord')}</span>
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={preserveCase} onChange={(e) => setPreserveCase(e.target.checked)} />
            <span>{t('dashboard.searchReplace.preserveCase')}</span>
          </label>
        </div>
        <div className="koma-noir-scrollbar max-h-60 overflow-y-auto border border-paper/10 bg-ink/50 p-2">
          {matches.map((m) => (
            <label key={m.matchId} className="flex items-start gap-2 border-b border-paper/10 py-1.5">
              <input
                type="checkbox"
                checked={!excludedIds.has(m.matchId)}
                onChange={() => toggleMatch(m.matchId)}
              />
              <span className="flex-1 truncate text-paper/85">
                {m.beforeText} &rarr; {m.afterText}
              </span>
            </label>
          ))}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleApply}
            className="panel-cut-sm border border-crimson/50 bg-crimson/20 px-3 py-1.5 font-bold uppercase text-crimson hover:bg-crimson hover:text-ink"
          >
            {t('dashboard.searchReplace.applyAll')} ({matches.length})
          </button>
        </div>
      </div>
    </KomaDialog>
  );
}
