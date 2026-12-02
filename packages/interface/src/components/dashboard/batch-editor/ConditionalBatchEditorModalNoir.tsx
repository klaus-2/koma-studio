import { useMemo, useState } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { SlidersHorizontal, X } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  applyConditionalBatch,
  MAX_BATCH_RULES,
  previewConditionalBatch,
  type BatchCombinator,
  type BatchConditionRule,
  type ConditionalBatchRuleSet,
} from './conditionalBatchEngine';
import type { ConditionalBatchEditorModalProps } from './ConditionalBatchEditorModalClassic';

export default function ConditionalBatchEditorModalNoir({
  open,
  pages,
  onClose,
  onApply,
}: ConditionalBatchEditorModalProps) {
  const { t } = useI18n();
  const [combinator, setCombinator] = useState<BatchCombinator>('AND');
  const [rules, setRules] = useState<BatchConditionRule[]>([
    { id: 'rule-1', field: 'text_contains', value: '' },
  ]);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());

  const ruleSet = useMemo<ConditionalBatchRuleSet>(
    () => ({
      name: 'Interactive Batch',
      combinator,
      rules,
      action: { type: 'replace_text', find: findText, replace: replaceText },
    }),
    [combinator, rules, findText, replaceText],
  );
  const previews = useMemo(
    () => previewConditionalBatch(pages, ruleSet),
    [pages, ruleSet],
  );

  const addRule = () => {
    if (rules.length >= MAX_BATCH_RULES) return;
    setRules((prev) => [
      ...prev,
      { id: `rule-${prev.length + 1}`, field: 'text_contains', value: '' },
    ]);
  };

  const handleApply = () => {
    const selected = new Set(
      previews.map((p) => p.matchId).filter((id) => !excludedIds.has(id)),
    );
    onApply(applyConditionalBatch(pages, ruleSet, selected));
    onClose();
  };

  return (
    <KomaDialog
      open={open}
      onClose={onClose}
      layerClassName="fixed inset-0 z-[150] flex items-center justify-center bg-ink/85 p-4 backdrop-blur-md"
      modalClassName="glass panel-cut relative flex w-full max-w-2xl flex-col overflow-hidden border border-paper/15"
      label={t('dashboard.batchEditor.title')}
    >
      <header className="flex items-center justify-between border-b border-paper/10 px-4 py-3">
        <div className="flex items-center gap-2 text-paper">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <strong className="font-display text-sm uppercase tracking-wider">
            {t('dashboard.batchEditor.title')}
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
        <div className="flex items-center gap-2">
          <select
            value={combinator}
            onChange={(e) => setCombinator(e.target.value === 'OR' ? 'OR' : 'AND')}
            className="border border-paper/15 bg-ink/70 px-2 py-1 text-paper"
          >
            <option value="AND">AND</option>
            <option value="OR">OR</option>
          </select>
          <button
            type="button"
            onClick={addRule}
            className="panel-cut-sm border border-paper/20 px-2.5 py-1 text-paper/80 hover:border-paper/40"
          >
            {t('dashboard.batchEditor.addRule')}
          </button>
        </div>
        {rules.map((rule, idx) => (
          <div key={rule.id} className="grid grid-cols-2 gap-2">
            <span className="truncate text-paper/75">{rule.field}</span>
            <input
              type="text"
              value={rule.value}
              onChange={(e) => {
                const val = e.target.value;
                setRules((prev) =>
                  prev.map((r, i) => (i === idx ? { ...r, value: val } : r)),
                );
              }}
              className="border border-paper/15 bg-ink/70 px-2 py-1 text-paper"
            />
          </div>
        ))}
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            placeholder={t('dashboard.searchReplace.findPlaceholder')}
            className="border border-paper/15 bg-ink/70 px-2 py-1 text-paper"
          />
          <input
            type="text"
            value={replaceText}
            onChange={(e) => setReplaceText(e.target.value)}
            placeholder={t('dashboard.searchReplace.replacePlaceholder')}
            className="border border-paper/15 bg-ink/70 px-2 py-1 text-paper"
          />
        </div>
        <div className="koma-noir-scrollbar max-h-48 overflow-y-auto border border-paper/10 bg-ink/50 p-2">
          {previews.map((p) => (
            <label key={p.matchId} className="flex items-center gap-2 border-b border-paper/10 py-1.5">
              <input
                type="checkbox"
                checked={!excludedIds.has(p.matchId)}
                onChange={() =>
                  setExcludedIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(p.matchId)) next.delete(p.matchId);
                    else next.add(p.matchId);
                    return next;
                  })
                }
              />
              <span className="truncate text-paper/85">
                {p.beforeText} &rarr; {p.afterText}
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
            {t('dashboard.batchEditor.apply')} ({previews.length})
          </button>
        </div>
      </div>
    </KomaDialog>
  );
}
