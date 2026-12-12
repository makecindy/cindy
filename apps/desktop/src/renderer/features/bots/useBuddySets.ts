import { useCallback, useEffect, useRef, useState } from 'react';
import {
  emptyBuddySets,
  normalizeBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';
import {
  buddySetsStorageKey,
  readBuddySetsResult,
  writeBuddySets,
  type BuddySetsReadResult,
} from './buddySetsPrefs';
import { useAuth } from '@/contexts/AuthContext';

export type BuddySetsStatus = BuddySetsReadResult['status'];
export type BuddySetsChange = ((current: BuddySetsState) => BuddySetsState) & {
  requestId?: string;
};
export type BuddySetsUpdate = (change: BuddySetsChange) => BuddySetsState | null;
export type BuddySetsCancel = (requestId: string) => void;
export type BuddySetsHookResult = [
  BuddySetsState,
  BuddySetsUpdate,
  BuddySetsStatus,
  () => BuddySetsStatus,
  boolean,
  () => BuddySetsState | null,
  BuddySetsCancel,
];

interface Snapshot {
  state: BuddySetsState;
  status: BuddySetsStatus;
  saveFailed: boolean;
}

interface PendingIntent {
  change: BuddySetsChange;
  requestId?: string;
}

interface PendingSave {
  ownerId: string;
  intents: PendingIntent[];
}

function readSnapshot(ownerId: string | null): Snapshot {
  const result = readBuddySetsResult(ownerId);
  return {
    state: result.status === 'ready' ? result.state : emptyBuddySets(),
    status: result.status,
    saveFailed: false,
  };
}

function composePending(intents: readonly PendingIntent[]): BuddySetsChange {
  return (current) => intents.reduce((state, intent) => intent.change(state), current);
}

function mergePending(prior: PendingSave | null, ownerId: string, change: BuddySetsChange): PendingSave {
  if (!prior || prior.ownerId !== ownerId) {
    return { ownerId, intents: [{ change, requestId: change.requestId }] };
  }
  if (change.requestId) {
    const index = prior.intents.findIndex((intent) => intent.requestId === change.requestId);
    if (index >= 0) {
      return {
        ownerId,
        intents: prior.intents.map((intent, i) => i === index
          ? { change, requestId: change.requestId }
          : intent),
      };
    }
  }
  return {
    ownerId,
    intents: [...prior.intents, { change, requestId: change.requestId }],
  };
}

export function useBuddySets(): BuddySetsHookResult {
  const { dataOwnerId } = useAuth();
  const [snapshot, setSnapshot] = useState<Snapshot>(() => readSnapshot(dataOwnerId));
  const pendingSave = useRef<PendingSave | null>(null);

  const attemptSave = useCallback((ownerId: string | null, change: BuddySetsChange, replay = false): BuddySetsState | null => {
    if (!ownerId) return null;
    const stored = readBuddySetsResult(ownerId);
    if (stored.status === 'unavailable') return null;
    const prior = pendingSave.current?.ownerId === ownerId ? pendingSave.current : null;
    const pending = replay
      ? prior ?? { ownerId, intents: [{ change, requestId: change.requestId }] }
      : mergePending(prior, ownerId, change);
    const composite = composePending(pending.intents);
    if (stored.status === 'error') {
      pendingSave.current = pending;
      setSnapshot({ state: emptyBuddySets(), status: stored.status, saveFailed: true });
      return null;
    }
    const changed = composite(stored.state);
    const next = changed === stored.state ? stored.state : normalizeBuddySets(changed);
    if (next === stored.state || writeBuddySets(ownerId, next)) {
      pendingSave.current = null;
      setSnapshot({ state: next, status: 'ready', saveFailed: false });
      return next;
    }
    pendingSave.current = pending;
    setSnapshot({ state: stored.state, status: 'ready', saveFailed: true });
    return null;
  }, []);

  const refresh = useCallback((preservePending = true) => {
    if (!preservePending) pendingSave.current = null;
    const next = readSnapshot(dataOwnerId);
    const pending = next.status !== 'unavailable' && preservePending && dataOwnerId && pendingSave.current?.ownerId === dataOwnerId
      ? pendingSave.current
      : null;
    setSnapshot({ ...next, saveFailed: pending !== null });
    if (next.status === 'ready' && pending) {
      attemptSave(pending.ownerId, composePending(pending.intents), true);
    }
    return next.status;
  }, [attemptSave, dataOwnerId]);

  useEffect(() => {
    if (refresh(false) === 'unavailable' || !dataOwnerId || typeof window === 'undefined') return;
    const key = buddySetsStorageKey(dataOwnerId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== key) return;
      refresh(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [dataOwnerId, refresh]);

  const update = useCallback<BuddySetsUpdate>((change) =>
    attemptSave(dataOwnerId, change), [attemptSave, dataOwnerId]);

  const retry = useCallback(() => refresh(true), [refresh]);

  const retrySave = useCallback(() => {
    const pending = pendingSave.current;
    if (!pending || pending.ownerId !== dataOwnerId) return null;
    return attemptSave(pending.ownerId, composePending(pending.intents), true);
  }, [attemptSave, dataOwnerId]);

  const cancel = useCallback<BuddySetsCancel>((requestId) => {
    if (!dataOwnerId || !requestId) return;
    const pending = pendingSave.current;
    if (!pending || pending.ownerId !== dataOwnerId) return;
    const intents = pending.intents.filter((intent) => intent.requestId !== requestId);
    if (intents.length === pending.intents.length) return;
    pendingSave.current = intents.length > 0 ? { ownerId: pending.ownerId, intents } : null;
    const next = readSnapshot(dataOwnerId);
    setSnapshot({ ...next, saveFailed: pendingSave.current !== null });
  }, [dataOwnerId]);

  const safeState = dataOwnerId && snapshot.status === 'ready' ? snapshot.state : emptyBuddySets();
  const saveFailed = snapshot.saveFailed && pendingSave.current?.ownerId === dataOwnerId;
  return [safeState, update, snapshot.status, retry, saveFailed, retrySave, cancel];
}
