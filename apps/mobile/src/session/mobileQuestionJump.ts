import { findAskQuestionContextTarget, type AskQuestion } from '@cindy/maker-shared/interaction';
import { isSteerUserRow } from '@cindy/maker-shared/message-render';
import { historyLoadedItems, historyViewLeaves, type HistoryViewController } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '../device-link/mobileMakerTransport';
import {
  hasMobileAskQuestionAnchor,
  toMobileAskQuestionContextMessages,
} from './askUserContextMessages';
import type { RemoteMessage } from './types';

type HistoryView = HistoryViewController<RemoteMessage>;

const NEAR_ROWS = 8;
const LONG_TURN_SCAN_RADIUS = 200;
const LONG_TURN_SCAN_HOPS = 5;

const startsTurn = (row: RemoteMessage) => row.role === 'user' && !isSteerUserRow(row)
  && !(row.agentMeta as { parentUuid?: unknown } | null)?.parentUuid;

async function nextTurnStart(
  sessionId: string,
  following: readonly RemoteMessage[],
  around: MobileMakerTransport['aroundMessagesByClientId'],
  isCurrent: () => boolean,
): Promise<RemoteMessage | undefined> {
  let found = following.slice(0, NEAR_ROWS).findLast(startsTurn) ?? following.slice(NEAR_ROWS).find(startsTurn);
  let cursor = following.at(-1);
  for (let hop = 0; !found && cursor && hop < LONG_TURN_SCAN_HOPS && isCurrent(); hop += 1) {
    const rows = await around(sessionId, cursor.clientId, { radius: LONG_TURN_SCAN_RADIUS }).catch(() => []);
    if (!Array.isArray(rows)) return undefined;
    const sameSessionRows = rows.filter(row => row.sessionId === sessionId);
    const index = sameSessionRows.findIndex(row => row.clientId === cursor?.clientId);
    const after = index < 0 ? [] : sameSessionRows.slice(index + 1);
    found = after.find(startsTurn);
    cursor = after.at(-1);
  }
  return found;
}

export interface MobileQuestionReadingLocation {
  deviceId: string;
  sessionId: string;
  tail: HistoryView;
  section: HistoryView;
}

type JumpResult =
  | { kind: 'current' }
  | { kind: 'tail' }
  | { kind: 'section'; location: MobileQuestionReadingLocation };

export async function locateMobileQuestion({
  clientId, deviceId, sessionId, inCurrentTimeline, detachedReading, tail,
  sideChatBoundary, clearedAtMs, around, mergeRaw, isCurrent,
}: {
  clientId: string;
  deviceId: string;
  sessionId: string;
  inCurrentTimeline: boolean;
  detachedReading: boolean;
  tail: HistoryView;
  sideChatBoundary?: number;
  clearedAtMs: number | null;
  around: MobileMakerTransport['aroundMessagesByClientId'];
  mergeRaw: (rows: RemoteMessage[]) => void;
  isCurrent: () => boolean;
}): Promise<JumpResult | null> {
  if (!isCurrent()) return null;
  if (inCurrentTimeline) return { kind: 'current' };
  const visible = (row: RemoteMessage) => {
    if (row.clientId !== clientId || row.sessionId !== sessionId) return false;
    const ms = Date.parse(row.createdAt);
    return (sideChatBoundary === undefined || ms >= sideChatBoundary)
      && (clearedAtMs === null || ms > clearedAtMs);
  };
  const inTailSnapshot = (snapshot: ReturnType<HistoryView['getSnapshot']>) => snapshot.ready
    && (historyViewLeaves(historyLoadedItems(snapshot)).some(item => item.type === 'messages' && item.messages.some(visible))
      || [...snapshot.details.entries()].some(([key, detail]) => snapshot.expanded.has(key) && detail.messages.some(visible)));
  const initialSnapshot = tail.getSnapshot();
  if (detachedReading && inTailSnapshot(initialSnapshot)) {
    return { kind: 'tail' };
  }
  const rows = await around(sessionId, clientId, { radius: initialSnapshot.ready ? 20 : 60 });
  if (!isCurrent() || !Array.isArray(rows)) return null;
  const sameSessionRows = rows.filter(row => row.sessionId === sessionId);
  const index = sameSessionRows.findIndex(visible);
  if (index < 0) return null;
  const latestSnapshot = tail.getSnapshot();
  if (!latestSnapshot.ready) {
    mergeRaw(sameSessionRows);
    return { kind: 'tail' };
  }
  if (inTailSnapshot(latestSnapshot)) {
    return { kind: 'tail' };
  }
  const successor = await nextTurnStart(sessionId, sameSessionRows.slice(index + 1), around, isCurrent);
  if (!isCurrent()) return null;
  if (successor) {
    const section = await tail.openReadingWindow(successor.id, visible, isCurrent);
    if (section && !isCurrent()) section.setActive(false);
    if (!isCurrent()) return null;
    if (section) return { kind: 'section', location: { deviceId, sessionId, tail, section } };
  }
  const target = await tail.locate(clientId, sameSessionRows[index].createdAt, isCurrent);
  return isCurrent() && target && visible(target) ? { kind: 'tail' } : null;
}

export const MOBILE_QUESTION_NEWER_AUTO_LIMIT = 5;
const CONNECT_PAGE_LIMIT = 20;

function leafMessages(view: HistoryView): RemoteMessage[] {
  return historyViewLeaves(view.getSnapshot().items).flatMap(item => item.type === 'messages' ? item.messages : []);
}

export async function extendMobileQuestionLocation({
  location, around, isCurrent,
}: {
  location: MobileQuestionReadingLocation;
  around: MobileMakerTransport['aroundMessagesByClientId'];
  isCurrent: () => boolean;
}): Promise<'extended' | 'connected' | null> {
  const { sessionId, tail, section } = location;
  const rows = leafMessages(section);
  const last = rows.at(-1);
  if (!last || !tail.getSnapshot().ready || !isCurrent()) return null;
  const inTail = (row: RemoteMessage) => leafMessages(tail).some(item => item.clientId === row.clientId);
  const connect = async () => {
    for (let pages = 0; !inTail(rows[0]); pages += 1) {
      const { hasMore, nextCursor } = tail.getSnapshot();
      if (!hasMore || pages >= CONNECT_PAGE_LIMIT) return null;
      await tail.loadOlder();
      if (!isCurrent() || tail.getSnapshot().nextCursor === nextCursor) return null;
    }
    return 'connected' as const;
  };
  if (inTail(last)) return connect();
  const nearby = await around(sessionId, last.clientId, { radius: 20 });
  if (!isCurrent() || !Array.isArray(nearby)) return null;
  const sameSessionRows = nearby.filter(row => row.sessionId === sessionId);
  const index = sameSessionRows.findIndex(row => row.clientId === last.clientId);
  if (index < 0) return null;
  const following = sameSessionRows.slice(index + 1);
  const successor = await nextTurnStart(sessionId, following.slice(1), around, isCurrent) ?? following[0];
  if (!isCurrent()) return null;
  if (successor && await section.appendFollowingPage(successor.id, isCurrent)) return 'extended';
  return isCurrent() ? connect() : null;
}

export async function resolveMobileAskQuestionSourceTarget({
  anchorClientId,
  requestId,
  questions,
  sessionId,
  sideChatBoundary,
  clearedAtMs,
  around,
  isCurrent,
}: {
  anchorClientId: string;
  requestId?: string;
  questions?: readonly AskQuestion[];
  sessionId: string;
  sideChatBoundary?: number;
  clearedAtMs: number | null;
  around: MobileMakerTransport['aroundMessagesByClientId'];
  isCurrent: () => boolean;
}): Promise<string | null> {
  if (!isCurrent()) return null;
  const rows = await around(sessionId, anchorClientId, { radius: 20 });
  if (!isCurrent() || !Array.isArray(rows)) return null;
  const visibleRows = rows.filter((row) => {
    if (row.sessionId !== sessionId) return false;
    const ms = Date.parse(row.createdAt);
    return (sideChatBoundary === undefined || Number.isNaN(ms) || ms >= sideChatBoundary)
      && (clearedAtMs === null || Number.isNaN(ms) || ms > clearedAtMs);
  });
  const contextMessages = toMobileAskQuestionContextMessages(visibleRows);
  if (!hasMobileAskQuestionAnchor(contextMessages, { persistId: anchorClientId, requestId })) {
    return null;
  }
  const resolved = findAskQuestionContextTarget(contextMessages, {
    persistId: anchorClientId,
    requestId,
    questions,
    isPending: true,
    assumeNewerMessages: true,
    allowPendingAnchorTarget: false,
  });
  if (!resolved || resolved.resolveAroundAnchor) return null;
  return resolved.clientId;
}
