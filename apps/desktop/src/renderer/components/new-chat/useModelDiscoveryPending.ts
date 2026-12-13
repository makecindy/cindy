import { useCallback, useRef, useState } from 'react';

export interface ModelDiscoveryPending {
  pending: boolean;
  begin: (run: () => Promise<unknown>) => void;
  reset: () => void;
}

export function useModelDiscoveryPending(): ModelDiscoveryPending {
  const [pending, setPending] = useState(false);
  const requestIdRef = useRef(0);

  const begin = useCallback((run: () => Promise<unknown>): void => {
    const requestId = ++requestIdRef.current;
    setPending(true);
    let flight: Promise<unknown>;
    try {
      flight = run();
    } catch {
      if (requestIdRef.current === requestId) setPending(false);
      return;
    }
    void Promise.resolve(flight)
      .catch(() => undefined)
      .finally(() => {
        if (requestIdRef.current === requestId) setPending(false);
      });
  }, []);

  const reset = useCallback((): void => {
    setPending(false);
  }, []);

  return { pending, begin, reset };
}
