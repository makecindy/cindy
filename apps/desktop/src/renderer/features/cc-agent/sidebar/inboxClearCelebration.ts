/** 收件箱清空礼花：只有明确操作写入成功，且所有离开的行都属于这次操作，才放。 */
export const INBOX_DISPOSITION_TTL_MS = 30_000;

export interface InboxClearOrigin { x: number; y: number }
export type InboxDisposition = { at: number; status: 'pending' | 'success'; origin: InboxClearOrigin | null };
const dispositions = new Map<string, InboxDisposition>();
let lastInputOrigin: InboxClearOrigin | null = null;
const listeners = new Set<() => void>();

function isExpiredDisposition(disposition: InboxDisposition, now: number): boolean {
  return disposition.status === 'success' && now - disposition.at > INBOX_DISPOSITION_TTL_MS;
}

export function recordInboxPointer(x: number, y: number): void {
  lastInputOrigin = { x, y };
}

/** A keyboard action explicitly invalidates any earlier pointer position. */
export function recordInboxKeyboard(): void {
  lastInputOrigin = null;
}

/** Start before optimistic row movement. A pending disposition never permits celebration. */
export function markInboxDisposition(rowKey: string, now = Date.now()): InboxDisposition {
  for (const [key, entry] of dispositions) {
    if (isExpiredDisposition(entry, now)) dispositions.delete(key);
  }
  const disposition: InboxDisposition = { at: now, status: 'pending', origin: lastInputOrigin };
  dispositions.set(rowKey, disposition);
  return disposition;
}

/** Called for both success and every cancel, block and failure path. */
export function settleInboxDisposition(
  rowKey: string,
  attempt: InboxDisposition,
  succeeded: boolean,
  now = Date.now(),
): void {
  const disposition = dispositions.get(rowKey);
  if (disposition !== attempt) return;
  if (succeeded) {
    disposition.at = now;
    disposition.status = 'success';
    disposition.origin = lastInputOrigin;
  } else {
    dispositions.delete(rowKey);
  }
  for (const listener of listeners) listener();
}

export function subscribeInboxDispositions(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A row returning to Pending starts a new lifecycle and cannot reuse an old success. */
export function forgetInboxDisposition(rowKey: string): void {
  dispositions.delete(rowKey);
}

/** Called while Pending is empty. Wait for in-flight writes; reject any unrelated departure. */
export function takeInboxClear(
  departedKeys: readonly string[],
  now = Date.now(),
): { status: 'waiting' | 'invalid' } | { status: 'success'; origin: InboxClearOrigin | null } {
  if (departedKeys.length === 0) return { status: 'invalid' };
  const entries = departedKeys.map(key => dispositions.get(key));
  if (entries.some(entry => !entry || isExpiredDisposition(entry, now))) return { status: 'invalid' };
  if (entries.some(entry => entry?.status === 'pending')) return { status: 'waiting' };
  const last = entries.reduce((latest, entry) => entry!.at >= latest!.at ? entry : latest)!;
  for (const key of departedKeys) dispositions.delete(key);
  return { status: 'success', origin: last.origin };
}

export function resetInboxClearCelebrationForTest(): void {
  dispositions.clear();
  lastInputOrigin = null;
  listeners.clear();
}
