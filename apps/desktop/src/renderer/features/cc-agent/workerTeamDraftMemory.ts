import { useCallback, useState, useSyncExternalStore, type SetStateAction } from 'react';
import {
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

export interface WorkerTeamFavoriteScratch {
  members: readonly WorkerMemberDraft[];
  editing: boolean;
  validated?: boolean;
}

interface WorkerTeamDraftMemory {
  draft?: WorkerTeamDraft;
  scratch?: WorkerTeamFavoriteScratch;
  selection?: { favoriteId: string | null; signature: string };
  baseline?: { scope: string; signature: string };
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

export function useWorkerTeamDraftMemoryField<K extends 'scratch' | 'selection' | 'baseline'>(
  scope: WorkerTeamDraftScope | null,
  field: K,
) {
  const [memory, update] = useWorkerTeamDraftMemory(scope);
  const setField = useCallback((action: SetStateAction<WorkerTeamDraftMemory[K]>) => {
    update((previous) => {
      const value = typeof action === 'function' ? action(previous[field]) : action;
      return previous[field] === value ? previous : { ...previous, [field]: value };
    });
  }, [field, update]);
  return [memory[field], setField] as const;
}
