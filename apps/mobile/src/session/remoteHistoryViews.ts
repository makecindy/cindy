import { HISTORY_VIEW_GAP_MAX_PAGES, HistoryViewController, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { RemoteMessage } from './types';
import { clearHistoryDisk, flushParkedHistoryDiskWrites, historyDiskAuthority, isHistorySnapshotWritten, parkHistoryDiskWrite, readHistoryDisk, writeHistoryDisk } from './remoteHistoryDiskCache';
import { getRecentTasks, recentTaskKey, subscribeRecentTasks } from './recentTasks';
import { clearMessageReadingPositions } from './messageReadingPosition';
import { captureSessionMessageCacheWriteAuthority, retireCoveredSessionMessages } from './mobileSessionMessageCache';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

const HISTORY_PERSIST_DEBOUNCE_MS = 1_200;
/** Upper bound before flushing a settled snapshot during continuous streaming refreshes. */
export const HISTORY_PERSIST_MAX_WAIT_MS = 15_000;

// Data and resident message lists share the same five-task retention policy.
type Reader = Pick<MobileMakerTransport, 'readHistoryView' | 'readWorkDetails' | 'setHistoryExpanded'>;
type Entry = { deviceId: string; sessionId: string; reader: Reader;
  view: HistoryViewController<RemoteMessage>; consumers: number };
const views = new Map<string, Entry>();
const keyFor = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);

function pruneDetachedViews() {
  const retained = new Set(getRecentTasks().map(task => recentTaskKey(task.params)));
  for (const [key, entry] of views) {
    // A live route still owns its controller. Release it when that route unmounts;
    // never create a second controller for an existing consumer.
    if (!entry.consumers && !retained.has(key)) {
      views.delete(key);
      // Disk is now its only copy. Write a parked snapshot after this navigation commits.
      setTimeout(() => { void flushParkedHistoryDiskWrites(entry.deviceId, entry.sessionId); }, 0);
    }
  }
}
subscribeRecentTasks(pruneDetachedViews);

export function findRemoteHistoryView(deviceId: string, sessionId: string) {
  return views.get(keyFor(deviceId, sessionId))?.view;
}

/** Read-ahead never races a mounted page: that page reads and persists its own view. */
export function isRemoteHistoryViewMounted(deviceId: string, sessionId: string): boolean {
  return (views.get(keyFor(deviceId, sessionId))?.consumers ?? 0) > 0;
}

/** A retained, unmounted view's snapshot; it is newer than disk until it is dropped. */
export function detachedRemoteHistorySnapshot(deviceId: string, sessionId: string) {
  const entry = views.get(keyFor(deviceId, sessionId));
  // While a two-phase gap bridge is still pending, disk holds the fuller prior multi-page cache.
  return entry && !entry.consumers && entry.view.getSnapshot().ready && !entry.view.isBridgingGap()
    ? entry.view.getSnapshot()
    : null;
}

/**
 * After a read ahead reaches disk, update the retained detached controller in place so
 * reopening stays synchronously ready instead of dropping back to an empty view and
 * flashing a truncated raw fallback while waiting for disk IO.
 */
export function updateDetachedRemoteHistoryView(
  deviceId: string,
  sessionId: string,
  snapshot: HistoryViewSnapshot<RemoteMessage>,
): void {
  const key = keyFor(deviceId, sessionId);
  const entry = views.get(key);
  if (!entry || entry.consumers) return;
  if (isHistoryViewUnavailable(entry.view.getSnapshot().error)) {
    views.delete(key);
    return;
  }
  entry.view.applyPrefetchedSnapshot(snapshot);
}

export function getRemoteHistoryView(deviceId: string, sessionId: string, reader: Reader): Entry {
  const key = keyFor(deviceId, sessionId);
  const existing = views.get(key);
  if (existing) return existing;
  const entry: Entry = { deviceId, sessionId, reader, consumers: 0,
    view: new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      // Show the fresh latest page immediately on gaps, then silently bridge up to
      // HISTORY_VIEW_GAP_MAX_PAGES older pages in the background so prior multi-page
      // cached history stitches back in without blocking display.
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: (before) => entry.reader.readHistoryView(sessionId, before),
      details: (ref, after) => entry.reader.readWorkDetails(sessionId, ref, after),
      expanded: (refs) => entry.reader.setHistoryExpanded(sessionId, refs),
      diagnostic: (event) => mobileDebugLog(
        event.gap?.capped || event.gap?.fallbackOnError ? 'info' : 'debug',
        'recovery',
        'history view changed',
        { hostRef: deviceId.slice(0, 8), sessionRef: sessionId.slice(0, 8), ...event },
      ),
      expansionLoop: (event) => mobileDebugLog('warn', 'recovery', 'history expansion loop stopped', {
        hostRef: deviceId.slice(0, 8), sessionRef: sessionId.slice(0, 8), ...event,
      }),
    }) };
  return entry;
}

export function mountRemoteHistoryView(
  entry: Entry,
  reader: Reader,
  active: boolean,
  onCacheSettled?: () => void,
) {
  // Register only after React commits. An abandoned render must not retain a
  // controller or replace the transport used by the currently visible page.
  views.set(keyFor(entry.deviceId, entry.sessionId), entry);
  entry.reader = reader;
  entry.consumers++;
  const authority = historyDiskAuthority(entry.deviceId, entry.sessionId);
  let writeAuthority = authority;
  let pendingSnapshot = entry.view.getSnapshot();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  let dirtySince: number | null = null;
  let retiredRaw = false;
  const clearTimers = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    maxWaitTimer = undefined;
    dirtySince = null;
  };
  const persist = () => {
    clearTimers();
    const snapshot = pendingSnapshot;
    const write = writeAuthority;
    const cacheAuthority = !retiredRaw && !snapshot.stale && snapshot.readReceipt && snapshot.items.length > 0
      ? captureSessionMessageCacheWriteAuthority(entry.deviceId, entry.sessionId) : null;
    void writeHistoryDisk(write, snapshot).then(saved => {
      if (!saved || !write.current() || !cacheAuthority || !snapshot.readReceipt || retiredRaw) return;
      retiredRaw = true;
      void retireCoveredSessionMessages(cacheAuthority, snapshot.readReceipt);
    });
  };
  // Leaving (blur or unmount) must not serialize on the navigation path; see parkHistoryDiskWrite.
  const park = () => {
    clearTimers();
    parkHistoryDiskWrite(writeAuthority, pendingSnapshot);
  };
  const onSnapshot = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const snapshot = entry.view.getSnapshot();
    if (!snapshot.ready) {
      clearTimers();
      pendingSnapshot = snapshot;
    }
    if (!authority.ownerCurrent()) {
      clearTimers();
      return;
    }
    if (isHistoryViewUnavailable(snapshot.error)) {
      clearTimers();
      void clearHistoryDisk(entry.deviceId, entry.sessionId);
      return;
    }
    // Keep maxWaitTimer armed across `loading: true` transitions so continuous streaming
    // refreshes cannot indefinitely starve disk persistence of the last settled snapshot.
    if (!snapshot.ready || snapshot.loading || snapshot.error) return;
    // While a two-phase latest-first refresh is still bridging a gap back to prior cached pages,
    // do not overwrite or park the Phase-1-only window over a fuller disk snapshot.
    if (entry.view.isBridgingGap()) {
      clearTimers();
      return;
    }
    pendingSnapshot = snapshot;
    // A new authoritative snapshot after rewind gets new write authority. Old timers/unmounts
    // keep their old authority and cannot repopulate a cleared snapshot.
    writeAuthority = historyDiskAuthority(entry.deviceId, entry.sessionId);
    // Avoid re-arming timers or parking when setActive(false) / no-op refreshes republish the
    // exact same persistable references that are already committed on disk.
    if (isHistorySnapshotWritten(writeAuthority, snapshot)) {
      clearTimers();
      return;
    }
    if (!entry.view.isActive()) { park(); return; }
    const now = Date.now();
    if (dirtySince === null) dirtySince = now;
    const elapsed = now - dirtySince;
    if (elapsed >= HISTORY_PERSIST_MAX_WAIT_MS) {
      persist();
      return;
    }
    timer = setTimeout(persist, HISTORY_PERSIST_DEBOUNCE_MS);
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(persist, HISTORY_PERSIST_MAX_WAIT_MS - elapsed);
    }
  };
  const unsubscribe = entry.view.subscribe(onSnapshot);
  // Retire an existing downgrade (clearing its disk projection), then retry the
  // projection once per entry: a refresh never leaves raw fallback on its own,
  // and the Host may since have become able to serve this history.
  onSnapshot();
  if (isHistoryViewUnavailable(entry.view.getSnapshot().error)) entry.view.reset();
  entry.view.setActive(active);
  void entry.view.restoreCachedView(() => readHistoryDisk(authority)).finally(() => onCacheSettled?.());
  return () => {
    unsubscribe();
    // Only a snapshot still waiting for its debounce/max-wait needs parking; written ones are skipped.
    if (timer || maxWaitTimer) park();
    else clearTimers();
    if (--entry.consumers > 0) return;
    entry.view.setActive(false);
    const key = keyFor(entry.deviceId, entry.sessionId);
    if (views.get(key) !== entry) return;
    pruneDetachedViews();
  };
}

/** Hard boundaries also invalidate reads already held by mounted consumers. */
export function resetRemoteHistoryViews(deviceId: string | undefined, sessionId: string): void {
  clearMessageReadingPositions(deviceId, sessionId);
  for (const entry of views.values()) {
    if (entry.sessionId === sessionId && (deviceId === undefined || entry.deviceId === deviceId)) entry.view.reset();
  }
}

export function clearRemoteHistoryViews(deviceId?: string, sessionId?: string): void {
  clearMessageReadingPositions(deviceId, sessionId);
  for (const [key, entry] of views) {
    if (deviceId !== undefined && entry.deviceId !== deviceId) continue;
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    // A blurred screen may remain mounted. Keep its registration so later focus
    // and ingress address the same (now empty) controller.
    if (!entry.consumers) views.delete(key);
    entry.view.setActive(false);
    entry.view.reset();
  }
}
