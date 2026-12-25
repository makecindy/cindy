const bySession = new Map<string, string>();
const fastBySession = new Map<string, true | 'ultrafast'>();

export function setSessionEffort(sessionId: string, effort: string | null | undefined): void {
  const normalized = effort?.trim();
  if (normalized) bySession.set(sessionId, normalized);
  else bySession.delete(sessionId);
}

export function getSessionEffort(sessionId: string): string | null {
  return bySession.get(sessionId) ?? null;
}

export function setSessionFastMode(sessionId: string, enabled: boolean | 'ultrafast'): void {
  if (enabled) fastBySession.set(sessionId, enabled);
  else fastBySession.delete(sessionId);
}

export function getSessionFastMode(sessionId: string): boolean | 'ultrafast' {
  return fastBySession.get(sessionId) ?? false;
}

export function clearAllSessionRuntimeAxes(): void {
  bySession.clear();
  fastBySession.clear();
}
