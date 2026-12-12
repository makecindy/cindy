export type RepeatableWireNoteKind = 'ui-language' | 'client-environment' | 'cindy-make' | 'side-chat' | 'bot-thread';

export type RepeatableWireNotes = Partial<Record<RepeatableWireNoteKind, string | null>>;

export interface WireNotePlan {
  readonly notes: RepeatableWireNotes;
  commit(): void;
}

export interface WireNoteMemory {
  plan(sessionId: string, notes: RepeatableWireNotes, opts?: { force?: boolean }): WireNotePlan;
  reset(sessionId: string): void;
}

const KINDS: readonly RepeatableWireNoteKind[] = ['ui-language', 'client-environment', 'cindy-make', 'side-chat', 'bot-thread'];

export function createWireNoteMemory(): WireNoteMemory {
  const lastSent = new Map<string, Map<RepeatableWireNoteKind, string | null>>();
  const resetEpoch = new Map<string, number>();
  const epochOf = (sessionId: string): number => resetEpoch.get(sessionId) ?? 0;
  return {
    plan(sessionId, notes, opts) {
      const previous = lastSent.get(sessionId);
      const epoch = epochOf(sessionId);
      const planned: RepeatableWireNotes = {};
      for (const kind of KINDS) {
        const text = notes[kind] ?? null;
        if (text === null) continue;
        if (opts?.force || !previous || previous.get(kind) !== text) planned[kind] = text;
      }
      return {
        notes: planned,
        commit() {
          if (epochOf(sessionId) !== epoch) return;
          const next = new Map<RepeatableWireNoteKind, string | null>();
          for (const kind of KINDS) next.set(kind, notes[kind] ?? null);
          lastSent.set(sessionId, next);
        },
      };
    },
    reset(sessionId) {
      lastSent.delete(sessionId);
      resetEpoch.set(sessionId, epochOf(sessionId) + 1);
    },
  };
}
