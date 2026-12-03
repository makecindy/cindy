/**
 * Shared inbox clear celebration state machine for Desktop and Mobile.
 *
 * Rules (docs/product-rules/task-inbox.md):
 * - Fire only when explicit user actions — Done / archive, Snooze, or replying
 *   (sending a message or responding to a pending prompt) — settle as succeeded
 *   and account for the transition that empties Pending (plus any rapid-fire
 *   in-flight explicit dispositions carried into that transition).
 * - Earlier departures while Pending remained non-empty — whether background
 *   moves or already-confirmed explicit dispositions from >30s earlier — must
 *   not block a subsequent clear.
 * - While a disposition is still in flight (e.g. an open archive confirmation
 *   dialog), it does not expire at the 30s post-settle TTL; the 30s TTL begins
 *   once the write settles as succeeded.
 */

export const INBOX_DISPOSITION_TTL_MS = 30_000;
/** Safety expiry for an in-flight disposition whose caller never settles. */
export const INBOX_PENDING_DISPOSITION_TTL_MS = 10 * 60_000;

export interface InboxClearOrigin {
  x: number;
  y: number;
}

export interface InboxDisposition {
  /** Timestamp used for TTL expiration (refreshed when settling as success). */
  at: number;
  /** Timestamp when `origin` was captured, used to select the latest user action. */
  originAt: number;
  status: 'pending' | 'success';
  origin: InboxClearOrigin | null;
  skipCelebrationHaptic?: true;
}

export type InboxClearResult =
  | { status: 'waiting' | 'invalid' }
  | { status: 'success'; origin: InboxClearOrigin | null; skipCelebrationHaptic?: true };

export interface SettleInboxDispositionOptions {
  /** Pass `null` to clear to fallback header origin; omit/`undefined` to keep existing origin. */
  origin?: InboxClearOrigin | null;
  now?: number;
}

export interface InboxClearTracker {
  mark(rowKey: string, origin: InboxClearOrigin | null, now?: number): InboxDisposition;
  settle(
    rowKey: string,
    attempt: InboxDisposition,
    succeeded: boolean,
    options?: SettleInboxDispositionOptions,
  ): void;
  forget(rowKey: string): void;
  deadline(rowKey: string, attempt: InboxDisposition): number | null;
  subscribe(listener: () => void): () => void;
  takeClear(departedKeys: readonly string[], now?: number): InboxClearResult;
  observe(
    departures: Map<string, InboxDisposition | null>,
    previousKeys: readonly string[],
    pendingKeys: readonly string[],
    now?: number,
  ): InboxClearResult | null;
  reset(): void;
}

function dispositionDeadline(entry: InboxDisposition): number {
  return entry.at + (entry.status === 'pending'
    ? INBOX_PENDING_DISPOSITION_TTL_MS
    : INBOX_DISPOSITION_TTL_MS);
}

export function createInboxClearTracker(): InboxClearTracker {
  const dispositions = new Map<string, InboxDisposition>();
  const listeners = new Set<() => void>();

  const currentDisposition = (rowKey: string, now: number): InboxDisposition | null => {
    const entry = dispositions.get(rowKey);
    if (!entry) return null;
    if (now > dispositionDeadline(entry)) {
      dispositions.delete(rowKey);
      return null;
    }
    return entry;
  };

  const forget = (rowKey: string): void => {
    dispositions.delete(rowKey);
  };

  const mark = (
    rowKey: string,
    origin: InboxClearOrigin | null,
    now = Date.now(),
  ): InboxDisposition => {
    for (const [key, entry] of dispositions) {
      if (now > dispositionDeadline(entry)) dispositions.delete(key);
    }
    const disposition: InboxDisposition = {
      at: now,
      originAt: now,
      status: 'pending',
      origin,
    };
    dispositions.set(rowKey, disposition);
    return disposition;
  };

  const settle = (
    rowKey: string,
    attempt: InboxDisposition,
    succeeded: boolean,
    options?: SettleInboxDispositionOptions,
  ): void => {
    const disposition = dispositions.get(rowKey);
    if (disposition !== attempt || disposition.status !== 'pending') return;
    const settledAt = options?.now ?? Date.now();
    if (succeeded && settledAt <= dispositionDeadline(disposition)) {
      disposition.status = 'success';
      disposition.at = settledAt;
      if (options?.origin !== undefined) {
        disposition.origin = options.origin;
        disposition.originAt = settledAt;
      }
    } else {
      dispositions.delete(rowKey);
    }
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const takeClear = (departedKeys: readonly string[], now = Date.now()): InboxClearResult => {
    if (departedKeys.length === 0) return { status: 'invalid' };
    const entries = departedKeys.map((key) => currentDisposition(key, now));
    if (entries.some((entry) => !entry)) {
      return { status: 'invalid' };
    }
    if (entries.some((entry) => entry?.status === 'pending')) {
      return { status: 'waiting' };
    }
    const last = entries.reduce((latest, entry) => (entry!.originAt >= latest!.originAt ? entry : latest))!;
    for (const key of departedKeys) dispositions.delete(key);
    return last.skipCelebrationHaptic
      ? { status: 'success', origin: last.origin, skipCelebrationHaptic: true }
      : { status: 'success', origin: last.origin };
  };

  const observe = (
    departures: Map<string, InboxDisposition | null>,
    previousKeys: readonly string[],
    pendingKeys: readonly string[],
    now = Date.now(),
  ): InboxClearResult | null => {
    const pending = new Set(pendingKeys);
    const previous = new Set(previousKeys);

    // Any row arriving or returning to Pending starts a fresh lifecycle and cannot reuse an old success.
    for (const key of pending) {
      if (!previous.has(key)) {
        departures.delete(key);
        forget(key);
      }
    }

    if (pending.size > 0) {
      // Pending is still non-empty: only retain in-flight ('pending') explicit departures so
      // rapid-fire clearing across the last few items still waits for concurrent writes.
      // Background departures and already-confirmed earlier writes do not empty Pending and
      // must not poison or expire a later clear.
      for (const key of previous) {
        if (pending.has(key)) continue;
        const entry = currentDisposition(key, now);
        if (entry?.status === 'pending') {
          departures.set(key, entry);
        } else {
          departures.delete(key);
          if (entry?.status === 'success') forget(key);
        }
      }
      for (const [key, attempt] of departures) {
        const current = attempt ? currentDisposition(key, now) : null;
        if (!current || current !== attempt) {
          departures.delete(key);
        } else if (current.status === 'success') {
          departures.delete(key);
          forget(key);
        }
      }
      return null;
    }

    // Pending is now empty: every row leaving in this clearing transition (plus any in-flight
    // explicit departures carried into it) must settle successfully.
    for (const key of previous) {
      departures.set(key, currentDisposition(key, now));
    }
    if (departures.size === 0) return null;

    for (const [key, attempt] of departures) {
      if (!attempt || currentDisposition(key, now) !== attempt) {
        departures.set(key, null);
      }
    }
    const clear: InboxClearResult = [...departures.values()].includes(null)
      ? { status: 'invalid' }
      : takeClear([...departures.keys()], now);
    if (clear.status !== 'waiting') departures.clear();
    return clear;
  };

  const reset = (): void => {
    dispositions.clear();
    listeners.clear();
  };

  const deadline = (rowKey: string, attempt: InboxDisposition): number | null =>
    dispositions.get(rowKey) === attempt ? dispositionDeadline(attempt) : null;

  return { mark, settle, forget, deadline, subscribe, takeClear, observe, reset };
}
