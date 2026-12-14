export interface SessionScopedRequestGuard {
  setCurrentSession(sessionId: string | null): void;
  tryBegin(sessionId: string): { release: () => void; epoch: number } | null;
  isCurrent(sessionId: string, epoch?: number): boolean;
}

export function createSessionScopedRequestGuard(): SessionScopedRequestGuard {
  const inFlightKeys = new Set<string>();
  let currentSessionId: string | null = null;
  let epoch = 0;

  return {
    setCurrentSession(sessionId) {
      currentSessionId = sessionId;
      epoch += 1;
    },
    tryBegin(sessionId) {
      const key = `${sessionId}#${epoch}`;
      if (inFlightKeys.has(key)) return null;
      inFlightKeys.add(key);
      return {
        release: () => {
          inFlightKeys.delete(key);
        },
        epoch,
      };
    },
    isCurrent(sessionId, sinceEpoch) {
      if (currentSessionId !== sessionId) return false;
      return sinceEpoch === undefined || sinceEpoch === epoch;
    },
  };
}
