import { useLayoutEffect, useMemo } from 'react';

export function useWebViewLifetime(document: unknown, attempt?: number) {
  const lifetime = useMemo(() => ({ active: false }), [document, attempt]);
  useLayoutEffect(() => {
    lifetime.active = true;
    return () => { lifetime.active = false; };
  }, [lifetime]);
  return useMemo(() => ({
    isCurrent: () => lifetime.active,
    finish() {
      if (!lifetime.active) return false;
      lifetime.active = false;
      return true;
    },
  }), [lifetime]);
}
