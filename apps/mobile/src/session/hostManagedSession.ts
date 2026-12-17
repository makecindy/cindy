import { useState } from 'react';
import type { RemoteSession } from '@/session/types';

export function isHostManagedSession(
  session: Pick<RemoteSession, 'source'> | null | undefined,
): boolean {
  return session?.source === 'bot';
}

export function useHostManagedSession(
  scope: string,
  session: Pick<RemoteSession, 'source'> | null | undefined,
  pendingValue = true,
): boolean {
  const [observed, setObserved] = useState<{ scope: string; managed: boolean | null }>(
    () => ({ scope, managed: session ? isHostManagedSession(session) : null }),
  );
  const previous = observed.scope === scope ? observed.managed : null;
  const managed = previous === true ? true : session ? isHostManagedSession(session) : previous;
  if (observed.scope !== scope || observed.managed !== managed) {
    setObserved({ scope, managed });
  }
  return managed ?? pendingValue;
}
