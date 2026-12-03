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
  hapticPlayed?: boolean;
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

/** Records that the user's swipe completion already played its success haptic on dispatch. */
export function markInboxDispositionHapticPlayed(
  rowKey: string,
  attempt: InboxDisposition,
): void {
  const disposition = dispositions.get(rowKey);
  if (disposition !== attempt) return;
  disposition.hapticPlayed = true;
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

function currentDisposition(rowKey: string, now: number): InboxDisposition | null {
  const entry = dispositions.get(rowKey);
  return entry && now - entry.at <= INBOX_DISPOSITION_TTL_MS ? entry : null;
}

/** Called while Pending is empty. Wait for in-flight writes; reject any unrelated departure. */
export function takeInboxClear(
  departedKeys: readonly string[],
  now = Date.now(),
): { status: 'waiting' | 'invalid' } | { status: 'success'; origin: InboxClearOrigin | null; hapticPlayed?: true } {
  if (departedKeys.length === 0) return { status: 'invalid' };
  const entries = departedKeys.map((key) => currentDisposition(key, now));
  if (entries.some((entry) => !entry)) {
    return { status: 'invalid' };
  }
  if (entries.some((entry) => entry?.status === 'pending')) {
    return { status: 'waiting' };
  }
  const last = entries.reduce((latest, entry) => (entry!.at >= latest!.at ? entry : latest))!;
  for (const key of departedKeys) dispositions.delete(key);
  return last.hapticPlayed
    ? { status: 'success', origin: last.origin, hapticPlayed: true }
    : { status: 'success', origin: last.origin };
}

export function observeInboxClear(
  departures: Map<string, InboxDisposition | null>,
  previousKeys: readonly string[],
  pendingKeys: readonly string[],
  now = Date.now(),
): ReturnType<typeof takeInboxClear> | null {
  const pending = new Set(pendingKeys);
  const previous = new Set(previousKeys);
  for (const key of pending) {
    if (!previous.has(key)) {
      departures.delete(key);
      forgetInboxDisposition(key);
    }
  }
  for (const key of previous) {
    if (!pending.has(key)) departures.set(key, currentDisposition(key, now));
  }
  for (const [key, attempt] of departures) {
    if (!attempt || currentDisposition(key, now) !== attempt) {
      departures.set(key, null);
    } else if (pending.size > 0 && attempt.status === 'success') {
      departures.delete(key);
      forgetInboxDisposition(key);
    }
  }
  if (pending.size > 0) return null;
  const clear = [...departures.values()].includes(null)
    ? { status: 'invalid' as const }
    : takeInboxClear([...departures.keys()], now);
  if (clear.status !== 'waiting') departures.clear();
  return clear;
}

export function resetInboxClearCelebrationForTest(): void {
  dispositions.clear();
  nextTouchOrigin = null;
  listeners.clear();
}
