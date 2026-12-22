export interface ProviderGroupHeldWorkerTerminalsDeps<T> {
  deliver(sessionId: string, terminal: T, restoredRecovery?: boolean): void;
  ownerKey(): string;
  log?(message: string, meta?: Record<string, unknown>): void;
}

export interface ProviderGroupHeldWorkerTerminals<T> {
  stash(sessionId: string, holdId: number, terminal: T): void;
  takeForRecovery(sessionId: string, holdId: number): T | null;
  discard(sessionId: string, holdId: number): void;
  release(sessionId: string, holdId: number, restoredRecovery?: boolean): void;
  has(sessionId: string, holdId: number): boolean;
}

interface HeldWorkerTerminal<T> {
  terminal: T;
  owner: string;
}

export function createProviderGroupHeldWorkerTerminals<T>(
  deps: ProviderGroupHeldWorkerTerminalsDeps<T>,
): ProviderGroupHeldWorkerTerminals<T> {
  const held = new Map<string, Map<number, HeldWorkerTerminal<T>>>();

  function take(sessionId: string, holdId: number): HeldWorkerTerminal<T> | null {
    const entries = held.get(sessionId);
    const entry = entries?.get(holdId);
    if (!entries || !entry) return null;
    entries.delete(holdId);
    if (entries.size === 0) held.delete(sessionId);
    return entry;
  }

  return {
    stash(sessionId, holdId, terminal) {
      const entries = held.get(sessionId) ?? new Map<number, HeldWorkerTerminal<T>>();
      if (entries.has(holdId)) return;
      entries.set(holdId, { terminal, owner: deps.ownerKey() });
      held.set(sessionId, entries);
    },

    takeForRecovery(sessionId, holdId) {
      const entry = take(sessionId, holdId);
      return entry?.owner === deps.ownerKey() ? entry.terminal : null;
    },

    discard(sessionId, holdId) {
      take(sessionId, holdId);
    },

    has(sessionId, holdId) {
      return held.get(sessionId)?.has(holdId) === true;
    },

    release(sessionId, holdId, restoredRecovery) {
      const entry = take(sessionId, holdId);
      if (!entry) return;
      if (entry.owner !== deps.ownerKey()) {
        deps.log?.('provider group: dropped a held Worker report after the account changed', { sessionId });
        return;
      }
      if (restoredRecovery) deps.deliver(sessionId, entry.terminal, true);
      else deps.deliver(sessionId, entry.terminal);
    },
  };
}
