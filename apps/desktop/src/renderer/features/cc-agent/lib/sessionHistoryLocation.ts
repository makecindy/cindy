import { historyViewLeaves, isHistoryViewUnavailable, type HistoryViewController } from '@cindy/maker-shared/message-window';
import { isSessionHistorySearchMessage } from './sessionHistorySearch';
import {
  getRemoteHistoryView, makerChatStore, mapServerMessages, type ChatMessage, type HistoryChatMessage,
} from '@/lib/makerChatStore';
import { aroundMessagesByClientIdFor } from '@/lib/makerTransport';

type View = HistoryViewController<HistoryChatMessage>;

export interface SessionHistoryLocation {
  sessionId: string;
  tail: View;
  section: View;
}

export async function extendSessionHistoryLocation(
  reading: SessionHistoryLocation, anchor: ChatMessage, current: () => boolean,
): Promise<'extended' | 'connected' | null> {
  const active = () => current() && getRemoteHistoryView(reading.sessionId) === reading.tail;
  if (!anchor.createdAt || !active()) return null;
  if (historyViewLeaves(reading.tail.getSnapshot().items).some(item => item.type === 'messages'
    && item.messages.some(row => row.clientId === anchor.clientId && row.id === anchor.id))) return 'connected';
  const rows = await aroundMessagesByClientIdFor(reading.sessionId, anchor.clientId, { radius: 8 });
  if (!active()) return null;
  const index = rows.findIndex(row => row.sessionId === reading.sessionId && row.id === anchor.id);
  if (index < 0) return null;
  const successor = rows.slice(index + 1).filter(row => row.sessionId === reading.sessionId).at(-1);
  if (successor) {
    try {
      if (await reading.section.appendFollowingPage(successor.id, active)) return 'extended';
    } catch (error) {
      if (!isHistoryViewUnavailable(error)) throw error;
    }
  }
  if (!active()) return null;
  const overlap = await reading.tail.locate(anchor.clientId, anchor.createdAt, active);
  return active() && overlap && overlap.id === anchor.id ? 'connected' : null;
}

export async function locateSessionHistoryHit(
  sessionId: string, clientId: string, fromMsInclusive: number | undefined, botConversation: boolean,
  reading: SessionHistoryLocation | null, current: () => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  const tail = getRemoteHistoryView(sessionId);
  const isCurrent = () => current() && getRemoteHistoryView(sessionId) === tail;
  const visible = (row: ChatMessage) => row.clientId === clientId
    && isSessionHistorySearchMessage(row, botConversation)
    && (fromMsInclusive === undefined || Date.parse(row.createdAt ?? '') >= fromMsInclusive);
  if (tail && reading?.tail === tail && reading.sessionId === sessionId
    && historyViewLeaves(reading.section.getSnapshot().items).some(item => item.type === 'messages' && item.messages.some(visible))) {
    return { location: reading };
  }
  const tailSnapshot = tail?.getSnapshot();
  if (tail && tailSnapshot?.ready) {
    if (historyViewLeaves(tailSnapshot.items).some(item => item.type === 'messages' && item.messages.some(visible))
      || [...tailSnapshot.details.values()].some(detail => detail.messages.some(visible))) return { location: null };
  } else if (makerChatStore.getSnapshot(sessionId).messages.some(visible)) {
    return { location: null };
  }
  const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 8 });
  if (!isCurrent()) return null;
  const index = rows.findIndex(row => row.sessionId === sessionId && row.clientId === clientId);
  if (index < 0 || !mapServerMessages([rows[index]]).some(visible)) return null;
  if (tail?.getSnapshot().ready) {
    const successor = rows.slice(index + 1).filter(row => row.sessionId === sessionId).at(-1);
    if (successor) {
      const section = await tail.openReadingWindow(successor.id, visible, isCurrent).catch(error => {
        if (!isHistoryViewUnavailable(error)) throw error;
        return null;
      });
      if (!isCurrent()) return null;
      if (section) return { location: { sessionId, tail, section } };
    }
    const message = await tail.locate(clientId, rows[index].createdAt, isCurrent);
    return isCurrent() && message && visible(message) ? { location: null } : null;
  }
  const message = await makerChatStore.loadAroundMessageClientId(sessionId, clientId, { radius: 60 }, isCurrent);
  return isCurrent() && message && visible(message) ? { location: null } : null;
}

export async function locateSessionNavTarget(
  sessionId: string,
  clientId: string,
  fromMsInclusive: number | undefined,
  reading: SessionHistoryLocation | null,
  current: () => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  const tail = getRemoteHistoryView(sessionId);
  const isCurrent = () => current() && getRemoteHistoryView(sessionId) === tail;
  const visible = (row: ChatMessage) =>
    row.clientId === clientId &&
    (fromMsInclusive === undefined || Date.parse(row.createdAt ?? '') >= fromMsInclusive);

  if (
    tail &&
    reading?.tail === tail &&
    reading.sessionId === sessionId &&
    historyViewLeaves(reading.section.getSnapshot().items).some(
      (item) => item.type === 'messages' && item.messages.some(visible),
    )
  ) {
    return { location: reading };
  }

  const tailSnapshot = tail?.getSnapshot();
  if (tail && tailSnapshot?.ready) {
    if (
      historyViewLeaves(tailSnapshot.items).some(
        (item) => item.type === 'messages' && item.messages.some(visible),
      ) ||
      [...tailSnapshot.details.values()].some((detail) => detail.messages.some(visible))
    ) {
      return { location: null };
    }
    const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 8 });
    if (!isCurrent()) return null;
    const index = rows.findIndex((row) => row.sessionId === sessionId && row.clientId === clientId);
    if (index < 0 || !mapServerMessages([rows[index]]).some(visible)) return null;
    const successor = rows
      .slice(index + 1)
      .filter((row) => row.sessionId === sessionId)
      .at(-1);
    if (successor) {
      const section = await tail.openReadingWindow(successor.id, visible, isCurrent).catch((error) => {
        if (!isHistoryViewUnavailable(error)) throw error;
        return null;
      });
      if (!isCurrent()) return null;
      if (section) return { location: { sessionId, tail, section } };
    }
    const message = await tail.locate(clientId, rows[index].createdAt, isCurrent);
    return isCurrent() && message && visible(message) ? { location: null } : null;
  }

  if (makerChatStore.getSnapshot(sessionId).messages.some(visible)) {
    return { location: null };
  }
  const message = await makerChatStore.loadAroundMessageClientId(
    sessionId,
    clientId,
    { radius: 60, skipBackfill: true },
    isCurrent,
  );
  return isCurrent() && message && visible(message) ? { location: null } : null;
}
