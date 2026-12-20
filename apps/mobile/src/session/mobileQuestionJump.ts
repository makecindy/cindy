import { historyViewLeaves, type HistoryViewController } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '../device-link/mobileMakerTransport';
import type { RemoteMessage } from './types';

type HistoryView = HistoryViewController<RemoteMessage>;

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
  const snapshot = tail.getSnapshot();
  if (detachedReading && snapshot.ready
    && (historyViewLeaves(snapshot.items).some(item => item.type === 'messages' && item.messages.some(visible))
      || [...snapshot.details.values()].some(detail => detail.messages.some(visible)))) {
    return { kind: 'tail' };
  }
  const rows = await around(sessionId, clientId, { radius: snapshot.ready ? 8 : 60 });
  if (!isCurrent() || !Array.isArray(rows)) return null;
  const sameSessionRows = rows.filter(row => row.sessionId === sessionId);
  const index = sameSessionRows.findIndex(visible);
  if (index < 0) return null;
  if (!snapshot.ready) {
    mergeRaw(sameSessionRows);
    return { kind: 'tail' };
  }
  const successor = index + 1 < sameSessionRows.length ? sameSessionRows.at(-1) : undefined;
  if (successor) {
    const section = await tail.openReadingWindow(successor.id, visible, isCurrent);
    if (section && !isCurrent()) section.setActive(false);
    if (!isCurrent()) return null;
    if (section) return { kind: 'section', location: { deviceId, sessionId, tail, section } };
  }
  const target = await tail.locate(clientId, sameSessionRows[index].createdAt, isCurrent);
  return isCurrent() && target && visible(target) ? { kind: 'tail' } : null;
}
