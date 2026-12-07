import { useEffect, useRef, useState, type ChangeEvent, type PointerEvent } from 'react';

export interface UseDeferredRangeOptions {
  value: number;
  onChange: (value: number) => void;
}

export interface DeferredRangeResult {
  draft: number;
  onPointerDown: () => void;
  onPointerUp: (event: PointerEvent<HTMLInputElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLInputElement>) => void;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
}

/**
 * Keeps range scrubbing responsive in local draft state and commits the final
 * numeric value on pointer release (or immediately for keyboard/non-drag changes).
 */
export function useDeferredRange({
  value,
  onChange,
}: UseDeferredRangeOptions): DeferredRangeResult {
  const [draft, setDraft] = useState(value);
  const draggingRef = useRef(false);
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    if (!draggingRef.current) {
      setDraft(value);
    }
  }, [value]);

  const commitFromElement = (element: HTMLInputElement) => {
    draggingRef.current = false;
    const next = Number(element.value);
    if (Number.isFinite(next)) {
      setDraft(next);
      onChangeRef.current(next);
    }
  };

  return {
    draft,
    onPointerDown: () => {
      draggingRef.current = true;
    },
    onPointerUp: (event) => {
      commitFromElement(event.currentTarget);
    },
    onPointerCancel: (event) => {
      commitFromElement(event.currentTarget);
    },
    onChange: (event) => {
      const next = Number(event.target.value);
      if (!Number.isFinite(next)) return;
      setDraft(next);
      if (!draggingRef.current) {
        onChangeRef.current(next);
      }
    },
  };
}
