import { useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

type Notes = ReadonlyMap<string, string>;
const empty: Notes = new Map();
const listeners = new Set<() => void>();
let snapshot: { owner: DataOwnerGeneration; notes: Notes; stale: boolean } | undefined;
let pending: { owner: DataOwnerGeneration; dirty: boolean; done: Promise<void> } | undefined;
let disconnect: (() => void) | undefined;

function publish() {
  for (const listener of listeners) listener();
}

function stamp(owner: DataOwnerGeneration) {
  return { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
}

function refresh(invalidated = false): Promise<void> {
  const owner = getDataOwnerGeneration();
  const api = window.electronAPI?.providerShare;
  if (!owner.dataOwnerId || !api?.readReceivedNotes) return Promise.resolve();
  if (invalidated && snapshot) snapshot.stale = true;
  if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
    if (invalidated) pending.dirty = true;
    return pending.done;
  }

  const read = { owner, dirty: false, done: Promise.resolve() };
  pending = read;
  read.done = (async () => {
    // A notification during the read can describe a later commit. Read once more
    // after the current request settles, even if that superseded request failed.
    try {
      do {
        read.dirty = false;
        try {
          const result = await api.readReceivedNotes(stamp(owner));
          if (pending !== read || !isDataOwnerGenerationCurrent(owner)) return;
          if (!read.dirty) {
            snapshot = { owner, notes: new Map(Object.entries(result)), stale: false };
            publish();
          }
        } catch (error) {
          if (!read.dirty) throw error;
        }
      } while (read.dirty && pending === read && isDataOwnerGenerationCurrent(owner));
    } finally {
      if (pending === read) pending = undefined;
    }
  })();
  return read.done;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const reload = () => { void refresh().catch(() => {}); };
    const offOwner = subscribeDataOwnerGeneration(() => {
      snapshot = undefined;
      publish();
      reload();
    });
    const offNotes = window.electronAPI?.providerShare?.onReceivedNotesChanged?.(owner => {
      if (isDataOwnerPushStampCurrent(owner)) void refresh(true).catch(() => {});
    });
    disconnect = () => { offOwner(); offNotes?.(); };
    reload();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      disconnect?.();
      pending = undefined;
      snapshot = undefined;
    }
  };
}

function getSnapshot() {
  return snapshot && isDataOwnerGenerationCurrent(snapshot.owner) ? snapshot.notes : empty;
}

export function useReceivedShareNotes() {
  return useSyncExternalStore(subscribe, getSnapshot, () => empty);
}

export function useReceivedShareNoteOwner() {
  return useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
}

export async function loadReceivedShareNote(owner: DataOwnerGeneration, shareId: string) {
  if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Account changed');
  if (!snapshot || snapshot.stale || !isDataOwnerGenerationCurrent(snapshot.owner)) await refresh();
  if (!snapshot || snapshot.stale || !isDataOwnerGenerationCurrent(owner) || !isDataOwnerGenerationCurrent(snapshot.owner))
    throw new Error('Share notes unavailable');
  return snapshot.notes.get(shareId) ?? '';
}

export async function saveReceivedShareNote(owner: DataOwnerGeneration, shareId: string, value: string) {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) throw new Error('Account changed');
  await window.electronAPI.providerShare.setReceivedNote(stamp(owner), shareId, value);
  // Main notifies every subscribed window, including the writer.
}
