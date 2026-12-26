import type { AgentInputCoordinator } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';

export interface HostHeldTurnMarker {
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
}

export interface HostHeldTurnEndPorts {
  coordinator(): Pick<AgentInputCoordinator, 'hasActiveDispatchedTurn' | 'isExecutionPaused' | 'isAutoResumePending'
    | 'isAutoResumeDeferred' | 'hasQueuedInMemoryAutoResume' | 'getProviderGroupSwitchHoldId'>;
  hasPendingContinuation(sessionId: string): boolean;
  ownerKey(): string;
  readMarker(sessionId: string): Promise<HostHeldTurnMarker | null>;
  markEnded(sessionId: string, endedAt: number, assertCurrent: () => void): Promise<unknown>;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface HostHeldTurnEnd {
  noteLanded(sessionId: string, landed: Promise<boolean>, endedAt: number, isCurrent?: () => boolean): void;
  reconcile(sessionId: string): void;
  drain(): Promise<void>;
  clear(): void;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function createHostHeldTurnEnd(ports: HostHeldTurnEndPorts): HostHeldTurnEnd {
  type Note = { owner: string; endedAt: number; isCurrent: () => boolean };
  const held = new Map<string, Note>();
  const closing = new Set<string>();
  const recheck = new Set<string>();
  const writes = new Set<Promise<void>>();
  let epoch = 0;

  const track = (work: Promise<void>) => {
    writes.add(work);
    void work.finally(() => writes.delete(work));
  };

  const dropIfSame = (sessionId: string, note: Note) => {
    if (held.get(sessionId) === note) held.delete(sessionId);
  };

  const recoveryPending = (sessionId: string): boolean => {
    const coordinator = ports.coordinator();
    if (coordinator.hasActiveDispatchedTurn(sessionId)) return true;
    if (coordinator.isExecutionPaused(sessionId)) return false;
    return coordinator.isAutoResumePending(sessionId) || coordinator.isAutoResumeDeferred(sessionId)
      || coordinator.hasQueuedInMemoryAutoResume(sessionId) || coordinator.getProviderGroupSwitchHoldId(sessionId) !== null
      || ports.hasPendingContinuation(sessionId);
  };

  const close = async (sessionId: string, note: Note, own: number) => {
    const current = () => own === epoch && note.owner === ports.ownerKey() && note.isCurrent();
    if (!current()) { dropIfSame(sessionId, note); return; }
    let marker: HostHeldTurnMarker | null;
    try {
      marker = await ports.readMarker(sessionId);
    } catch (error) {
      if (!current()) dropIfSame(sessionId, note);
      throw error;
    }
    if (!current()) { dropIfSame(sessionId, note); return; }
    if (recoveryPending(sessionId)) return;
    if (!marker || marker.activeTurnStartedAt === null
      || marker.activeTurnStartedAt > note.endedAt
      || (marker.lastTurnEndedAt ?? 0) >= marker.activeTurnStartedAt) {
      dropIfSame(sessionId, note);
      return;
    }
    try {
      await ports.markEnded(sessionId, note.endedAt, () => {
        if (!current()) throw new Error('The held turn belongs to another owner');
      });
    } catch (error) {
      if (!current()) dropIfSame(sessionId, note);
      throw error;
    }
    dropIfSame(sessionId, note);
  };

  const reconcile = (sessionId: string): void => {
    const note = held.get(sessionId);
    if (!note) return;
    if (closing.has(sessionId)) {
      recheck.add(sessionId);
      return;
    }
    if (recoveryPending(sessionId)) return;
    const own = epoch;
    closing.add(sessionId);
    recheck.delete(sessionId);
    const work = close(sessionId, note, own)
      .catch(error => ports.log.warn('provider group held turn end failed', { sessionId, error: errorText(error) }))
      .finally(() => {
        closing.delete(sessionId);
        const queued = recheck.delete(sessionId);
        if (queued && held.has(sessionId)) reconcile(sessionId);
      });
    track(work);
  };

  return {
    noteLanded(sessionId, landed, endedAt, isCurrent = () => true) {
      const owner = ports.ownerKey();
      const own = epoch;
      track(landed.then(ok => {
        if (!ok || own !== epoch || owner !== ports.ownerKey()) return;
        const prior = held.get(sessionId);
        if (prior?.owner === owner && (prior.endedAt > endedAt || (prior.isCurrent() && !isCurrent()))) return;
        held.set(sessionId, { owner, endedAt, isCurrent });
        reconcile(sessionId);
      }, () => undefined));
    },
    reconcile,
    async drain() {
      while (writes.size > 0) await Promise.all([...writes]);
    },
    clear() {
      epoch++;
      held.clear();
      recheck.clear();
    },
  };
}
