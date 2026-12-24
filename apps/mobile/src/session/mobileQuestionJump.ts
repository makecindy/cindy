import { historyViewLeaves, type HistoryViewController } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '../device-link/mobileMakerTransport';
import type { RemoteMessage } from './types';

type HistoryView = HistoryViewController<RemoteMessage>;

const startsTurn = (row: RemoteMessage) => row.role === 'user';

function turnCursor(following: readonly RemoteMessage[]): RemoteMessage | undefined {
  const near = following.slice(0, 8);
  return near.findLast(startsTurn) ?? following.slice(8).find(startsTurn) ?? near.at(-1);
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
    && (historyViewLeaves(snapshot.items).some(item => item.type === 'messages' && item.messages.some(visible))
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
  const successor = turnCursor(sameSessionRows.slice(index + 1));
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
  const successor = turnCursor(following.slice(1)) ?? following[0];
  if (successor && await section.appendFollowingPage(successor.id, isCurrent)) return 'extended';
  return isCurrent() ? connect() : null;
}
