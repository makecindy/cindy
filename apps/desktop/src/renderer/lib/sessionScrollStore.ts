import { bookmarkHistoryReadingTail, historyReadingTailChanged, type HistoryReadingTail } from '@cindy/maker-shared/message-window';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export const MAX_SESSION_SCROLL_ENTRIES = 128;

export interface SessionScrollSnapshot {
  windowAnchorKey: string | null;
  viewportTopKey: string;
  offset: number;
  messageClientId?: string;
  restoreClientId?: string;
  messageOffset?: number;
  itemHeights?: { width: number; byKey: Record<string, number> };
  isNearBottom: boolean;
  bottomReplyKey?: string;
  readingTail?: HistoryReadingTail;
  windowFloorClientId?: string;
  renderFloorsByView?: Record<string, string>;
  anchoredForwardCount?: number;
}

interface SessionViewMemory {
  scroll?: SessionScrollSnapshot;
  automaticHistoryLoadCompleted?: true;
}

const store = new Map<string, SessionViewMemory>();
const bookmarkWriters = new Map<string, Set<() => void>>();

let observedOwner = getDataOwnerGeneration();
subscribeDataOwnerGeneration(() => {
  const next = getDataOwnerGeneration();
  const previous = observedOwner;
  observedOwner = next;
  if (
    previous.dataOwnerId !== null &&
    (next.dataOwnerId !== previous.dataOwnerId || next.generation !== previous.generation)
  ) {
    store.clear();
  }
});

function hasActiveView(sessionId: string, entry: SessionViewMemory): boolean {
  if (bookmarkWriters.has(sessionId)) return true;
  const floors = entry.scroll?.renderFloorsByView;
  return Boolean(floors && Object.keys(floors).length > 0);
}

function evictOverflow(protectedKey?: string): void {
  if (store.size <= MAX_SESSION_SCROLL_ENTRIES) return;
  for (const [key, entry] of store) {
    if (store.size <= MAX_SESSION_SCROLL_ENTRIES) break;
    if (key === protectedKey || hasActiveView(key, entry)) continue;
    store.delete(key);
  }
}

function touchEntry(sessionId: string, entry: SessionViewMemory): void {
  store.delete(sessionId);
  store.set(sessionId, entry);
  evictOverflow(sessionId);
}

export function sessionScrollKey(sessionId: string, deviceId?: string | null): string {
  return deviceId ? JSON.stringify([deviceId, sessionId]) : sessionId;
}

export function subscribeSessionScrollInvalidation(key: string, invalidate: () => void): () => void {
  const writers = bookmarkWriters.get(key) ?? new Set<() => void>();
  writers.add(invalidate);
  bookmarkWriters.set(key, writers);
  return () => {
    writers.delete(invalidate);
    if (writers.size === 0) {
      bookmarkWriters.delete(key);
      evictOverflow();
    }
  };
}

export function invalidateSessionScrollBookmark(sessionId: string, deviceId?: string | null): void {
  const key = sessionScrollKey(sessionId, deviceId);
  resetSessionScrollToLatest(key);
  bookmarkWriters.get(key)?.forEach((invalidate) => invalidate());
}

export function saveSessionScroll(sessionId: string, snapshot: SessionScrollSnapshot): void {
  const previous = store.get(sessionId);
  const retainedFloors = snapshot.renderFloorsByView ?? previous?.scroll?.renderFloorsByView;
  const readingTail = snapshot.readingTail;
  const bookmark = readingTail?.hasEarlier
    ? { ...snapshot, readingTail: bookmarkHistoryReadingTail(readingTail) } : snapshot;
  const scroll = retainedFloors ? { ...bookmark, renderFloorsByView: retainedFloors } : bookmark;
  touchEntry(sessionId, { ...previous, scroll });
}

export function updateRenderWindowFloor(
  sessionId: string,
  windowFloorClientId: string,
  viewId?: string,
): void {
  const previous = store.get(sessionId);
  const scroll: SessionScrollSnapshot = previous?.scroll ?? {
    windowAnchorKey: null,
    viewportTopKey: '',
    offset: 0,
    isNearBottom: true,
  };
  const renderFloorsByView = viewId
    ? { ...scroll.renderFloorsByView, [viewId]: windowFloorClientId }
    : scroll.renderFloorsByView;
  touchEntry(sessionId, { ...previous, scroll: { ...scroll, windowFloorClientId, renderFloorsByView } });
}

export function clearRenderWindowFloor(sessionId: string, viewId: string): void {
  const previous = store.get(sessionId);
  const scroll = previous?.scroll;
  if (!scroll?.renderFloorsByView || !(viewId in scroll.renderFloorsByView)) return;
  const next = { ...scroll };
  const { [viewId]: _removed, ...rest } = scroll.renderFloorsByView;
  if (Object.keys(rest).length > 0) next.renderFloorsByView = rest;
  else delete next.renderFloorsByView;
  store.set(sessionId, { ...previous, scroll: next });
  if (Object.keys(rest).length === 0) evictOverflow();
}

export function readSessionScroll(sessionId: string): SessionScrollSnapshot | undefined {
  const entry = store.get(sessionId);
  if (!entry) return undefined;
  store.delete(sessionId);
  store.set(sessionId, entry);
  return entry.scroll;
}

export function shouldRestoreSessionScrollSnapshot(
  snapshot: SessionScrollSnapshot | undefined,
  currentTail: HistoryReadingTail | undefined,
): boolean {
  if (!snapshot || snapshot.isNearBottom !== false) return false;
  return !historyReadingTailChanged(snapshot.readingTail, currentTail);
}

export function markSessionAutomaticHistoryLoadCompleted(sessionId: string): void {
  const previous = store.get(sessionId);
  touchEntry(sessionId, { ...previous, automaticHistoryLoadCompleted: true });
}

export function resetSessionAutomaticHistoryLoadCompletion(sessionId: string): void {
  const previous = store.get(sessionId);
  if (!previous?.automaticHistoryLoadCompleted) return;
  const next = { ...previous };
  delete next.automaticHistoryLoadCompleted;
  if (next.scroll) store.set(sessionId, next);
  else store.delete(sessionId);
}

export function restoreSessionAutomaticHistoryLoadAttempts(
  sessionId: string | null | undefined,
  maxAttempts: number,
): number {
  if (!sessionId) return 0;
  return store.get(sessionId)?.automaticHistoryLoadCompleted ? maxAttempts : 0;
}

export function clearSessionScroll(sessionId: string): void {
  store.delete(sessionId);
  bookmarkWriters.get(sessionId)?.forEach((invalidate) => invalidate());
}

export function resetSessionScrollToLatest(sessionId: string): void {
  const previous = store.get(sessionId);
  if (!previous?.scroll) return;
  const { windowFloorClientId, renderFloorsByView } = previous.scroll;
  if (windowFloorClientId || renderFloorsByView) {
    store.set(sessionId, {
      ...previous,
      scroll: {
        windowAnchorKey: null,
        viewportTopKey: '',
        offset: 0,
        isNearBottom: true,
        ...(windowFloorClientId ? { windowFloorClientId } : {}),
        ...(renderFloorsByView ? { renderFloorsByView } : {}),
      },
    });
    return;
  }
  if (previous.automaticHistoryLoadCompleted) {
    const next = { ...previous };
    delete next.scroll;
    store.set(sessionId, next);
    return;
  }
  store.delete(sessionId);
}
