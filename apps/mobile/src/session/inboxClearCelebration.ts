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
  { rowKey: string; attempt: InboxDisposition; origin: InboxClearOrigin | null }
>();
const sessionReplyStartListeners = new Set<(rowKey: string, origin: InboxClearOrigin | null) => void>();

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
  listener: (rowKey: string, origin: InboxClearOrigin | null) => void,
): () => void {
  sessionReplyStartListeners.add(listener);
  return () => {
    sessionReplyStartListeners.delete(listener);
  };
}

export function notifyMobileSessionReplyStarted(
  rowKey: string,
  origin: InboxClearOrigin | null,
): void {
  for (const listener of sessionReplyStartListeners) listener(rowKey, origin);
}

export function trackMobileOutboxReplyDisposition(
  clientId: string,
  rowKey: string,
  attempt: InboxDisposition,
  origin: InboxClearOrigin | null,
  now = Date.now(),
): void {
  for (const [id, entry] of outboxReplyDispositions) {
    if (now - entry.attempt.at > INBOX_PENDING_DISPOSITION_TTL_MS) {
      outboxReplyDispositions.delete(id);
    }
  }
  outboxReplyDispositions.set(clientId, { rowKey, attempt, origin });
}

export function updateMobileOutboxReplyOrigin(
  clientId: string,
  origin: InboxClearOrigin | null,
): void {
  const entry = outboxReplyDispositions.get(clientId);
  if (entry) entry.origin = origin;
}

export function settleMobileOutboxReplyDisposition(
  clientId: string,
  succeeded: boolean,
  origin?: InboxClearOrigin | null,
  now = Date.now(),
): void {
  const entry = outboxReplyDispositions.get(clientId);
  if (!entry) return;
  outboxReplyDispositions.delete(clientId);
  settleInboxDisposition(
    entry.rowKey,
    entry.attempt,
    succeeded,
    origin !== undefined ? origin : entry.origin,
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
