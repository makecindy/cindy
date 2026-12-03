/**
 * Desktop inbox clear celebration adapter over the shared state machine
 * (@cindy/maker-shared/inbox-clear-celebration).
 */
import {
  INBOX_DISPOSITION_TTL_MS,
  createInboxClearTracker,
  type InboxClearOrigin,
  type InboxClearResult,
  type InboxDisposition,
} from '@cindy/maker-shared/inbox-clear-celebration';

export {
  INBOX_DISPOSITION_TTL_MS,
  type InboxClearOrigin,
  type InboxClearResult,
  type InboxDisposition,
};

const tracker = createInboxClearTracker();
let lastInputOrigin: InboxClearOrigin | null = null;

export function recordInboxPointer(x: number, y: number): void {
  lastInputOrigin = { x, y };
}

/** A keyboard action explicitly invalidates any earlier pointer position. */
export function recordInboxKeyboard(): void {
  lastInputOrigin = null;
}

/** Start before optimistic row movement. A pending disposition never permits celebration. */
export function markInboxDisposition(
  rowKey: string,
  now = Date.now(),
): InboxDisposition {
  return tracker.mark(rowKey, lastInputOrigin, now);
}

/** Called for both success and every cancel, block and failure path. */
export function settleInboxDisposition(
  rowKey: string,
  attempt: InboxDisposition,
  succeeded: boolean,
  now = Date.now(),
): void {
  tracker.settle(rowKey, attempt, succeeded, {
    origin: lastInputOrigin,
    now,
  });
}

export function subscribeInboxDispositions(listener: () => void): () => void {
  return tracker.subscribe(listener);
}

/** A row returning to Pending starts a new lifecycle and cannot reuse an old success. */
export function forgetInboxDisposition(rowKey: string): void {
  tracker.forget(rowKey);
}

/** Called while Pending is empty. Wait for in-flight writes; reject any unrelated departure. */
export function takeInboxClear(
  departedKeys: readonly string[],
  now = Date.now(),
): InboxClearResult {
  return tracker.takeClear(departedKeys, now);
}

export function observeInboxClear(
  departures: Map<string, InboxDisposition | null>,
  previousKeys: readonly string[],
  pendingKeys: readonly string[],
  now = Date.now(),
): InboxClearResult | null {
  return tracker.observe(departures, previousKeys, pendingKeys, now);
}

export function resetInboxClearCelebrationForTest(): void {
  tracker.reset();
  lastInputOrigin = null;
}
