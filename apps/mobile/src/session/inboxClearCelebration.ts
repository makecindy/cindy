/**
 * Mobile inbox clear celebration adapter over the shared state machine
 * (@cindy/maker-shared/inbox-clear-celebration).
 */
import {
  INBOX_DISPOSITION_TTL_MS,
  INBOX_PENDING_DISPOSITION_TTL_MS,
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
let nextTouchOrigin: InboxClearOrigin | null = null;

export interface MobileInboxCelebrationContext {
  accountGeneration: number;
  eligible: boolean;
  /** True while a visible HomeSurface is observing clears on screen (Home or persistent split pane). */
  homeObserving: boolean;
  readLivePendingKeys: () => readonly string[];
}

const inboxSurfaceContexts = new Map<symbol, MobileInboxCelebrationContext>();
const outboxReplyDispositions = new Map<
  string,
  { rowKey: string; attempt: InboxDisposition }
>();
const sessionReplyStartListeners = new Set<(rowKey: string, attempt: InboxDisposition) => void>();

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

export function publishMobileInboxCelebrationContext(
  token: symbol,
  context: MobileInboxCelebrationContext,
): void {
  // Re-insert so the most recently updated surface stays last.
  inboxSurfaceContexts.delete(token);
  inboxSurfaceContexts.set(token, context);
}

export function clearMobileInboxCelebrationContext(token: symbol): void {
  inboxSurfaceContexts.delete(token);
}

/**
 * Returns the active inbox surface context for the current account.
 * Prefers any visibly observing HomeSurface (Home / persistent iPad split view)
 * so session screens never double-fire alongside a visible sidebar.
 */
export function getMobileInboxCelebrationContext(
  accountGeneration: number,
): MobileInboxCelebrationContext | null {
  let fallbackEligible: MobileInboxCelebrationContext | null = null;
  for (const context of inboxSurfaceContexts.values()) {
    if (context.accountGeneration !== accountGeneration) continue;
    if (context.homeObserving) return context;
    if (context.eligible) fallbackEligible = context;
  }
  return fallbackEligible;
}

export function subscribeMobileSessionReplyStarts(
  listener: (rowKey: string, attempt: InboxDisposition) => void,
): () => void {
  sessionReplyStartListeners.add(listener);
  return () => {
    sessionReplyStartListeners.delete(listener);
  };
}

export function notifyMobileSessionReplyStarted(
  rowKey: string,
  attempt: InboxDisposition,
): void {
  for (const listener of sessionReplyStartListeners) listener(rowKey, attempt);
}

export function watchMobileInboxReplyClear(
  rowKey: string,
  attempt: InboxDisposition,
  readPendingKeys: () => readonly string[] | null,
  subscribePendingKeys: (listener: () => void) => () => void,
  onClear: (origin: InboxClearOrigin | null) => void,
  onStop: () => void,
): (() => void) | null {
  const initialKeys = readPendingKeys();
  if (!initialKeys?.includes(rowKey)) return null;
  let previousKeys = initialKeys;
  const departures = new Map<string, InboxDisposition | null>();
  let deadline: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    unsubscribePendingKeys();
    unsubscribeDispositions();
    onStop();
  };
  const updateDeadline = (now: number) => {
    const nextDeadline = tracker.deadline(rowKey, attempt);
    if (nextDeadline === null || now > nextDeadline) return false;
    if (deadline !== nextDeadline) {
      deadline = nextDeadline;
      clearTimeout(timer);
      timer = setTimeout(stop, nextDeadline - now + 1);
    }
    return true;
  };
  const evaluate = () => {
    if (stopped) return;
    const now = Date.now();
    if (!updateDeadline(now)) return stop();
    const nextKeys = readPendingKeys();
    if (!nextKeys) return stop();
    const clear = tracker.observe(departures, previousKeys, nextKeys, now);
    previousKeys = nextKeys;
    if (clear?.status === 'success') {
      stop();
      onClear(clear.origin);
    } else if (clear?.status === 'invalid' || (departures.size === 0 && !nextKeys.includes(rowKey))) {
      stop();
    }
  };
  if (!updateDeadline(Date.now())) return null;
  const unsubscribePendingKeys = subscribePendingKeys(evaluate);
  const unsubscribeDispositions = tracker.subscribe(evaluate);
  return stop;
}

export function trackMobileOutboxReplyDisposition(
  clientId: string,
  rowKey: string,
  attempt: InboxDisposition,
  now = Date.now(),
): void {
  for (const [id, entry] of outboxReplyDispositions) {
    if (now - entry.attempt.at > INBOX_PENDING_DISPOSITION_TTL_MS) {
      outboxReplyDispositions.delete(id);
    }
  }
  outboxReplyDispositions.set(clientId, { rowKey, attempt });
}

export function settleMobileOutboxReplyDisposition(
  clientId: string,
  succeeded: boolean,
  now = Date.now(),
): void {
  const entry = outboxReplyDispositions.get(clientId);
  if (!entry) return;
  outboxReplyDispositions.delete(clientId);
  settleInboxDisposition(
    entry.rowKey,
    entry.attempt,
    succeeded,
    undefined,
    now,
  );
}

/** Start before optimistic row movement. A pending disposition never permits celebration. */
export function markInboxDisposition(
  rowKey: string,
  origin?: InboxClearOrigin | null,
  now = Date.now(),
): InboxDisposition {
  const resolvedOrigin = origin !== undefined ? origin : nextTouchOrigin;
  nextTouchOrigin = null;
  return tracker.mark(rowKey, resolvedOrigin, now);
}

export function markInboxSwipeDisposition(
  rowKey: string,
  origin?: InboxClearOrigin | null,
  now = Date.now(),
): InboxDisposition {
  const disposition = markInboxDisposition(rowKey, origin, now);
  disposition.skipCelebrationHaptic = true;
  return disposition;
}

/** Called for both success and every cancel, block and failure path. */
export function settleInboxDisposition(
  rowKey: string,
  attempt: InboxDisposition,
  succeeded: boolean,
  origin?: InboxClearOrigin | null,
  now = Date.now(),
): void {
  tracker.settle(rowKey, attempt, succeeded, {
    ...(origin !== undefined ? { origin } : {}),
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
  nextTouchOrigin = null;
  inboxSurfaceContexts.clear();
  outboxReplyDispositions.clear();
  sessionReplyStartListeners.clear();
}
