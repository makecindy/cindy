import { useCallback, useLayoutEffect, useRef } from 'react';

export function useNavigationCallback(callback: (() => void) | undefined): () => void {
  const current = useRef(callback);
  useLayoutEffect(() => {
    current.current = callback;
    return () => { current.current = undefined; };
  }, [callback]);
  return useCallback(() => { current.current?.(); }, []);
}
