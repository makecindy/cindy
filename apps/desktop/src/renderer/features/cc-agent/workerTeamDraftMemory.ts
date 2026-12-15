import { useCallback, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { WorkerMemberDraft } from './workerFormDraft';
import type { TeamRoleSettings } from './workerTeamRoleSettings';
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
  roleSettings?: TeamRoleSettings;
  roleSettingsLeadId?: string;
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

export function workerTeamAppendDraftScope(owner: DataOwnerGeneration, teamId: string): WorkerTeamDraftScope | null {
  if (!teamId || owner.dataOwnerId === null) return null;
  return { key: JSON.stringify([owner.dataOwnerId, owner.generation, 'append', teamId]), owner };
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

export function clearArchivedWorkerTeamDraftMemory(owner: DataOwnerGeneration, leadId: string): void {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const scope = workerTeamDraftScope(owner, leadId);
  let changed = scope ? entries.delete(scope.key) : false;
  for (const [key, memory] of entries) {
    if (memory.roleSettingsLeadId !== leadId) continue;
    entries.delete(key);
    changed = true;
  }
  if (changed) notify();
}

function updateStoredDraft(scope: WorkerTeamDraftScope, action: (previous: WorkerTeamDraftMemory) => WorkerTeamDraftMemory): void {
  if (!isDataOwnerGenerationCurrent(scope.owner)) return;
  const previous = readWorkerTeamDraftMemory(scope);
  const next = action(previous);
  if (next === previous) return;
  if (Object.values(next).some((value) => value !== undefined)) entries.set(scope.key, next);
  else entries.delete(scope.key);
  notify();
}

export function removeAppendedDraftMembers(
  scope: WorkerTeamDraftScope,
  submittedMembers: ReadonlyMap<string, string>,
  batchSucceeded: boolean,
): void {
  if (!submittedMembers.size) return;
  updateStoredDraft(scope, memory => {
    let holdsEditedSubmission = false;
    const remove = (members: readonly WorkerMemberDraft[]) => {
      const remaining = members.filter(member => {
        const submitted = submittedMembers.get(member.id);
        if (submitted === undefined) return true;
        if (submitted === JSON.stringify(member.values)) return false;
        holdsEditedSubmission = true;
        return true;
      });
      return remaining.length === members.length ? members : remaining;
    };
    const { draft, unsavedDraft, favoriteDrafts } = memory;
    const members = draft && remove(draft.members);
    const unsaved = unsavedDraft && remove(unsavedDraft);
    const favorites = favoriteDrafts && new Map(favoriteDrafts);
    let changedFavorites = false;
    for (const [id, parked] of favoriteDrafts ?? []) {
      const remaining = remove(parked.members);
      if (remaining === parked.members) continue;
      favorites?.set(id, { ...parked, members: remaining });
      changedFavorites = true;
    }
    if (batchSucceeded && draft && members !== draft.members && !members?.length && !holdsEditedSubmission) return {};
    if (members === draft?.members && unsaved === unsavedDraft && !changedFavorites) return memory;
    return {
      ...memory,
      draft: draft && members !== draft.members ? { ...draft, members: members ?? [] } : draft,
      unsavedDraft: unsaved?.length ? unsaved : undefined,
      favoriteDrafts: changedFavorites ? favorites : favoriteDrafts,
    };
  });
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
    updateStoredDraft(scope, action);
  }, [scope]);
  return [scope ? stored : local, update] as const;
}
