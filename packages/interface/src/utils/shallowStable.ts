import { useCallback, useLayoutEffect, useRef } from 'react';

/** True when both values are Object.is-equal or shallow-equal as records. */
export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  const aKeys = Reflect.ownKeys(a);
  const bKeys = Reflect.ownKeys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of aKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key)
      || !Object.is(Reflect.get(a, key), Reflect.get(b, key))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Retain object identity across renders while values are shallow-equal.
 * Uses ref retention (not setState-during-render) so it is Concurrent-safe
 * and does not force parent re-renders.
 */
export function useShallowStableObject<T extends object>(
  next: T,
): T {
  const ref = useRef<T>(next);
  const stable = shallowEqual(ref.current, next) ? ref.current : next;
  useLayoutEffect(() => {
    ref.current = stable;
  }, [stable]);
  return stable;
}

/** Always-current ref — prefer over `ref.current = value` in effects. */
export function useLatestRef<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

/** Stable callback identity that always invokes the latest implementation. */
export function useLatestCallback<A extends unknown[], R>(
  fn: (...args: A) => R,
): (...args: A) => R {
  const fnRef = useLatestRef(fn);
  return useCallback((...args: A) => fnRef.current(...args), [fnRef]);
}
