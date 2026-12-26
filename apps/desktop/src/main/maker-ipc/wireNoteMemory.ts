export type RepeatableWireNoteKind = 'ui-language' | 'client-environment' | 'cindy-make' | 'side-chat' | 'bot-thread';

export type RepeatableWireNotes = Partial<Record<RepeatableWireNoteKind, string | null>>;

export interface WireNotePlan {
  readonly notes: RepeatableWireNotes;
  commit(): void;
}

interface WireNoteReservation extends WireNotePlan, Disposable {
  markDeviceUncertain(): void;
}

export interface WireNoteMemory {
  plan(sessionId: string, notes: RepeatableWireNotes, opts?: { force?: boolean; confirmedLocal?: boolean }): WireNotePlan;
  reserve(...args: Parameters<WireNoteMemory['plan']>): Promise<WireNoteReservation>;
  reset(sessionId: string, replayedDeviceNote?: string): void;
  compact(sessionId: string): void;
  markDeviceForReassertion(sessionId: string): void;
}

const KINDS: readonly RepeatableWireNoteKind[] = ['ui-language', 'client-environment', 'cindy-make', 'side-chat', 'bot-thread'];

export function createWireNoteMemory(): WireNoteMemory {
  const lastSent = new Map<string, Map<RepeatableWireNoteKind, string | null>>();
  const lastDeviceWasRemote = new Set<string>();
  const uncertainDevice = new Set<string>();
  const resetEpoch = new Map<string, number>();
  const compactEpoch = new Map<string, number>();
  const resetEpochOf = (sessionId: string): number => resetEpoch.get(sessionId) ?? 0;
  const compactEpochOf = (sessionId: string): number => compactEpoch.get(sessionId) ?? 0;
  const tails = new Map<string, { promise: Promise<void>; generation: symbol }>();
  const memory: WireNoteMemory = {
    async reserve(sessionId, notes, opts) {
      const previous = tails.get(sessionId);
      const slot = notes['client-environment'] || opts?.confirmedLocal
        ? { ...Promise.withResolvers<void>(), generation: previous?.generation ?? Symbol() } : null;
      if (slot) {
        tails.set(sessionId, slot);
        if (previous) {
          await previous.promise;
          if (tails.get(sessionId)?.generation !== slot.generation) {
            slot.resolve();
            throw new Error('[STALE_TURN] Device input belongs to a retired session');
          }
        }
      }
      let active = true;
      const release = () => {
        active = false;
        if (slot && tails.get(sessionId) === slot) tails.delete(sessionId);
        slot?.resolve();
      };
      const plan = memory.plan(sessionId, notes, opts);
      return {
        notes: plan.notes,
        commit() {
          if (active) plan.commit();
          release();
        },
        markDeviceUncertain() {
          if (active && slot && tails.get(sessionId)?.generation === slot.generation && plan.notes['client-environment']) {
            uncertainDevice.add(sessionId);
          }
          release();
        },
        [Symbol.dispose]: release,
      };
    },
    plan(sessionId, notes, opts) {
      const previous = lastSent.get(sessionId);
      const resetVersion = resetEpochOf(sessionId);
      const compactVersion = compactEpochOf(sessionId);
      const planned: RepeatableWireNotes = {};
      const remote = notes['client-environment'];
      const reassertDevice = uncertainDevice.has(sessionId);
      if (remote == null && opts?.confirmedLocal && (lastDeviceWasRemote.has(sessionId) || reassertDevice)) {
        planned['client-environment'] = '[客户端说明] 系统追加的环境说明，不是用户消息，不要回应或复述。本轮用户已切回本机电脑。';
      }
      for (const kind of KINDS) {
        const text = notes[kind] ?? null;
        if (text === null) continue;
        if (opts?.force || previous?.get(kind) !== text || (kind === 'client-environment' && reassertDevice)) {
          planned[kind] = text;
        }
      }
      return {
        notes: planned,
        commit() {
          if (resetEpochOf(sessionId) !== resetVersion) return;
          if (planned['client-environment']) uncertainDevice.delete(sessionId);
          if (remote) lastDeviceWasRemote.add(sessionId);
          else if (opts?.confirmedLocal) lastDeviceWasRemote.delete(sessionId);
          if (compactEpochOf(sessionId) !== compactVersion) return;
          const previousCommitted = lastSent.get(sessionId);
          const next = new Map<RepeatableWireNoteKind, string | null>();
          for (const kind of KINDS) {
            next.set(kind, notes[kind] !== undefined ? notes[kind]! : (previousCommitted?.get(kind) ?? null));
          }
          if (remote == null && opts?.confirmedLocal) {
            next.set('client-environment', null);
          } else if (remote == null && !opts?.confirmedLocal) {
            next.set('client-environment', previousCommitted?.get('client-environment') ?? null);
          }
          lastSent.set(sessionId, next);
        },
      };
    },
    reset(sessionId, replayedDeviceNote) {
      tails.delete(sessionId);
      uncertainDevice.delete(sessionId);
      lastDeviceWasRemote.delete(sessionId);
      lastSent.delete(sessionId);
      resetEpoch.set(sessionId, resetEpochOf(sessionId) + 1);
      compactEpoch.delete(sessionId);
      if (replayedDeviceNote) memory.plan(sessionId, { 'client-environment': replayedDeviceNote }).commit();
    },
    compact(sessionId) {
      lastSent.delete(sessionId);
      compactEpoch.set(sessionId, compactEpochOf(sessionId) + 1);
    },
    markDeviceForReassertion(sessionId) {
      resetEpoch.set(sessionId, resetEpochOf(sessionId) + 1);
      uncertainDevice.add(sessionId);
    },
  };
  return memory;
}
