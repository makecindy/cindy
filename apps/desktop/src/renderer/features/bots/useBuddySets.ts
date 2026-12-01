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
export type BuddySetsChange = (current: BuddySetsState) => BuddySetsState;
export type BuddySetsUpdate = (change: BuddySetsChange) => boolean;
export type BuddySetsHookResult = [
  BuddySetsState,
  BuddySetsUpdate,
  BuddySetsStatus,
  () => void,
  boolean,
  () => void,
];

interface Snapshot {
  state: BuddySetsState;
  status: BuddySetsStatus;
  saveFailed: boolean;
}

interface PendingSave {
  ownerId: string;
  change: BuddySetsChange;
}

function readSnapshot(ownerId: string | null): Snapshot {
  const result = readBuddySetsResult(ownerId);
  return {
    state: result.status === 'ready' ? result.state : emptyBuddySets(),
    status: result.status,
    saveFailed: false,
  };
}

/** One replayable intent per owner: later changes fold into the pending closure. */
function composeChange(first: BuddySetsChange, second: BuddySetsChange): BuddySetsChange {
  return (current) => second(first(current));
}

/**
 * 本机、按账号的「伙伴集」展示偏好。切换账号重新读取,不入伙伴资料、不跨电脑同步。
 * 存储记录是唯一 owner:每次保存前重读一次,storage 事件负责同步其它窗口;
 * 未确认读成功或写入未提交时都不把乐观状态当成已保存(engineering-conventions.md §8.2)。
 * 一个账号只保留一份待重放修改:读失败、写失败、读重试和 storage 事件都走同一条
 * 恢复路径,避免丢弃用户刚提交的名字或把同一修改重放成两个集。
 */
export function useBuddySets(): BuddySetsHookResult {
  const { dataOwnerId } = useAuth();
  const [snapshot, setSnapshot] = useState<Snapshot>(() => readSnapshot(dataOwnerId));
  const pendingSave = useRef<PendingSave | null>(null);

  /** Sole owner of composition: replay already carries the full pending intent. */
  const pendingChangeFor = useCallback((ownerId: string, change: BuddySetsChange, replay: boolean) => {
    const pending = pendingSave.current;
    if (!replay && pending?.ownerId === ownerId) return composeChange(pending.change, change);
    return change;
  }, []);

  const attemptSave = useCallback((ownerId: string | null, change: BuddySetsChange, replay = false): boolean => {
    if (!ownerId) return false;
    const composite = pendingChangeFor(ownerId, change, replay);
    // Another window may have written since this hook last rendered: apply the
    // whole composite to the record on disk, never to a stale React snapshot.
    const stored = readBuddySetsResult(ownerId);
    if (stored.status !== 'ready') {
      pendingSave.current = { ownerId, change: composite };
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
    pendingSave.current = { ownerId, change: composite };
    setSnapshot({ state: stored.state, status: 'ready', saveFailed: true });
    return false;
  }, [pendingChangeFor]);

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
      attemptSave(pending.ownerId, pending.change, true);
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
    attemptSave(pending.ownerId, pending.change, true);
  }, [attemptSave, dataOwnerId]);

  // Without an account there is no owner-scoped store; never persist or surface
  // another account's containers. A failed read is not an empty record.
  const safeState = dataOwnerId && snapshot.status === 'ready' ? snapshot.state : emptyBuddySets();
  const saveFailed = snapshot.saveFailed && pendingSave.current?.ownerId === dataOwnerId;
  return [safeState, update, snapshot.status, retry, saveFailed, retrySave];
}
