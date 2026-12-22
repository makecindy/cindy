import { historyViewErrorCode, historyViewLeaves, isHistoryViewUnavailable, type HistoryViewController, type HistoryViewItem } from '@cindy/maker-shared/message-window';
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
  } else if (section.getSnapshot().hasMoreNewer !== false) {
    const outcome = await section.loadNewer();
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
    if (located) return 'connected';
  }
  section.setReconnectPending();
  return 'reconnect-failed';
}

async function locateHistoryTarget(
  sessionId: string, clientId: string, visible: (row: ChatMessage) => boolean,
  reading: SessionHistoryLocation | null, current: () => boolean, skipBackfill: boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  const tail = getRemoteHistoryView(sessionId);
  const isCurrent = () => current() && getRemoteHistoryView(sessionId) === tail;
  const hasTarget = (view: View) => {
    const snapshot = view.getSnapshot();
    return historyViewLeaves(snapshot.items).some((item) => item.type === 'messages' && item.messages.some(visible))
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
      for (const successor of legacyPageCandidates(successors)) {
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
      const message = await tail.locate(clientId, rows[index].createdAt, isCurrent);
      return isCurrent() && message && visible(message) ? { location: null } : null;
    }
    const { section, reachedStoredEnd } = opened;
    if (!tail.getSnapshot().stale && !tail.isBridgingGap() && hasTarget(tail)) {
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
  return locateHistoryTarget(sessionId, clientId, (row) => row.clientId === clientId
    && (isSessionHistorySearchMessage(row, botConversation) || ['ask_user', 'system'].includes(row.role))
    && (fromMsInclusive === undefined || Date.parse(row.createdAt ?? '') >= fromMsInclusive), reading, current, false);
}

export function locateSessionNavTarget(
  sessionId: string, clientId: string, fromMsInclusive: number | undefined,
  reading: SessionHistoryLocation | null, current: () => boolean,
): Promise<{ location: SessionHistoryLocation | null } | null> {
  return locateHistoryTarget(sessionId, clientId, (row) => row.clientId === clientId
    && (fromMsInclusive === undefined || Date.parse(row.createdAt ?? '') >= fromMsInclusive), reading, current, true);
}
