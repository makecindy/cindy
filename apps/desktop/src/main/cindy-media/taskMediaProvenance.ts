const MAX_SESSIONS = 256;
const MAX_MEDIA_PER_SESSION = 1024;

export interface TaskMediaProvenance {
  remember(sessionId: string, url: string): void;
  has(sessionId: string, url: string): boolean;
}

export function createTaskMediaProvenance(
  limits: { sessions: number; mediaPerSession: number } = { sessions: MAX_SESSIONS, mediaPerSession: MAX_MEDIA_PER_SESSION },
): TaskMediaProvenance {
  const bySession = new Map<string, Set<string>>();
  return {
    remember(sessionId, url) {
      if (!sessionId || !url) return;
      const urls = bySession.get(sessionId) ?? new Set<string>();
      bySession.delete(sessionId);
      bySession.set(sessionId, urls);
      urls.delete(url);
      urls.add(url);
      for (const oldest of urls) {
        if (urls.size <= limits.mediaPerSession) break;
        urls.delete(oldest);
      }
      for (const oldest of bySession.keys()) {
        if (bySession.size <= limits.sessions) break;
        bySession.delete(oldest);
      }
    },
    has(sessionId, url) {
      return bySession.get(sessionId)?.has(url) === true;
    },
  };
}

export const taskMediaFromBytes = createTaskMediaProvenance();
