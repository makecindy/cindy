import { useSyncExternalStore } from 'react';

type Listener = () => void;

/**
 * Tracks the row keys currently classified into the mounted TaskInbox's
 * `working` section (running or quiet active-automation follow-up).
 * `null` means no TaskInbox is currently mounted (e.g. Tasks mode or a
 * secondary window without the main sidebar).
 */
let ownerToken: object | null = null;
let workingRowKeys: ReadonlySet<string> | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setsEqual(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const key of a) {
    if (!b.has(key)) return false;
  }
  return true;
}

export function publishInboxWorkingRowKeys(owner: object, next: ReadonlySet<string>): void {
  const sameOwner = ownerToken === owner;
  ownerToken = owner;
  if (sameOwner && setsEqual(workingRowKeys, next)) return;
  workingRowKeys = next;
  emit();
}

export function clearInboxWorkingRowKeys(owner: object): void {
  if (ownerToken !== owner) return;
  ownerToken = null;
  if (workingRowKeys === null) return;
  workingRowKeys = null;
  emit();
}

export function isInboxWorkingRow(rowKey: string): boolean {
  return workingRowKeys?.has(rowKey) === true;
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Returns `true`/`false` from the mounted TaskInbox when available, or `null`
 * when no TaskInbox is mounted so callers (like secondary window headers) can
 * fall back to local live signals.
 */
export function useInboxWorkingRow(rowKey: string): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => (workingRowKeys === null ? null : workingRowKeys.has(rowKey)),
    () => null,
  );
}
