import { getActiveSidebarSessionId, subscribeSidebarSessionLeave } from '../globalTabs';

let revision = 0;
let pendingThreadSessionId: string | null = null;
let stopWatchingLeave: (() => void) | null = null;

export function supersedeDmThreadOpen(): void {
  revision += 1;
}

export function supersedeDmThreadOpenFor(threadSessionId: string | null | undefined): void {
  if (threadSessionId && threadSessionId === pendingThreadSessionId) supersedeDmThreadOpen();
}

export function beginDmThreadOpen(sessionId: string, threadSessionId?: string | null): () => boolean {
  const own = ++revision;
  const origin = getActiveSidebarSessionId();
  pendingThreadSessionId = threadSessionId ?? null;
  stopWatchingLeave?.();
  stopWatchingLeave = subscribeSidebarSessionLeave((left) => {
    if (left === sessionId && own === revision) supersedeDmThreadOpen();
  });
  return () => {
    if (own !== revision) return false;
    const active = getActiveSidebarSessionId();
    if (active === undefined || active === sessionId || active === origin) return true;
    return active === null && origin !== sessionId;
  };
}
