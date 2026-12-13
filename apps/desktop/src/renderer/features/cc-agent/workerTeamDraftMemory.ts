import { useCallback, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { WorkerMemberDraft } from './workerFormDraft';
import type { WorkerTeamDraft } from './workerTeamDraft';

export interface WorkerTeamDraftScope {
  key: string;
  owner: DataOwnerGeneration;
}

interface FavoriteDraftBaseline {
  revision: number;
  signature: string;
  justSavedSignature?: string;
}

export interface ParkedFavoriteDraft extends FavoriteDraftBaseline {
  members: readonly WorkerMemberDraft[];
}

export interface WorkerTeamDraftMemory {
  draft?: WorkerTeamDraft;
  confirmedDraft?: WorkerTeamDraft;
  unsavedDraft?: readonly WorkerMemberDraft[];
  favoriteDrafts?: ReadonlyMap<string, ParkedFavoriteDraft>;
  selection?: ({ favoriteId: string } & FavoriteDraftBaseline) | { favoriteId: null; signature: string };
}

const empty: WorkerTeamDraftMemory = {};
const entries = new Map<string, WorkerTeamDraftMemory>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const unsubscribe = () => {};
const subscribeEmpty = () => unsubscribe;
const getEmpty = () => empty;

subscribeDataOwnerGeneration(() => {
  if (!entries.size) return;
  entries.clear();
  notify();
});

export function workerTeamDraftScope(owner: DataOwnerGeneration, leadId: string | undefined): WorkerTeamDraftScope | null {
  if (!leadId || owner.dataOwnerId === null) return null;
  return { key: JSON.stringify([owner.dataOwnerId, owner.generation, leadId]), owner };
}

function newTaskDraftKeyPrefix(owner: DataOwnerGeneration, draftKey: string): string {
  return JSON.stringify([owner.dataOwnerId, owner.generation, 'new-task', draftKey]) + ':';
}

export function newTaskWorkerTeamDraftScope(
  owner: DataOwnerGeneration,
  draftKey: string | undefined,
  hostDeviceId?: string | null,
): WorkerTeamDraftScope | null {
  if (!draftKey || owner.dataOwnerId === null) return null;
  return { key: newTaskDraftKeyPrefix(owner, draftKey) + JSON.stringify(hostDeviceId ?? null), owner };
}

export function clearNewTaskWorkerTeamDraftMemory(draftKey: string): void {
  const owner = getDataOwnerGeneration();
  if (!draftKey || owner.dataOwnerId === null || !entries.size) return;
  const prefix = newTaskDraftKeyPrefix(owner, draftKey);
  let changed = false;
  for (const key of entries.keys()) {
    if (!key.startsWith(prefix)) continue;
    entries.delete(key);
    changed = true;
  }
  if (changed) notify();
}

export function readWorkerTeamDraftMemory(scope: WorkerTeamDraftScope): WorkerTeamDraftMemory {
  return isDataOwnerGenerationCurrent(scope.owner) ? entries.get(scope.key) ?? empty : empty;
}

export function clearWorkerTeamDraftMemory(scope: WorkerTeamDraftScope | null): void {
  if (scope && isDataOwnerGenerationCurrent(scope.owner) && entries.delete(scope.key)) notify();
}

export function useWorkerTeamDraftMemory(scope: WorkerTeamDraftScope | null) {
  const [local, setLocal] = useState<WorkerTeamDraftMemory>(empty);
  const getSnapshot = useCallback(() => scope ? readWorkerTeamDraftMemory(scope) : empty, [scope]);
  const stored = useSyncExternalStore(scope ? subscribe : subscribeEmpty, getSnapshot, getEmpty);
  const update = useCallback((action: (previous: WorkerTeamDraftMemory) => WorkerTeamDraftMemory) => {
    if (!scope) {
      setLocal(action);
      return;
    }
    if (!isDataOwnerGenerationCurrent(scope.owner)) return;
    const previous = readWorkerTeamDraftMemory(scope);
    const next = action(previous);
    if (next === previous) return;
    if (Object.values(next).some((value) => value !== undefined)) entries.set(scope.key, next);
    else entries.delete(scope.key);
    notify();
  }, [scope]);
  return [scope ? stored : local, update] as const;
}
