import { useCallback, useInsertionEffect, useRef } from 'react';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Matches React's `useCallback` signature so default/optional params infer identically.
export function useStableCallback<T extends (...args: any[]) => any>(fn: T): T {
  const fnRef = useRef(fn);
  useInsertionEffect(() => {
    fnRef.current = fn;
  });
  return useCallback(((...args: Parameters<T>) => fnRef.current(...args)) as T, []);
}
