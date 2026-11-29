/**
 * Session-scoped in-memory Ultracode state for Claude Code.
 * Deliberately never persisted to disk/localStorage, matching Claude Code SDK's
 * contract that interactive ultracode toggles stay scoped to the active session.
 */
const sessionUltracodeMap = new Map<string, boolean>();
const listeners = new Set<() => void>();

export function getSessionUltracode(sessionId?: string | null): boolean {
  return sessionUltracodeMap.get(sessionId ?? 'new-draft') ?? false;
}

export function setSessionUltracode(sessionId: string | null | undefined, enabled: boolean): void {
  const key = sessionId ?? 'new-draft';
  if (enabled) sessionUltracodeMap.set(key, true);
  else sessionUltracodeMap.delete(key);
  for (const listener of listeners) listener();
}

export function subscribeSessionUltracode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
