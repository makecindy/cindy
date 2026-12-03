import { useSyncExternalStore } from 'react';

type Listener = () => void;

/**
 * Tracks Working membership for tasks actually classified by TaskInbox.
 * Missing row keys fall back to live signals, even when the sidebar is mounted.
 */
let ownerToken: object | null = null;
let workingByRow: ReadonlyMap<string, boolean> | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

function mapsEqual(a: ReadonlyMap<string, boolean> | null, b: ReadonlyMap<string, boolean>): boolean {
  if (a === b) return true;
  if (!a || a.size !== b.size) return false;
  for (const [key, working] of a) {
    if (b.get(key) !== working) return false;
  }
  return true;
}

export function publishInboxWorkingRows(owner: object, next: ReadonlyMap<string, boolean>): void {
  const sameOwner = ownerToken === owner;
  ownerToken = owner;
  if (sameOwner && mapsEqual(workingByRow, next)) return;
  workingByRow = next;
  emit();
}

export function clearInboxWorkingRows(owner: object): void {
  if (ownerToken !== owner) return;
  ownerToken = null;
  workingByRow = null;
  emit();
}

export function getInboxWorkingRow(rowKey: string): boolean | null {
  return workingByRow?.get(rowKey) ?? null;
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useInboxWorkingRow(rowKey: string): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => getInboxWorkingRow(rowKey),
    () => null,
  );
}
