import { useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  normalizeProviderShareMemberNote,
  PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH,
} from '../../../shared/providerShareMemberNote';

const PREFIX = 'cindy.receivedShareNote.v1.';
const listeners = new Set<() => void>();
let revision = 0;

function invalidate() {
  revision++;
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key === null || event.key.startsWith(PREFIX)) invalidate();
}

function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener('storage', onStorage);
    // Another window may have saved a note while there were no subscribers.
    revision++;
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}

const getRevision = () => revision;

export function useReceivedShareNotesRevision() {
  return useSyncExternalStore(subscribe, getRevision, getRevision);
}

export function useReceivedShareNoteOwner() {
  return useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
}

// Separate entries let two windows rename different shares without a read-modify-write race.
function storageKey(ownerId: string, shareId: string) {
  return PREFIX + JSON.stringify([ownerId, shareId]);
}

export function readReceivedShareNote(ownerId: string | null, shareId: string) {
  if (!ownerId) return '';
  try {
    return window.localStorage.getItem(storageKey(ownerId, shareId)) ?? '';
  } catch {
    return '';
  }
}

export function saveReceivedShareNote(owner: DataOwnerGeneration, shareId: string, value: string) {
  if (!owner.dataOwnerId || !isDataOwnerGenerationCurrent(owner)) throw new Error('Account changed');
  const note = normalizeProviderShareMemberNote(value);
  if (note.length > PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH) throw new Error('Note too long');
  const key = storageKey(owner.dataOwnerId, shareId);
  if (note) window.localStorage.setItem(key, note);
  else window.localStorage.removeItem(key);
  invalidate();
}
