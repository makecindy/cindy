/**
 * Mobile inbox clear celebration tracker (aligned with desktop TaskInbox / task-inbox.md):
 * only celebrates when explicit Done / archive / Snooze actions settle successfully and
 * every task that left Pending in this clearing cycle came from those actions.
 */
export const INBOX_DISPOSITION_TTL_MS = 30_000;

export interface InboxClearOrigin {
  x: number;
  y: number;
}

export type InboxDisposition = {
  at: number;
  status: 'pending' | 'success';
  origin: InboxClearOrigin | null;
};

const dispositions = new Map<string, InboxDisposition>();
let nextTouchOrigin: InboxClearOrigin | null = null;
const listeners = new Set<() => void>();

export function inboxCelebrationRowKey(session: {
  id: string;
  deviceLinkDeviceId?: string | null;
}): string {
  return `inbox:${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}

/** Records the touch/row window point for the immediately following swipe completion. */
export function recordInboxOrigin(origin: InboxClearOrigin | null): void {
  nextTouchOrigin = origin;
}

/** Start before optimistic row movement. A pending disposition never permits celebration. */
export function markInboxDisposition(
  rowKey: string,
  origin?: InboxClearOrigin | null,
  now = Date.now(),
): InboxDisposition {
  for (const [key, entry] of dispositions) {
    if (now - entry.at > INBOX_DISPOSITION_TTL_MS) dispositions.delete(key);
  }
  const resolvedOrigin = origin !== undefined ? origin : nextTouchOrigin;
  nextTouchOrigin = null;
  const disposition: InboxDisposition = { at: now, status: 'pending', origin: resolvedOrigin };
  dispositions.set(rowKey, disposition);
  return disposition;
}

/** Called for both success and every cancel, block and failure path. */
export function settleInboxDisposition(
  rowKey: string,
  attempt: InboxDisposition,
  succeeded: boolean,
  origin?: InboxClearOrigin | null,
): void {
  const disposition = dispositions.get(rowKey);
  if (disposition !== attempt) return;
  if (succeeded) {
    disposition.status = 'success';
    if (origin !== undefined) disposition.origin = origin;
  } else {
    dispositions.delete(rowKey);
  }
  for (const listener of listeners) listener();
}

export function subscribeInboxDispositions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A row returning to Pending starts a new lifecycle and cannot reuse an old success. */
export function forgetInboxDisposition(rowKey: string): void {
  dispositions.delete(rowKey);
}

/** True while an explicit user disposition for this row is still awaiting write confirmation. */
export function isInboxDispositionPending(rowKey: string, now = Date.now()): boolean {
  const entry = dispositions.get(rowKey);
  return Boolean(entry && entry.status === 'pending' && now - entry.at <= INBOX_DISPOSITION_TTL_MS);
}

/** Called while Pending is empty. Wait for in-flight writes; reject any unrelated departure. */
export function takeInboxClear(
  departedKeys: readonly string[],
  now = Date.now(),
): { status: 'waiting' | 'invalid' } | { status: 'success'; origin: InboxClearOrigin | null } {
  if (departedKeys.length === 0) return { status: 'invalid' };
  const entries = departedKeys.map((key) => dispositions.get(key));
  if (entries.some((entry) => !entry || now - entry.at > INBOX_DISPOSITION_TTL_MS)) {
    return { status: 'invalid' };
  }
  if (entries.some((entry) => entry?.status === 'pending')) {
    return { status: 'waiting' };
  }
  const last = entries.reduce((latest, entry) => (entry!.at >= latest!.at ? entry : latest))!;
  for (const key of departedKeys) dispositions.delete(key);
  return { status: 'success', origin: last.origin };
}

export function resetInboxClearCelebrationForTest(): void {
  dispositions.clear();
  nextTouchOrigin = null;
  listeners.clear();
}
