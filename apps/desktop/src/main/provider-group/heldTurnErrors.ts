import type { ProviderGroupHeldWorkerTerminals } from './heldWorkerTerminals.js';

export interface HeldTurnErrorDetail {
  message?: string;
  reason?: string;
  sdkError?: string;
}

export interface ProviderGroupHeldTurnErrorsDeps<Row> {
  capture(sessionId: string, data: unknown, agentMeta: unknown): Row | null;
  persist(sessionId: string, row: Row): void;
  surface(sessionId: string, detail: HeldTurnErrorDetail): void;
  settleFailure(sessionId: string): void;
  releaseHold(sessionId: string, holdId: number): boolean;
  ownerKey(): string;
  log?(message: string, meta?: Record<string, unknown>): void;
}

export interface ProviderGroupHeldTurnErrors {
  stash(sessionId: string, holdId: number, data: unknown, agentMeta?: unknown): boolean;
  takeForRecovery(sessionId: string, holdId: number): HeldTurnErrorDetail | null;
  discard(sessionId: string, holdId: number): void;
  release(sessionId: string, holdId: number): void;
}

interface HeldEntry<Row> {
  detail: HeldTurnErrorDetail;
  row: Row | null;
  owner: string;
}

function toDetail(data: unknown): HeldTurnErrorDetail {
  const d = (data ?? {}) as { message?: unknown; reason?: unknown; sdkError?: unknown };
  return {
    ...(typeof d.message === 'string' ? { message: d.message } : {}),
    ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
    ...(typeof d.sdkError === 'string' ? { sdkError: d.sdkError } : {}),
  };
}

export function createProviderGroupHeldTurnErrors<Row>(
  deps: ProviderGroupHeldTurnErrorsDeps<Row>,
): ProviderGroupHeldTurnErrors {
  const held = new Map<string, Map<number, HeldEntry<Row>>>();

  function take(sessionId: string, holdId: number): HeldEntry<Row> | null {
    const entries = held.get(sessionId);
    const entry = entries?.get(holdId);
    if (!entries || !entry) return null;
    entries.delete(holdId);
    if (entries.size === 0) held.delete(sessionId);
    return entry;
  }

  function persist(sessionId: string, entry: HeldEntry<Row>): boolean {
    if (entry.owner !== deps.ownerKey()) {
      deps.log?.('provider group: dropped a held error row after the account changed', { sessionId });
      return false;
    }
    if (entry.row !== null) deps.persist(sessionId, entry.row);
    return true;
  }

  return {
    stash(sessionId, holdId, data, agentMeta) {
      const detail = toDetail(data);
      const entries = held.get(sessionId) ?? new Map<number, HeldEntry<Row>>();
      const previous = entries.get(holdId);
      if (previous) {
        if (previous.detail.message === detail.message) return true;
        deps.surface(sessionId, detail);
        return false;
      }
      entries.set(holdId, { detail, row: deps.capture(sessionId, data, agentMeta ?? null), owner: deps.ownerKey() });
      held.set(sessionId, entries);
      return true;
    },

    takeForRecovery(sessionId, holdId) {
      const entry = take(sessionId, holdId);
      return entry?.owner === deps.ownerKey() ? entry.detail : null;
    },

    discard(sessionId, holdId) {
      take(sessionId, holdId);
      deps.releaseHold(sessionId, holdId);
    },

    release(sessionId, holdId) {
      const live = deps.releaseHold(sessionId, holdId);
      const entry = take(sessionId, holdId);
      if (!entry) return;
      if (persist(sessionId, entry) && live) {
        deps.surface(sessionId, entry.detail);
        deps.settleFailure(sessionId);
      }
    },
  };
}

export function createProviderGroupHeldRecovery(deps: {
  errors: Pick<ProviderGroupHeldTurnErrors, 'discard' | 'release'>;
  terminals: Pick<ProviderGroupHeldWorkerTerminals<unknown>, 'discard' | 'release'>;
  settleFailure(sessionId: string): void;
  ownerKey(): string;
}) {
  const continuationHolds = new Map<string, { holdId: number; owner: string }>();
  return {
    hasPendingContinuation(sessionId: string): boolean {
      const continuation = continuationHolds.get(sessionId);
      return continuation !== undefined && continuation.owner === deps.ownerKey();
    },
    discard(sessionId: string, holdId: number): void {
      continuationHolds.set(sessionId, { holdId, owner: deps.ownerKey() });
      deps.errors.discard(sessionId, holdId);
    },
    release(sessionId: string, holdId: number): void {
      deps.errors.release(sessionId, holdId);
      if (continuationHolds.get(sessionId)?.holdId === holdId) return;
      deps.terminals.release(sessionId, holdId);
    },
    settleContinuation(sessionId: string, dispatched: boolean, restoredRecovery?: boolean): void {
      const continuation = continuationHolds.get(sessionId);
      if (!continuation) return;
      continuationHolds.delete(sessionId);
      const { holdId, owner } = continuation;
      if (dispatched || owner !== deps.ownerKey()) deps.terminals.discard(sessionId, holdId);
      else {
        deps.terminals.release(sessionId, holdId, restoredRecovery);
        deps.settleFailure(sessionId);
      }
    },
  };
}
