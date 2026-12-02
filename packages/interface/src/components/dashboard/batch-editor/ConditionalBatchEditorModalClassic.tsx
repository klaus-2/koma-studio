import { useMemo, useState } from 'react';
import { KomaDialog } from '@koma/ui/components/dialog';
import { SlidersHorizontal, X } from 'lucide-react';
import { useI18n } from '../../../i18n';
import type { GlobalReplacePage } from '../search-replace/searchReplaceEngine';
import {
  applyConditionalBatch,
  MAX_BATCH_RULES,
  previewConditionalBatch,
  type BatchCombinator,
  type BatchConditionRule,
  type ConditionalBatchRuleSet,
} from './conditionalBatchEngine';

export interface ConditionalBatchEditorModalProps {
  open: boolean;
  pages: readonly GlobalReplacePage[];
  onClose: () => void;
  onApply: (updatedPages: GlobalReplacePage[]) => void;
}

export function ConditionalBatchEditorModalClassic({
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
      layerClassName="koma-compare-backdrop"
      modalClassName="koma-compare-modal"
      label={t('dashboard.batchEditor.title')}
    >
      <div className="koma-compare-modal__header">
        <div className="koma-compare-modal__title">
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span>{t('dashboard.batchEditor.title')}</span>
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
        <div className="flex items-center gap-2">
          <select
            value={combinator}
            onChange={(e) => setCombinator(e.target.value === 'OR' ? 'OR' : 'AND')}
            className="rounded border border-current/20 px-2 py-1"
          >
            <option value="AND">AND</option>
            <option value="OR">OR</option>
          </select>
          <button
            type="button"
            onClick={addRule}
            className="rounded border border-current/20 px-2 py-1"
          >
            {t('dashboard.batchEditor.addRule')}
          </button>
        </div>
        {rules.map((rule, idx) => (
          <div key={rule.id} className="grid grid-cols-2 gap-2">
            <span className="truncate font-mono">{rule.field}</span>
            <input
              type="text"
              value={rule.value}
              onChange={(e) => {
                const val = e.target.value;
                setRules((prev) =>
                  prev.map((r, i) => (i === idx ? { ...r, value: val } : r)),
                );
              }}
              className="rounded border border-current/20 px-2 py-1"
            />
          </div>
        ))}
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            placeholder={t('dashboard.searchReplace.findPlaceholder')}
            className="rounded border border-current/20 px-2 py-1"
          />
          <input
            type="text"
            value={replaceText}
            onChange={(e) => setReplaceText(e.target.value)}
            placeholder={t('dashboard.searchReplace.replacePlaceholder')}
            className="rounded border border-current/20 px-2 py-1"
          />
        </div>
        <div className="max-h-48 overflow-y-auto rounded border border-current/15 p-2">
          {previews.map((p) => (
            <label key={p.matchId} className="flex items-center gap-2 border-b border-current/10 py-1">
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
              <span className="truncate">
                {p.beforeText} &rarr; {p.afterText}
              </span>
            </label>
          ))}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleApply}
            className="rounded border border-current/25 px-3 py-1 font-medium"
          >
            {t('dashboard.batchEditor.apply')} ({previews.length})
          </button>
        </div>
      </div>
    </KomaDialog>
  );
}
