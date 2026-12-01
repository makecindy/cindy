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
/** A change may name the request it belongs to; resubmission replaces that request's intent. */
export type BuddySetsChange = ((current: BuddySetsState) => BuddySetsState) & {
  requestId?: string;
};
export type BuddySetsUpdate = (change: BuddySetsChange) => boolean;
export type BuddySetsCancel = (requestId: string) => void;
export type BuddySetsHookResult = [
  BuddySetsState,
  BuddySetsUpdate,
  BuddySetsStatus,
  () => void,
  boolean,
  () => void,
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
  /** Ordered, replayable intents; one named request owns at most one intent. */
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

/** One pending slot per owner; a named request replaces its own intent in place. */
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

/**
 * 本机、按账号的「伙伴集」展示偏好。切换账号重新读取,不入伙伴资料、不跨电脑同步。
 * 存储记录是唯一 owner:每次保存前重读一次,storage 事件负责同步其它窗口;
 * 未确认读成功或写入未提交时都不把乐观状态当成已保存(engineering-conventions.md §8.2)。
 * 一个账号只保留一份有序的待重放意图:同一命名请求只替换自己的意图,
 * 取消命名请求只撤销该请求的意图,其它待提交修改仍按原顺序重放。
 */
export function useBuddySets(): BuddySetsHookResult {
  const { dataOwnerId } = useAuth();
  const [snapshot, setSnapshot] = useState<Snapshot>(() => readSnapshot(dataOwnerId));
  const pendingSave = useRef<PendingSave | null>(null);

  const attemptSave = useCallback((ownerId: string | null, change: BuddySetsChange, replay = false): boolean => {
    if (!ownerId) return false;
    const prior = pendingSave.current?.ownerId === ownerId ? pendingSave.current : null;
    // Replay already owns the full ordered intent list; the change argument is
    // only a fallback when an older caller retries without a pending slot.
    const pending = replay
      ? prior ?? { ownerId, intents: [{ change, requestId: change.requestId }] }
      : mergePending(prior, ownerId, change);
    const composite = composePending(pending.intents);
    // Another window may have written since this hook last rendered: apply the
    // whole composite to the record on disk, never to a stale React snapshot.
    const stored = readBuddySetsResult(ownerId);
    if (stored.status !== 'ready') {
      pendingSave.current = pending;
      setSnapshot({ state: emptyBuddySets(), status: stored.status, saveFailed: true });
      return false;
    }
    const next = normalizeBuddySets(composite(stored.state));
    if (writeBuddySets(ownerId, next)) {
      // Clear pending only after the full composite has been committed.
      pendingSave.current = null;
      setSnapshot({ state: next, status: 'ready', saveFailed: false });
      return true;
    }
    pendingSave.current = pending;
    setSnapshot({ state: stored.state, status: 'ready', saveFailed: true });
    return false;
  }, []);

  const refresh = useCallback((preservePending = true) => {
    if (!preservePending) pendingSave.current = null;
    const next = readSnapshot(dataOwnerId);
    const pending = preservePending && dataOwnerId && pendingSave.current?.ownerId === dataOwnerId
      ? pendingSave.current
      : null;
    setSnapshot({ ...next, saveFailed: pending !== null });
    // A successful read retry is also a save retry: replay the same composite
    // intent against the freshest record instead of restoring the old snapshot.
    if (next.status === 'ready' && pending) {
      attemptSave(pending.ownerId, composePending(pending.intents), true);
    }
  }, [attemptSave, dataOwnerId]);

  useEffect(() => {
    refresh(false);
    if (!dataOwnerId || typeof window === 'undefined') return;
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
    if (!pending || pending.ownerId !== dataOwnerId) return;
    attemptSave(pending.ownerId, composePending(pending.intents), true);
  }, [attemptSave, dataOwnerId]);

  const cancel = useCallback<BuddySetsCancel>((requestId) => {
    if (!dataOwnerId || !requestId) return;
    const pending = pendingSave.current;
    if (!pending || pending.ownerId !== dataOwnerId) return;
    const intents = pending.intents.filter((intent) => intent.requestId !== requestId);
    if (intents.length === pending.intents.length) return;
    pendingSave.current = intents.length > 0 ? { ownerId: pending.ownerId, intents } : null;
    // Dismissal never replays or writes; it only drops the canceled intent and
    // refreshes the visible state from the authoritative stored record.
    const next = readSnapshot(dataOwnerId);
    setSnapshot({ ...next, saveFailed: pendingSave.current !== null });
  }, [dataOwnerId]);

  // Without an account there is no owner-scoped store; never persist or surface
  // another account's containers. A failed read is not an empty record.
  const safeState = dataOwnerId && snapshot.status === 'ready' ? snapshot.state : emptyBuddySets();
  const saveFailed = snapshot.saveFailed && pendingSave.current?.ownerId === dataOwnerId;
  return [safeState, update, snapshot.status, retry, saveFailed, retrySave, cancel];
}
