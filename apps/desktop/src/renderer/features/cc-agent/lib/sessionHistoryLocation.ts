import { isSteerUserRow } from '@cindy/maker-shared/message-render';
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

type StoredRow = Awaited<ReturnType<typeof aroundMessagesByClientIdFor>>[number];

const FOLLOWING_STEP_ROWS = 8;
const LONG_TURN_SCAN_RADIUS = 200;
const LONG_TURN_SCAN_HOPS = 5;
const TAIL_JOIN_ATTEMPTS = 3;

function startsTurn(row: StoredRow): boolean {
  return row.role === 'user' && !isSteerUserRow(row)
    && !(row.agentMeta as { parentUuid?: unknown } | null)?.parentUuid;
}

async function nextTurnStart(
  sessionId: string, rows: StoredRow[], index: number, minimumGap: number, active: () => boolean,
): Promise<StoredRow | undefined> {
  let window = rows;
  let at = index;
  let radius = FOLLOWING_STEP_ROWS;
  let passed = 0;
  for (let hop = 0; active(); hop++) {
    const after = window.slice(at + 1).filter(row => row.sessionId === sessionId);
    const turns = after.filter((row, offset) => passed + offset >= minimumGap && startsTurn(row));
    const next = turns.find(row => passed + after.indexOf(row) >= FOLLOWING_STEP_ROWS - 1) ?? turns.at(-1);
    if (next) return next;
    const cursor = after.at(-1);
    if (!cursor || after.length < radius || hop >= LONG_TURN_SCAN_HOPS) return undefined;
    passed += after.length;
    radius = LONG_TURN_SCAN_RADIUS;
    window = await aroundMessagesByClientIdFor(sessionId, cursor.clientId, { radius }).catch(() => []);
    at = window.findIndex(row => row.id === cursor.id);
    if (at < 0) return undefined;
  }
  return undefined;
}

function tailIncludes(tail: View, message: ChatMessage): boolean {
  return historyViewLeaves(tail.getSnapshot().items).some(item => item.type === 'messages'
    && item.messages.some(row => row.clientId === message.clientId && row.id === message.id));
}

function oldestLoadedAt(tail: View): number {
  const item = tail.getSnapshot().items[0];
  if (!item) return Number.POSITIVE_INFINITY;
  return item.type === 'work' ? item.summary.startedAtMs : Date.parse(item.messages[0]?.createdAt ?? '');
}

export async function joinSessionHistoryTail(
  reading: SessionHistoryLocation, head: HistoryChatMessage, current: () => boolean,
): Promise<boolean> {
  const active = () => current() && getRemoteHistoryView(reading.sessionId) === reading.tail;
  const headAt = Date.parse(head.createdAt);
  let stalled = 0;
  while (active() && stalled < TAIL_JOIN_ATTEMPTS && !tailIncludes(reading.tail, head)) {
    const { hasMore, nextCursor } = reading.tail.getSnapshot();
    if (!hasMore || oldestLoadedAt(reading.tail) < headAt) break;
    if (await reading.tail.loadOlder()) return false;
    stalled = reading.tail.getSnapshot().nextCursor === nextCursor ? stalled + 1 : 0;
  }
  if (stalled >= TAIL_JOIN_ATTEMPTS && !tailIncludes(reading.tail, head)) return false;
  for (let attempt = 0; attempt < TAIL_JOIN_ATTEMPTS && active(); attempt++) {
    if (tailIncludes(reading.tail, head)) return true;
    const found = await reading.tail.locate(head.clientId, head.createdAt, active);
    if (found?.id === head.id) return active();
  }
  return false;
}

export async function extendSessionHistoryLocation(
  reading: SessionHistoryLocation, anchor: ChatMessage, current: () => boolean,
): Promise<'extended' | 'connected' | null> {
  const active = () => current() && getRemoteHistoryView(reading.sessionId) === reading.tail;
  if (!anchor.createdAt || !active()) return null;
  if (tailIncludes(reading.tail, anchor)) return 'connected';
  const rows = await aroundMessagesByClientIdFor(reading.sessionId, anchor.clientId, { radius: 8 });
  if (!active()) return null;
  const index = rows.findIndex(row => row.sessionId === reading.sessionId && row.id === anchor.id);
  if (index < 0) return null;
  const successor = await nextTurnStart(reading.sessionId, rows, index, 1, active)
    ?? rows.slice(index + 1).filter(row => row.sessionId === reading.sessionId).at(-1);
  if (successor && active()) {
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
    const successor = await nextTurnStart(sessionId, rows, index, 0, isCurrent)
      ?? rows.slice(index + 1).filter(row => row.sessionId === sessionId).at(-1);
    if (!isCurrent()) return null;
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
    const successor = await nextTurnStart(sessionId, rows, index, 0, isCurrent)
      ?? rows.slice(index + 1).filter((row) => row.sessionId === sessionId).at(-1);
    if (!isCurrent()) return null;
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
