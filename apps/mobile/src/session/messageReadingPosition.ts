import { bookmarkHistoryReadingTail, historyReadingTailChanged, type HistoryReadingTail } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { MobileHistoryAnchor } from './messageHistoryAnchor';

export type MessageReadingPosition = {
  anchor: MobileHistoryAnchor | null;
  atEnd: boolean;
  /** Source endpoint when the viewport was saved, independent of loaded details. */
  readingTail?: HistoryReadingTail;
};

export function shouldRestoreMobileReadingPosition(
  saved: MessageReadingPosition | undefined,
  currentTail: HistoryReadingTail | undefined,
): boolean {
  if (!saved || saved.atEnd || !saved.anchor) return false;
  return !historyReadingTailChanged(saved.readingTail, currentTail);
}
let owner = getMobileAuthOwner();
const positions = new Map<string, { device: string; session: string; value?: MessageReadingPosition }>();

/** Small, account-scoped bookmarks only; message content stays in the existing history cache. */
export function messageReadingPosition(device: string, session: string) {
  const capturedOwner = getMobileAuthOwner();
  if (owner !== capturedOwner) { positions.clear(); owner = capturedOwner; }
  const key = JSON.stringify([device, session]);
  const entry = positions.get(key) ?? { device, session };
  positions.delete(key);
  positions.set(key, entry);
  while (positions.size > 8) positions.delete(positions.keys().next().value!);
  const current = () => capturedOwner === getMobileAuthOwner() && positions.get(key) === entry;
  return {
    read: () => current() ? entry.value : undefined,
    write: (value: MessageReadingPosition) => {
      if (!current()) return;
      const tail = value.readingTail;
      entry.value = tail?.hasEarlier ? { ...value, readingTail: bookmarkHistoryReadingTail(tail) } : value;
    },
  };
}

export function clearMessageReadingPositions(device?: string, session?: string) {
  for (const [key, entry] of positions) {
    if ((device === undefined || device === entry.device) && (session === undefined || session === entry.session)) {
      positions.delete(key);
    }
  }
}
