import { HISTORY_VIEW_GAP_MAX_PAGES, HistoryViewController, displayedHistorySnapshot, hasSameHistoryContent, historyLoadedItems, historyViewLeaves, historyViewLimit, isHistoryViewUnavailable, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { RemoteMessage } from './types';
import { clearHistoryDisk, flushParkedHistoryDiskWrites, historyDiskAuthority, isHistorySnapshotWritten, parkHistoryDiskWrite, readHistoryViewCache, writeHistoryDisk } from './remoteHistoryDiskCache';
import { estimateHistoryHeapBytes } from './historyDiskStore';
import { getRecentTasks, recentTaskKey, subscribeRecentTasks } from './recentTasks';
import { clearMessageReadingPositions } from './messageReadingPosition';
import { sessionOpenFor } from '@/debug/sessionOpen';
import { timedStallWork } from '@/debug/stallWork';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';

const HISTORY_PERSIST_DEBOUNCE_MS = 1_200;
export const HISTORY_PERSIST_MAX_WAIT_MS = 15_000;
const HISTORY_PERSIST_STREAMING_MAX_WAIT_MS = 60_000;
const MOBILE_MAX_COLLAPSED_DETAIL_CHARS = 512 * 1024;

const isUnchanged = timedStallWork('history_compare', hasSameHistoryContent);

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
  view: HistoryViewController<RemoteMessage>; consumers: number; resets: number };
const views = new Map<string, Entry>();
const keyFor = (deviceId: string, sessionId: string) => JSON.stringify([deviceId, sessionId]);

const DETACHED_HISTORY_BUDGET_BYTES = 32 * 1024 * 1024;
const snapshotSizes = new WeakMap<HistoryViewSnapshot<RemoteMessage>, number>();

const evictionListeners = new Set<(key: string) => void>();
const readSuccessListeners = new Set<(deviceId: string, sessionId: string) => void>();
type HistoryPageListener = (deviceId: string, sessionId: string, rows: readonly RemoteMessage[]) => void;
const pageListeners = new Set<HistoryPageListener>();

export function subscribeHistoryEvictions(listener: (key: string) => void) {
  evictionListeners.add(listener);
  return () => { evictionListeners.delete(listener); };
}

export function subscribeRemoteHistoryViewReadSuccess(
  listener: (deviceId: string, sessionId: string) => void,
) {
  readSuccessListeners.add(listener);
  return () => { readSuccessListeners.delete(listener); };
}

export function subscribeRemoteHistoryViewPage(listener: HistoryPageListener) {
  pageListeners.add(listener);
  return () => { pageListeners.delete(listener); };
}

function notifyRemoteHistoryViewReadSuccess(deviceId: string, sessionId: string): void {
  for (const listener of readSuccessListeners) listener(deviceId, sessionId);
}

function evictView(key: string) {
  if (views.delete(key)) evictionListeners.forEach(listener => listener(key));
}

export function countRemoteHistoryHolders(): { historyConsumerCount: number; detachedCount: number } {
  let historyConsumerCount = 0;
  let detachedCount = 0;
  for (const { consumers } of views.values()) {
    historyConsumerCount += consumers;
    if (!consumers) detachedCount += 1;
  }
  return { historyConsumerCount, detachedCount };
}

export function countHeldHistoryMessages(): number {
  let count = 0;
  for (const { view } of views.values()) {
    const snapshot = displayedHistorySnapshot(view.getSnapshot());
    const { details } = snapshot;
    for (const item of historyViewLeaves(historyLoadedItems(snapshot))) if (item.type === 'messages') count += item.messages.length;
    for (const { messages } of details.values()) count += messages.length;
  }
  return count;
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

export function buildRemoteHistoryFreshnessKey(scope: {
  ownerAccountKey: string;
  ownerGeneration: number;
  ownerSwitching?: boolean;
  deviceId: string;
  sessionId: string;
  connectionEpoch: number;
  subscriptionIdentity: number | null | undefined;
}): string | false {
  if (scope.ownerSwitching || scope.subscriptionIdentity == null) return false;
  return JSON.stringify([
    scope.ownerAccountKey,
    scope.ownerGeneration,
    scope.deviceId,
    scope.sessionId,
    scope.connectionEpoch,
    scope.subscriptionIdentity,
  ]);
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
  return entry && !entry.consumers && entry.view.getSnapshot().ready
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

function historyFallbackReason(error: unknown): string {
  const limit = historyViewLimit(error);
  if (limit) return limit;
  const text = String(error);
  if (text.includes('UNSUPPORTED_CAPABILITY')) return 'unsupported_capability';
  return text.includes('CHANNEL_NOT_ALLOWED') ? 'channel_not_allowed' : 'not_registered';
}

export function getRemoteHistoryView(deviceId: string, sessionId: string, reader: Reader): Entry {
  const key = keyFor(deviceId, sessionId);
  const existing = views.get(key);
  if (existing) return existing;
  const entry: Entry = { deviceId, sessionId, reader, consumers: 0, resets: 0,
    view: new HistoryViewController<RemoteMessage>({
      isUnchanged,
      refreshOnResume: false,
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      maxCollapsedDetailChars: MOBILE_MAX_COLLAPSED_DETAIL_CHARS,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      retainOnFallback: true,
      page: async (before) => {
        const authority = historyDiskAuthority(deviceId, sessionId);
        const resets = entry.resets;
        const pending = new AbortController();
        const unsubscribe = entry.view.subscribe(() => {
          if (!entry.view.isActive()) pending.abort(new Error('History read left the foreground'));
        });
        try {
          const result = await entry.reader.readHistoryView(sessionId, before, pending.signal);
          if (result != null && authority.current() && views.get(key) === entry) {
            notifyRemoteHistoryViewReadSuccess(deviceId, sessionId);
            if (!pending.signal.aborted && entry.view.isActive() && entry.resets === resets && pageListeners.size) {
              const rows = historyViewLeaves(result.items).flatMap(leaf => leaf.type === 'messages' ? leaf.messages : []);
              for (const listener of pageListeners) listener(deviceId, sessionId, rows);
            }
          }
          return result;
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
        if (event.source === 'reset') entry.resets += 1;
        if (event.source === 'fallback' && event.previousItemCount > 0 && entry.consumers > 0) {
          recordMobileHealth({
            code: 'MOBILE_HISTORY_FALLBACK',
            action: historyFallbackReason(entry.view.getSnapshot().error),
            previousItemCount: event.previousItemCount,
          });
        }
        mobileDebugLog(
          event.failure ? 'warn' : event.gap?.capped || event.gap?.fallbackOnError ? 'info' : 'debug',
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
  const parkGapWindow = () => {
    const snapshot = entry.view.getSnapshot();
    if (!snapshot.ready || isHistoryViewUnavailable(snapshot.error) || !authority.ownerCurrent()) return;
    pendingSnapshot = { ...snapshot, loading: false, error: null };
    writeAuthority = historyDiskAuthority(entry.deviceId, entry.sessionId);
    park();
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
      if (!entry.view.isActive()) parkGapWindow();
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
  if (isHistoryViewUnavailable(entry.view.getSnapshot().error)) entry.view.reset({ keepRetained: true });
  entry.view.setActive(active);
  void entry.view.restoreCachedView(() => readHistoryViewCache(authority)).finally(() => {
    if (!entry.consumers && views.get(keyFor(entry.deviceId, entry.sessionId)) === entry) pruneDetachedViews();
    onCacheSettled?.();
  });
  return () => {
    unsubscribe();
    if (entry.view.isBridgingGap()) parkGapWindow();
    else if (timer || maxWaitTimer) park();
    else clearTimers();
    if (--entry.consumers > 0) return;
    entry.view.setActive(false);
    const key = keyFor(entry.deviceId, entry.sessionId);
    if (views.get(key) !== entry) return;
    pruneDetachedViews();
  };
}

export function resetRemoteHistoryViews(
  deviceId: string | undefined,
  sessionId: string,
  options?: { keepReadingPosition: boolean },
): void {
  if (!options?.keepReadingPosition) clearMessageReadingPositions(deviceId, sessionId, { keepObservers: true });
  for (const entry of views.values()) {
    if (entry.sessionId === sessionId && (deviceId === undefined || entry.deviceId === deviceId)) entry.view.reset();
  }
}

export function releaseRetainedHistory(sessionId: string): void {
  for (const entry of views.values()) {
    if (entry.sessionId === sessionId) entry.view.releaseRetained();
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
