import { historyViewLeaves, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { isDurableHistoryAnchor, type DurableHistoryAnchor } from './durableOutbox';
import { replaceCachedSessionMessages } from './mobileSessionMessageCache';
import { historyDiskAuthority, readHistoryDisk, writeHistoryDisk } from './remoteHistoryDiskCache';
import { findRemoteHistoryView } from './remoteHistoryViews';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteMessage } from './types';

export function readHistoryAnchor(
  message?: Pick<RemoteMessage, 'createdAt' | 'rowid'>,
): DurableHistoryAnchor | undefined {
  if (!message) return undefined;
  const anchor = { createdAt: message.createdAt, rowid: message.rowid };
  return isDurableHistoryAnchor(anchor) ? anchor : undefined;
}

/** Positive, device-scoped user history with its host ordering anchor when available. */
export function observedOutboxHistory(
  deviceId: string,
  sessionId: string,
  clientId: string,
): boolean | DurableHistoryAnchor {
  const matches = (row: RemoteMessage) => row.role === 'user'
    && row.sessionId === sessionId && row.clientId === clientId;
  const storeMatch = remoteSessionStore.getSessionDeviceId(sessionId) === deviceId
    ? remoteSessionStore.getMessages(sessionId).find(matches)
    : undefined;
  if (storeMatch) return readHistoryAnchor(storeMatch) ?? true;
  const snapshot = findRemoteHistoryView(deviceId, sessionId)?.getSnapshot();
  if (snapshot?.ready !== true) return false;
  for (const item of historyViewLeaves(snapshot.items)) {
    if (item.type !== 'messages') continue;
    const viewMatch = item.messages.find(matches);
    if (viewMatch) return readHistoryAnchor(viewMatch) ?? true;
  }
  return false;
}

/** Positive, device-scoped user history only; a missing page or queue item proves nothing. */
export function hasObservedOutboxHistory(deviceId: string, sessionId: string, clientId: string): boolean {
  return observedOutboxHistory(deviceId, sessionId, clientId) !== false;
}

/** A sent row can age out of the latest window; it must not become a pending bubble forever. */
function coversMessage(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  clientId: string,
  anchor?: Pick<RemoteMessage, 'createdAt' | 'rowid'>,
): boolean {
  if (!snapshot.ready) return false;
  const leaves = historyViewLeaves(snapshot.items);
  if (leaves.some(item => item.type === 'messages'
    && item.messages.some(row => row.role === 'user' && row.clientId === clientId))) return true;
  if (!anchor) return false;
  // User rows never fold into work. Skip leading work to find a stored boundary,
  // and use the host's (createdAt, rowid) order, not import/insertion order alone.
  const first = leaves.find(item => item.type === 'messages' && item.messages.length > 0);
  const oldest = first?.type === 'messages' ? first.messages[0] : undefined;
  if (!oldest || !Number.isFinite(anchor.rowid) || !Number.isFinite(oldest.rowid)) return false;
  const sentAt = Date.parse(anchor.createdAt), oldestAt = Date.parse(oldest.createdAt);
  return Number.isFinite(sentAt) && Number.isFinite(oldestAt)
    && (sentAt < oldestAt || (sentAt === oldestAt && anchor.rowid! < oldest.rowid!));
}

/** Keep the existing durable outbox until the representation used on reentry is on disk. */
export async function cacheOutboxHistory(
  deviceId: string,
  sessionId: string,
  clientId: string,
  isCurrent: () => boolean,
  historyAnchor?: DurableHistoryAnchor,
): Promise<boolean> {
  if (!isCurrent()) return false;
  const messages = remoteSessionStore.getMessages(sessionId);
  const message = messages.find(row => row.clientId === clientId && row.role === 'user');
  const anchor = readHistoryAnchor(message) ?? historyAnchor ?? message;
  const view = findRemoteHistoryView(deviceId, sessionId);
  const snapshot = view?.getSnapshot();
  if (snapshot && isHistoryViewUnavailable(snapshot.error)) {
    if (!message) return false;
    // Older hosts render the raw window. Do not turn a scheduled task into a long-term cache.
    if (remoteSessionStore.getSessionRetention(sessionId) !== 'regular') return true;
    // Revoke pre-handoff debounce writes before the existing serialized replacement.
    return await replaceCachedSessionMessages(deviceId, sessionId, messages) && isCurrent();
  }
  const authority = historyDiskAuthority(deviceId, sessionId);
  if (snapshot && coversMessage(snapshot, clientId, anchor)) {
    // Wait for a pending bounded Phase-2 gap bridge to finish before persisting so outbox
    // handoff never overwrites a fuller multi-page disk cache with a Phase-1-only window.
    if (view?.isBridgingGap()) return false;
    // Only status flags change during a refresh; these items already contain the confirmed row.
    const saved = await writeHistoryDisk(authority, { ...snapshot, loading: false, error: null });
    return saved && authority.current() && isCurrent();
  }
  // A mounted stale page still needs its local bubble even if disk is newer.
  if (snapshot) return false;
  const cached = await readHistoryDisk(authority);
  return !!cached && coversMessage(cached, clientId, anchor) && authority.current() && isCurrent();
}
