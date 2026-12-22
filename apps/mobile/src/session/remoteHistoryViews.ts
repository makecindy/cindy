import { HISTORY_VIEW_GAP_MAX_PAGES, HistoryViewController, isHistoryViewUnavailable, type HistoryViewItem, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { RemoteMessage } from './types';
import { clearHistoryDisk, flushParkedHistoryDiskWrites, historyDiskAuthority, isHistorySnapshotWritten, parkHistoryDiskWrite, readHistoryViewCache, writeHistoryDisk } from './remoteHistoryDiskCache';
import { estimateHistoryHeapBytes } from './historyDiskStore';
import { getRecentTasks, recentTaskKey, subscribeRecentTasks } from './recentTasks';
import { clearMessageReadingPositions } from './messageReadingPosition';
import { sessionOpenFor } from '@/debug/sessionOpen';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { setHistoryViewDiagnosticsSource, type MobileHistoryViewDiagnostics } from '@/debug/runtimeHealth';

const HISTORY_PERSIST_DEBOUNCE_MS = 1_200;
export const HISTORY_PERSIST_MAX_WAIT_MS = 15_000;
const HISTORY_PERSIST_STREAMING_MAX_WAIT_MS = 60_000;
const MOBILE_MAX_COLLAPSED_DETAIL_CHARS = 512 * 1024;

function snapshotHasStreamingWork(snapshot: HistoryViewSnapshot<RemoteMessage>): boolean {
  for (const item of snapshot.items) {
    if (item.type === 'messages') {
      if (item.deferred?.isStreaming) return true;
      for (const message of item.messages) {
        if (message.agentMeta?.isStreaming === true || message.agentMeta?.streaming === true) return true;
      }
    } else if (item.summary.isStreaming || item.summary.hasRunningTools) {
      return true;
    }
  }
  return false;
}

type Reader = Pick<MobileMakerTransport, 'readHistoryView' | 'readWorkDetails' | 'setHistoryExpanded'>;
type Entry = { deviceId: string; sessionId: string; reader: Reader;
  view: HistoryViewController<RemoteMessage>; consumers: number };
const views = new Map<string, Entry>();
const keyFor = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);

const DETACHED_HISTORY_BUDGET_BYTES = 32 * 1024 * 1024;
const DIAGNOSTIC_HISTORY_ENTRY_BUDGET = 40_000;
const snapshotSizes = new WeakMap<HistoryViewSnapshot<RemoteMessage>, number>();

function countDiagnosticHistoryMessages(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  budget: { entries: number },
): { count: number; complete: boolean } {
  if (budget.entries <= 0) return { count: 0, complete: false };
  budget.entries -= 1;
  let count = 0;
  const itemFrames: Array<{ items: readonly HistoryViewItem<RemoteMessage>[]; index: number }> = [
    { items: snapshot.items, index: 0 },
  ];
  const seenItems = new Set<object>();
  while (itemFrames.length > 0) {
    const frame = itemFrames[itemFrames.length - 1]!;
    if (frame.index >= frame.items.length) {
      itemFrames.pop();
      continue;
    }
    if (budget.entries <= 0) return { count, complete: false };
    budget.entries -= 1;
    const item = frame.items[frame.index++]!;
    if (seenItems.has(item)) continue;
    seenItems.add(item);
    if (item.type === 'messages') {
      count += item.messages.length;
    } else if (item.children && item.children.length > 0) {
      itemFrames.push({ items: item.children, index: 0 });
    }
  }
  for (const detail of snapshot.details.values()) {
    if (budget.entries <= 0) return { count, complete: false };
    budget.entries -= 1;
    count += detail.messages.length;
  }
  return { count, complete: true };
}

export function readRemoteHistoryViewDiagnostics(
  includeMessageCount = false,
  options?: { entryBudget?: number },
): MobileHistoryViewDiagnostics {
  let historyConsumerCount = 0;
  let historyMessageCount = 0;
  let complete = true;
  const budget = { entries: options?.entryBudget ?? DIAGNOSTIC_HISTORY_ENTRY_BUDGET };
  for (const entry of views.values()) {
    historyConsumerCount += entry.consumers;
    if (includeMessageCount && complete) {
      const result = countDiagnosticHistoryMessages(entry.view.getSnapshot(), budget);
      if (result.complete) historyMessageCount += result.count;
      else complete = false;
    }
  }
  return includeMessageCount && complete
    ? { historyConsumerCount, historyMessageCount }
    : { historyConsumerCount };
}

setHistoryViewDiagnosticsSource(({ includeMessageCount }) => readRemoteHistoryViewDiagnostics(includeMessageCount));

const evictionListeners = new Set<(key: string) => void>();

export function subscribeHistoryEvictions(listener: (key: string) => void) {
  evictionListeners.add(listener);
  return () => { evictionListeners.delete(listener); };
}

function evictView(key: string) {
  if (views.delete(key)) evictionListeners.forEach(listener => listener(key));
}

export function releaseDetachedRemoteHistoryViews() {
  pruneDetachedViews(0);
}

function pruneDetachedViews(available = DETACHED_HISTORY_BUDGET_BYTES) {
  const retained = new Set<string>();
  for (const task of [...getRecentTasks()].reverse()) {
    if (!available) break;
    const key = recentTaskKey(task.params);
    const entry = views.get(key);
    if (!entry || entry.consumers) continue;
    const snapshot = entry.view.getSnapshot();
    let bytes = snapshotSizes.get(snapshot);
    if (bytes === undefined) {
      bytes = estimateHistoryHeapBytes(snapshot, DETACHED_HISTORY_BUDGET_BYTES);
      snapshotSizes.set(snapshot, bytes);
    }
    if (bytes > available) continue;
    retained.add(key);
    available -= bytes;
  }
  for (const [key, entry] of views) {
    if (!entry.consumers && !retained.has(key)) {
      evictView(key);
      const { deviceId, sessionId } = entry;
      setTimeout(() => { void flushParkedHistoryDiskWrites(deviceId, sessionId); }, 0);
    }
  }
}
subscribeRecentTasks(pruneDetachedViews);

export function findRemoteHistoryView(deviceId: string, sessionId: string) {
  return views.get(keyFor(deviceId, sessionId))?.view;
}

export function isRemoteHistoryViewMounted(deviceId: string, sessionId: string): boolean {
  return (views.get(keyFor(deviceId, sessionId))?.consumers ?? 0) > 0;
}

export function hasActiveRemoteHistoryView(): boolean {
  for (const entry of views.values()) {
    if (entry.consumers > 0 && entry.view.isActive()) return true;
  }
  return false;
}

export function detachedRemoteHistorySnapshot(deviceId: string, sessionId: string) {
  const entry = views.get(keyFor(deviceId, sessionId));
  return entry && !entry.consumers && entry.view.getSnapshot().ready && !entry.view.isBridgingGap()
    ? entry.view.getSnapshot()
    : null;
}

export function updateDetachedRemoteHistoryView(
  deviceId: string,
  sessionId: string,
  snapshot: HistoryViewSnapshot<RemoteMessage>,
): void {
  const key = keyFor(deviceId, sessionId);
  const entry = views.get(key);
  if (!entry || entry.consumers) return;
  if (isHistoryViewUnavailable(entry.view.getSnapshot().error)) {
    evictView(key);
    return;
  }
  entry.view.applyPrefetchedSnapshot(snapshot);
  pruneDetachedViews();
}

export function getRemoteHistoryView(deviceId: string, sessionId: string, reader: Reader): Entry {
  const key = keyFor(deviceId, sessionId);
  const existing = views.get(key);
  if (existing) return existing;
  const entry: Entry = { deviceId, sessionId, reader, consumers: 0,
    view: new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      maxCollapsedDetailChars: MOBILE_MAX_COLLAPSED_DETAIL_CHARS,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => {
        if (before != null) return entry.reader.readHistoryView(sessionId, before);
        const pending = new AbortController();
        const unsubscribe = entry.view.subscribe(() => {
          if (!entry.view.isActive()) pending.abort(new Error('History read left the foreground'));
        });
        try {
          return await entry.reader.readHistoryView(sessionId, before, pending.signal);
        } finally {
          unsubscribe();
        }
      },
      details: (ref, after) => entry.reader.readWorkDetails(sessionId, ref, after),
      expanded: (refs) => entry.reader.setHistoryExpanded(sessionId, refs),
      diagnostic: (event) => {
        const trace = sessionOpenFor(deviceId, sessionId);
        if (event.source === 'cache') trace?.cached();
        if (event.source === 'latest') trace?.published(entry.view.getSnapshot().readReceipt);
        mobileDebugLog(
          event.gap?.capped || event.gap?.fallbackOnError ? 'info' : 'debug',
          'recovery',
          'history view changed',
          { hostRef: deviceId.slice(0, 8), sessionRef: sessionId.slice(0, 8), ...event },
        );
      },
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
  views.set(keyFor(entry.deviceId, entry.sessionId), entry);
  entry.reader = reader;
  entry.consumers++;
  const authority = historyDiskAuthority(entry.deviceId, entry.sessionId);
  let writeAuthority = authority;
  let pendingSnapshot = entry.view.getSnapshot();
  if (pendingSnapshot.ready) sessionOpenFor(entry.deviceId, entry.sessionId)?.cached();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  let dirtySince: number | null = null;
  const clearTimers = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    maxWaitTimer = undefined;
    dirtySince = null;
  };
  const persist = () => {
    clearTimers();
    void writeHistoryDisk(writeAuthority, pendingSnapshot);
  };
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
    if (!snapshot.ready || snapshot.loading) return;
    if (entry.view.isBridgingGap()) {
      clearTimers();
      return;
    }
    if (!entry.view.isActive() && snapshot.stale && dirtySince !== null
      && pendingSnapshot.items === snapshot.items && pendingSnapshot.readReceipt === snapshot.readReceipt) {
      park();
      return;
    }
    pendingSnapshot = snapshot.error ? { ...snapshot, error: null } : snapshot;
    writeAuthority = historyDiskAuthority(entry.deviceId, entry.sessionId);
    if (isHistorySnapshotWritten(writeAuthority, snapshot)) {
      clearTimers();
      return;
    }
    if (!entry.view.isActive()) { park(); return; }
    const now = Date.now();
    if (dirtySince === null) dirtySince = now;
    const elapsed = now - dirtySince;
    const maxWaitMs = snapshotHasStreamingWork(snapshot)
      ? HISTORY_PERSIST_STREAMING_MAX_WAIT_MS
      : HISTORY_PERSIST_MAX_WAIT_MS;
    if (elapsed >= maxWaitMs) {
      persist();
      return;
    }
    timer = setTimeout(persist, HISTORY_PERSIST_DEBOUNCE_MS);
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(persist, maxWaitMs - elapsed);
    }
  };
  const unsubscribe = entry.view.subscribe(onSnapshot);
  onSnapshot();
  if (isHistoryViewUnavailable(entry.view.getSnapshot().error)) entry.view.reset();
  entry.view.setActive(active);
  void entry.view.restoreCachedView(() => readHistoryViewCache(authority)).finally(() => {
    if (!entry.consumers && views.get(keyFor(entry.deviceId, entry.sessionId)) === entry) pruneDetachedViews();
    onCacheSettled?.();
  });
  return () => {
    unsubscribe();
    if (timer || maxWaitTimer) park();
    else clearTimers();
    if (--entry.consumers > 0) return;
    entry.view.setActive(false);
    const key = keyFor(entry.deviceId, entry.sessionId);
    if (views.get(key) !== entry) return;
    pruneDetachedViews();
  };
}

export function resetRemoteHistoryViews(deviceId: string | undefined, sessionId: string): void {
  clearMessageReadingPositions(deviceId, sessionId, { keepObservers: true });
  for (const entry of views.values()) {
    if (entry.sessionId === sessionId && (deviceId === undefined || entry.deviceId === deviceId)) entry.view.reset();
  }
}

export function clearRemoteHistoryViews(deviceId?: string, sessionId?: string): void {
  clearMessageReadingPositions(deviceId, sessionId);
  for (const [key, entry] of views) {
    if (deviceId !== undefined && entry.deviceId !== deviceId) continue;
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    if (!entry.consumers) evictView(key);
    entry.view.setActive(false);
    entry.view.reset();
  }
}
