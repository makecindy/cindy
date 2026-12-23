export interface SessionRefreshSequence {
  setSession(sessionId: string | null): void;
  isCurrentSession(sessionId: string): boolean;
  begin(sessionId: string): number | null;
  isLatest(sessionId: string, sequence: number): boolean;
  invalidate(sessionId: string): void;
}

export function createSessionRefreshSequence(): SessionRefreshSequence {
  let currentSessionId: string | null = null;
  let current = 0;

  return {
    setSession(sessionId) {
      if (sessionId === currentSessionId) return;
      currentSessionId = sessionId;
      current += 1;
    },
    isCurrentSession(sessionId) {
      return sessionId === currentSessionId;
    },
    begin(sessionId) {
      if (sessionId !== currentSessionId) return null;
      current += 1;
      return current;
    },
    isLatest(sessionId, sequence) {
      return sessionId === currentSessionId && sequence === current;
    },
    invalidate(sessionId) {
      if (sessionId !== currentSessionId) return;
      current += 1;
    },
  };
}
