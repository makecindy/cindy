import { historyLoadedItems, historyViewLeaves, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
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
  for (const item of historyViewLeaves(historyLoadedItems(snapshot))) {
    if (item.type !== 'messages') continue;
    const viewMatch = item.messages.find(matches);
    if (viewMatch) return readHistoryAnchor(viewMatch) ?? true;
  }
  return false;
}

export function hasObservedOutboxHistory(deviceId: string, sessionId: string, clientId: string): boolean {
  return observedOutboxHistory(deviceId, sessionId, clientId) !== false;
}

export function historySnapshotAgedOutAnchor(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  anchor?: Pick<RemoteMessage, 'createdAt' | 'rowid'>,
): boolean {
  if (!snapshot.ready || !anchor) return false;
  const sentAt = Date.parse(anchor.createdAt);
  if (!Number.isFinite(sentAt) || !Number.isFinite(anchor.rowid)) return false;
  const leaves = historyViewLeaves(snapshot.items);
  const first = leaves.find(item => item.type === 'messages' && item.messages.length > 0);
  const oldest = first?.type === 'messages' ? first.messages[0] : undefined;
  if (oldest) {
    if (!Number.isFinite(oldest.rowid)) return false;
    const oldestAt = Date.parse(oldest.createdAt);
    return Number.isFinite(oldestAt)
      && (sentAt < oldestAt || (sentAt === oldestAt && anchor.rowid! < oldest.rowid!));
  }
  const firstWork = leaves.find(
    item => item.type === 'work' && Number.isFinite(item.summary.startedAtMs) && item.summary.startedAtMs > 0,
  );
  return firstWork?.type === 'work' && sentAt < firstWork.summary.startedAtMs;
}

function coversMessage(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  clientId: string,
  anchor?: Pick<RemoteMessage, 'createdAt' | 'rowid'>,
): boolean {
  if (!snapshot.ready) return false;
  const leaves = historyViewLeaves(snapshot.items);
  if (leaves.some(item => item.type === 'messages'
    && item.messages.some(row => row.role === 'user' && row.clientId === clientId))) return true;
  return historySnapshotAgedOutAnchor(snapshot, anchor);
}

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
    if (remoteSessionStore.getSessionRetention(sessionId) !== 'regular') return true;
    return await replaceCachedSessionMessages(deviceId, sessionId, messages) && isCurrent();
  }
  const authority = historyDiskAuthority(deviceId, sessionId);
  if (snapshot && coversMessage(snapshot, clientId, anchor)) {
    if (view?.isBridgingGap()) return false;
    const saved = await writeHistoryDisk(authority, { ...snapshot, loading: false, error: null });
    return saved && authority.current() && isCurrent();
  }
  if (snapshot) return false;
  const cached = await readHistoryDisk(authority);
  return !!cached && coversMessage(cached, clientId, anchor) && authority.current() && isCurrent();
}
