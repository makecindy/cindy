let activeSessionId: string | null = null;
const listeners = new Set<(sessionId: string | null) => void>();

export function setActiveRsbSessionId(sessionId: string | null): void {
  if (activeSessionId === sessionId) return;
  activeSessionId = sessionId;
  for (const l of listeners) {
    try {
      l(sessionId);
    } catch {
    }
  }
}

export function getActiveRsbSessionId(): string | null {
  return activeSessionId;
}

export function onActiveRsbSessionIdChange(
  listener: (sessionId: string | null) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function _resetActiveRsbSessionForTests(): void {
  activeSessionId = null;
  listeners.clear();
}
