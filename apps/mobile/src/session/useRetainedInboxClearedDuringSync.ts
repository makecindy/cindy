import { useLayoutEffect, useRef } from 'react';

export function useRetainedInboxClearedDuringSync({
  scope,
  eligible,
  syncing,
}: {
  scope: string;
  eligible: boolean;
  syncing: boolean;
}): boolean {
  const confirmed = useRef<string | null>(null);
  const retained = eligible && syncing && confirmed.current === scope;

  useLayoutEffect(() => {
    if (!eligible) confirmed.current = null;
    else if (!syncing) confirmed.current = scope;
    else if (confirmed.current !== scope) confirmed.current = null;
  }, [scope, eligible, syncing]);

  return retained;
}
