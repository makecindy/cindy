import { useCallback, useInsertionEffect, useRef } from 'react';

/**
 * Returns a referentially stable callback that always invokes the latest `fn`.
 *
 * Unlike `useCallback(fn, [changingDeps])` inside large long-lived React components
 * or hooks, the returned wrapper closure is allocated inside this tiny hook's own V8
 * `Context` (holding only `fnRef`), never the caller component's `Context`.
 *
 * When a large component mixes `useCallback` hooks with different dependency arrays,
 * V8's single shared function `Context` per render causes alternating renders to hold
 * closures pointing to previous renders' `Context`s, forming an unbounded linked list
 * that pins thousands of historical Maps/Sets/Arrays in heap. Using `useStableCallback`
 * for event/async handlers completely breaks that cross-render Context chain while also
 * keeping prop identities stable for `React.memo` children.
 *
 * `fnRef` is updated in `useInsertionEffect` so aborted concurrent renders cannot leak
 * uncommitted closures into live event handlers while committed layout/passive effects
 * and events always observe the latest closure.
 *
 * Note: Do NOT call the returned callback synchronously during render; if a helper is
 * needed during render/`useMemo`, extract a pure function instead. If an effect
 * intentionally depends on values read inside `fn`, list those values explicitly in the
 * effect's dependency array.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Matches React's `useCallback` signature so default/optional params infer identically.
export function useStableCallback<T extends (...args: any[]) => any>(fn: T): T {
  const fnRef = useRef(fn);
  useInsertionEffect(() => {
    fnRef.current = fn;
  });
  return useCallback(((...args: Parameters<T>) => fnRef.current(...args)) as T, []);
}
