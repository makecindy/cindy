import { useCallback, useRef } from 'react';

export const DOUBLE_TAP_INTERVAL_MS = 300;

export function registerTap(lastTapAt: number | null, now: number): { doubleTap: boolean; lastTapAt: number | null } {
  if (lastTapAt !== null && now - lastTapAt <= DOUBLE_TAP_INTERVAL_MS) {
    return { doubleTap: true, lastTapAt: null };
  }
  return { doubleTap: false, lastTapAt: now };
}

export function useDoubleTap(onDoubleTap: (() => void) | undefined): () => void {
  const lastTapAt = useRef<number | null>(null);
  const callback = useRef(onDoubleTap);
  callback.current = onDoubleTap;
  return useCallback(() => {
    const result = registerTap(lastTapAt.current, Date.now());
    lastTapAt.current = result.lastTapAt;
    if (result.doubleTap) callback.current?.();
  }, []);
}
