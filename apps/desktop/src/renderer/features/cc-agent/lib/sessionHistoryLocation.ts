import { isSteerUserRow } from '@cindy/maker-shared/message-render';
import { historyViewErrorCode, historyLoadedItems, historyViewLeaves, isHistoryViewUnavailable, type HistoryViewController, type HistoryViewItem } from '@cindy/maker-shared/message-window';
import { isSessionHistorySearchMessage } from './sessionHistorySearch';
import {
  getRemoteHistoryView, isRemoteHistoryViewAfterUnsupported, makerChatStore,
  mapServerMessages, type ChatMessage, type HistoryChatMessage,
} from '@/lib/makerChatStore';
import { aroundMessagesByClientIdFor, aroundMessagesFor } from '@/lib/makerTransport';
import type { Message } from '@/lib/ccAgent.types';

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

export type SectionAnchor = { id: string; clientId: string; createdAt: string } | { id: string; endedAtMs: number };

export function lastSectionAnchor(items: readonly HistoryViewItem<HistoryChatMessage>[]): SectionAnchor | undefined {
  const leaf = historyViewLeaves(items).at(-1);
  if (leaf?.type === 'work') return { id: leaf.summary.lastStoredMessageId ?? leaf.summary.lastMessageId, endedAtMs: leaf.summary.endedAtMs };
  const message = leaf?.messages.at(-1);
  return message && { id: message.id, clientId: message.clientId, createdAt: message.createdAt };
}

function legacyPageCandidates(successors: Message[]) {
  return new Set([successors.at(-1), successors[Math.min(7, successors.length - 1)]]);
}

export async function loadNewerSessionHistoryLocation(
  reading: SessionHistoryLocation, current: () => boolean, legacyAnchor?: SectionAnchor,
): Promise<'extended' | 'connected' | 'reconnect-failed' | 'noop'> {
  const { tail, section, sessionId } = reading;
  const active = () => current() && section.isActive() && getRemoteHistoryView(sessionId) === tail;
  if (!active()) return 'noop';
  if (tail.absorbSection(section)) return 'connected';
  let legacyAnchorRow: Message | undefined;
  if (section.getSnapshot().legacyForwardOnly) {
    const anchor = legacyAnchor ?? lastSectionAnchor(section.getSnapshot().items);
    if (!anchor) return 'noop';
    const rows = (await aroundMessagesFor(sessionId, anchor.id, { radius: 60 })).filter((row) => row.sessionId === sessionId);
    if (!active()) return 'noop';
    const index = rows.findIndex((row) => row.id === anchor.id);
    legacyAnchorRow = rows[index];
    const successors = index < 0 ? [] : rows.slice(index + 1);
    for (const successor of legacyPageCandidates(successors)) {
      if (!active()) return 'noop';
      if (!successor) continue;
      const appended = await section.appendFollowingPage(successor.id, active, { anchorId: anchor.id, rows }).catch((error) => {
        if (historyViewErrorCode(error) !== 'UNSUPPORTED_CAPABILITY') throw error;
        return false;
      });
      if (!active()) return 'noop';
      if (appended) return tail.absorbSection(section) ? 'connected' : 'extended';
    }
    if (!active()) return 'noop';
    const legacyAnchorMessage = legacyAnchorRow && mapServerMessages([legacyAnchorRow])[0];
    if (legacyAnchorMessage && successors.length >= FOLLOWING_STEP_ROWS && !successors.slice(0, FOLLOWING_STEP_ROWS).some(startsTurn)) {
      const legacyOutcome = await extendSessionHistoryLocation(reading, legacyAnchorMessage, active);
      if (!active()) return 'noop';
      if (legacyOutcome === 'extended') return 'extended';
    }
  } else if (section.getSnapshot().hasMoreNewer !== false) {
    const outcome = await section.loadNewer(active);
    if (!active()) return 'noop';
    if (tail.absorbSection(section)) return 'connected';
    if (outcome !== 'history-end') return outcome;
  }
  await tail.refresh();
  if (!active()) return 'noop';
  if (tail.absorbSection(section)) return 'connected';
  if (legacyAnchorRow && !tail.getSnapshot().stale && lastSectionAnchor(section.getSnapshot().items)?.id === legacyAnchorRow.id) {
    const { clientId, createdAt } = legacyAnchorRow;
    const located = await tail.locate(clientId, createdAt, active).catch((error) => {
      if (!isHistoryViewUnavailable(error)) throw error;
      return null;
    });
    if (!active()) return 'noop';
    if (located) {
      const head = historyViewLeaves(section.getSnapshot().items).find((item) => item.type === 'messages');
      const first = head?.type === 'messages' ? head.messages[0] : undefined;
      if (!first || await joinSessionHistoryTail(reading, first, active)) return active() ? 'connected' : 'noop';
    }
  }
  section.setReconnectPending();
  return 'reconnect-failed';
}

async function locateHistoryTarget(
  sessionId: string, clientId: string, fromMsInclusive: number | undefined,
  reading: SessionHistoryLocation | null, current: () => boolean, skipBackfill: boolean,
  filter?: (row: ChatMessage) => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  const visible = (row: ChatMessage) => row.clientId === clientId
    && (fromMsInclusive === undefined || Date.parse(row.createdAt ?? '') >= fromMsInclusive)
    && (!filter || filter(row));
  const tail = getRemoteHistoryView(sessionId);
  const isCurrent = () => current() && getRemoteHistoryView(sessionId) === tail;
  const hasTarget = (view: View) => {
    const snapshot = view.getSnapshot();
    return historyViewLeaves(historyLoadedItems(snapshot)).some((item) => item.type === 'messages' && item.messages.some(visible))
      || [...snapshot.details.values()].some((detail) => detail.messages.some(visible));
  };
  if (tail && reading?.tail === tail && reading.sessionId === sessionId && hasTarget(reading.section)) {
    return { location: reading };
  }
  if (tail?.getSnapshot().ready) {
    if (hasTarget(tail)) return { location: null };
    if (clientId.startsWith('cloud-history:')) return null;
    let opened: Awaited<ReturnType<View['openReadingWindowFrom']>>;
    try {
      opened = await tail.openReadingWindowFrom(
        { anchorId: clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true }, visible, isCurrent,
        async () => {
          const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 1 });
          const anchor = rows.find((row) => row.sessionId === sessionId && row.clientId === clientId);
          return anchor ? Date.parse(anchor.createdAt) : undefined;
        },
      );
      if (!isCurrent()) {
        opened?.section.setActive(false);
        return null;
      }
      if (!opened) return null;
    } catch (error) {
      if (!isCurrent()) return null;
      if (!isRemoteHistoryViewAfterUnsupported(sessionId, error)) throw error;
      const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 60 });
      if (!isCurrent()) return null;
      const index = rows.findIndex((row) => row.sessionId === sessionId && row.clientId === clientId);
      if (index < 0 || !mapServerMessages([rows[index]]).some(visible)) return null;
      const successors = rows.slice(index + 1).filter((row) => row.sessionId === sessionId);
      const candidates = [...legacyPageCandidates(successors)];
      for (const successor of candidates) {
        if (!successor) continue;
        const section = await tail.openReadingWindow(successor.id, visible, isCurrent, true).catch((error) => {
          if (historyViewErrorCode(error) !== 'UNSUPPORTED_CAPABILITY') throw error;
          return null;
        });
        if (!isCurrent()) {
          section?.setActive(false);
          return null;
        }
        if (section) return { location: { sessionId, tail, section } };
      }
      if (!isCurrent()) return null;
      const turn = await nextTurnStart(sessionId, rows, index, 0, isCurrent);
      if (!isCurrent()) return null;
      if (turn && !candidates.some((candidate) => candidate?.id === turn.id)) {
        const section = await tail.openReadingWindow(turn.id, visible, isCurrent, true).catch((error) => {
          if (historyViewErrorCode(error) !== 'UNSUPPORTED_CAPABILITY') throw error;
          return null;
        });
        if (section && isCurrent()) return { location: { sessionId, tail, section } };
        section?.setActive(false);
      }
      if (!isCurrent()) return null;
      const message = await tail.locate(clientId, rows[index].createdAt, isCurrent);
      return isCurrent() && message && visible(message) ? { location: null } : null;
    }
    const { section, reachedStoredEnd } = opened;
    if (!tail.getSnapshot().stale && !tail.getSnapshot().earlier && hasTarget(tail)) {
      section.setActive(false);
      return { location: null };
    }
    if (!tail.absorbSection(section, visible)) {
      if (!reachedStoredEnd) return { location: { sessionId, tail, section } };
      await tail.refresh();
      if (!isCurrent()) {
        section.setActive(false);
        return null;
      }
      if (!tail.absorbSection(section, visible)) {
        section.setReconnectPending();
        return { location: { sessionId, tail, section } };
      }
    }
    section.setActive(false);
    return { location: null };
  }
  if (makerChatStore.getSnapshot(sessionId).messages.some(visible)) return { location: null };
  const message = await makerChatStore.loadAroundMessageClientId(
    sessionId, clientId, { radius: 60, ...(skipBackfill ? { skipBackfill } : {}) }, isCurrent,
  );
  return isCurrent() && message && visible(message) ? { location: null } : null;
}

export function locateSessionHistoryHit(
  sessionId: string, clientId: string, fromMsInclusive: number | undefined, botConversation: boolean,
  reading: SessionHistoryLocation | null, current: () => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  return locateHistoryTarget(sessionId, clientId, fromMsInclusive, reading, current, false,
    row => isSessionHistorySearchMessage(row, botConversation) || ['ask_user', 'plan_review', 'system'].includes(row.role));
}

export function locateSessionSearchJump(
  sessionId: string, clientId: string, fromMsInclusive: number | undefined,
  reading: SessionHistoryLocation | null, current: () => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  return locateHistoryTarget(sessionId, clientId, fromMsInclusive, reading, current, false);
}

export function locateSessionNavTarget(
  sessionId: string, clientId: string, fromMsInclusive: number | undefined,
  reading: SessionHistoryLocation | null, current: () => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  return locateHistoryTarget(sessionId, clientId, fromMsInclusive, reading, current, true);
}
