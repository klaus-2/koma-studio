import { useCallback, useMemo, useState } from 'react';

import { applyIdRange, idsInPageRange, idsWithBoxes, toggleIdInList } from './dewatermarkSelection';
import type { DewatermarkRoi, DewatermarkStripSelection } from './dewatermarkTypes';

interface BatchSelection {
  ids: string[];
  previous: string[] | null;
}

export function useRepairBatch(
  pageIds: readonly string[],
  boxes: Readonly<Record<string, readonly DewatermarkRoi[]>>,
  setSelection: (selection: DewatermarkStripSelection) => void,
) {
  const [selection, setBatch] = useState<BatchSelection>({ ids: [], previous: null });
  const boxed = useMemo(() => idsWithBoxes(pageIds, boxes), [pageIds, boxes]);
  const boxedSet = useMemo(() => new Set(boxed), [boxed]);
  const batchIncludedIds = useMemo(() => selection.ids.filter((id) => boxedSet.has(id)), [boxedSet, selection.ids]);
  const batchIncludedIdSet = useMemo(() => new Set(batchIncludedIds), [batchIncludedIds]);
  const allBoxed = selection.previous !== null && boxed.length > 0 && batchIncludedIds.length === boxed.length;

  const includePage = useCallback((id: string) => {
    setBatch((current) => current.ids.includes(id) ? current : { ids: [...current.ids, id], previous: null });
  }, []);
  const excludePages = useCallback((ids: ReadonlySet<string>) => {
    setBatch((current) => ({ ids: current.ids.filter((id) => !ids.has(id)), previous: null }));
  }, []);
  const clearBatch = useCallback(() => setBatch({ ids: [], previous: null }), []);
  const toggleBatchIncluded = useCallback((id: string) => {
    if (!boxedSet.has(id)) return;
    setBatch((current) => ({ ids: toggleIdInList(current.ids, id), previous: null }));
  }, [boxedSet]);
  const selectBatchRange = useCallback((from: string, to: string, included: boolean) => {
    if (!boxedSet.has(to)) return;
    const range = idsInPageRange(pageIds, boxedSet.has(from) ? from : to, to).filter((id) => boxedSet.has(id));
    setBatch((current) => ({ ids: applyIdRange(current.ids, range, included), previous: null }));
  }, [boxedSet, pageIds]);
  const toggleAllBoxedPages = useCallback(() => {
    if (!boxed.length) return;
    setSelection('batch');
    setBatch(allBoxed && selection.previous
      ? { ids: selection.previous.filter((id) => boxedSet.has(id)), previous: null }
      : { ids: boxed, previous: batchIncludedIds });
  }, [allBoxed, batchIncludedIds, boxed, boxedSet, selection.previous, setSelection]);
  const clearBatchIncluded = useCallback(() => {
    clearBatch();
    setSelection('batch');
  }, [clearBatch, setSelection]);

  return {
    includePage, excludePages, clearBatch,
    controls: {
      batchIncludedIds, batchIncludedIdSet, allBoxed, toggleBatchIncluded, selectBatchRange,
      toggleAllBoxedPages, clearBatchIncluded, batchSuggestedPages: boxed.length - batchIncludedIds.length,
    },
  };
}
