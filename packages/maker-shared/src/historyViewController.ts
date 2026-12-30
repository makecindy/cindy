import { historyViewEndMs } from './historyViewHandoff.js';
import {
  HISTORY_VIEW_VERSION, nextHistoryCacheReceipt, type HistoryCacheReceipt,
  historyNeedsGapFill, readHistoryWorkDetails, readContinuousHistoryPage, retainHistoryViewPrefix, isHistoryViewUnavailable, historyDetailRevision, historyWorkSummaries, historyViewLeaves, settleHistoryViewItems, stitchHistoryWindows, HISTORY_EARLIER_WINDOW_LIMIT, type HistoryEarlierWindow, type HistoryDetailPage, type HistoryMessageSource,
  type HistoryViewItem, type HistoryViewPage, type HistoryWorkPatch, type HistoryWorkReference, type HistoryWorkSummary,
  historyViewLimit, type HistoryViewLimit,
  type HistoryViewAfterOptions, type HistoryViewForwardPage,
} from './historyView.js';

interface HistoryPageResult { receipt?: HistoryCacheReceipt; failure?: unknown }

export type HistoryFreshness = boolean | string;

export interface HistoryWorkDetailState<T extends HistoryMessageSource> {
  messages: readonly T[];
  revision: string;
  lastMessageId: string;
  loading: boolean;
  complete: boolean;
  error: unknown | null;
}

export interface HistoryEarlierWindows<T extends HistoryMessageSource> {
  windows: readonly HistoryEarlierWindow<T>[];
  loading: boolean;
}

export interface HistoryViewSnapshot<T extends HistoryMessageSource> {
  items: readonly HistoryViewItem<T>[];
  details: ReadonlyMap<string, HistoryWorkDetailState<T>>;
  expanded: ReadonlySet<string>;
  nextCursor: string | null;
  hasMore: boolean;
  loading: boolean;
  ready: boolean;
  error: unknown | null;
  stale?: boolean;
  readReceipt?: HistoryCacheReceipt;
  hasMoreNewer?: boolean;
  nextNewerCursor?: string | null;
  loadingNewer?: boolean;
  newerError?: unknown | null;
  olderError?: unknown;
  reconnectPending?: boolean;
  legacyForwardOnly?: boolean;
  earlier?: HistoryEarlierWindows<T>;
  retained?: HistoryRetainedContent<T>;
}

export type HistoryRetainedContent<T extends HistoryMessageSource> = Pick<
  HistoryViewSnapshot<T>, 'items' | 'details' | 'expanded' | 'nextCursor' | 'hasMore' | 'earlier' | 'readReceipt'
>;

export function displayedHistorySnapshot<T extends HistoryMessageSource>(
  snapshot: HistoryViewSnapshot<T>,
): HistoryViewSnapshot<T> {
  if (snapshot.ready || !snapshot.retained) return snapshot;
  return {
    ...snapshot, ...snapshot.retained, retained: undefined, ready: true, stale: true,
    error: isHistoryViewUnavailable(snapshot.error) ? null : snapshot.error,
  };
}

export function historyLoadedItems<T extends HistoryMessageSource>(
  snapshot: Pick<HistoryViewSnapshot<T>, 'items' | 'earlier'>,
): readonly HistoryViewItem<T>[] {
  return snapshot.earlier
    ? [...snapshot.earlier.windows.flatMap((window) => window.items), ...snapshot.items]
    : snapshot.items;
}

export interface HistoryViewTransport<T extends HistoryMessageSource> {
  refreshOnResume?: boolean;
  maxGapPages?: number;
  maxCollapsedDetailChars?: number;
  publishLatestBeforeGap?: boolean;
  fallbackOnGapError?: boolean;
  retainOnFallback?: boolean;
  page(before?: string): Promise<HistoryViewPage<T>>;
  pageAfter?(opts: HistoryViewAfterOptions): Promise<HistoryViewForwardPage<T>>;
  details(ref: HistoryWorkReference, after?: string): Promise<HistoryDetailPage<T>>;
  expanded(refs: readonly HistoryWorkReference[]): Promise<void>;
  diagnostic?(event: HistoryViewDiagnostic): void;
  expansionLoop?(event: HistoryViewExpansionLoop): void;
}

export interface HistoryViewExpansionLoop {
  key: string;
  retainedWith: readonly string[];
  releases: number;
  itemCount: number;
  expandedCount: number;
  range?: {
    preview: boolean;
    isStreaming: boolean;
    revision: string;
    firstMessageId: string;
    lastMessageId: string;
    messageCount: number;
    hasLines: boolean;
    fullExpanded?: boolean;
  };
  detail?: { revision: string; loading: boolean; complete: boolean; failed: boolean; messageCount: number };
}

const EXPANSION_LOOP_RELEASES = 3;
const HISTORY_GAP_BRIDGE_MAX_RETRIES = 3;
const HISTORY_GAP_BRIDGE_RETRY_BASE_MS = 800;
const HISTORY_REFRESH_RETRY_BASE_MS = 500;
const HISTORY_REFRESH_RETRY_MAX_ATTEMPTS = 3;
const HISTORY_REFRESH_TERMINAL_ERROR_CODES = new Set([
  'AUTHORIZATION_REQUIRED', 'INTERNAL', 'INVALID_ARGUMENT', 'INVALID_PARAMS',
  'METHOD_NOT_FOUND', 'NOT_FOUND', 'PERMISSION_DENIED',
]);

export interface HistoryViewFailure { read: 'latest' | 'older'; code: string; reason?: HistoryViewLimit }

export interface HistoryViewDiagnostic {
  source: 'cache' | 'latest' | 'older' | 'details' | 'fallback' | 'reset' | 'failed';
  previousItemCount: number;
  itemCount: number;
  messageCount: number;
  detailMessageCount: number;
  ready: boolean;
  stale: boolean;
  failure?: HistoryViewFailure;
  gap?: { pages: number; capped: boolean; fallbackOnError: boolean; errorCode?: string; reason?: HistoryViewLimit };
}

export function historyViewErrorCode(error: unknown): string {
  const rawCode = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code : undefined;
  if (typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode)) return rawCode;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /^(?:Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?)?\[([A-Z][A-Z0-9_]{0,63})\]/
    .exec(message)?.[1] ?? 'UNKNOWN';
}

export function historyViewFailure(read: HistoryViewFailure['read'], error: unknown): HistoryViewFailure {
  const reason = historyViewLimit(error);
  return { read, code: historyViewErrorCode(error), ...(reason ? { reason } : {}) };
}

function workReference(summary: HistoryWorkSummary): HistoryWorkReference {
  return {
    key: summary.key,
    firstMessageId: summary.firstMessageId,
    lastMessageId: summary.lastMessageId,
    ...(summary.firstStoredMessageId === undefined ? {} : { firstStoredMessageId: summary.firstStoredMessageId }),
    ...(summary.lastStoredMessageId === undefined ? {} : { lastStoredMessageId: summary.lastStoredMessageId }),
    ...(summary.liveMessageIds === undefined ? {} : { liveMessageIds: [...summary.liveMessageIds] }),
    ...(summary.parentToolUseId === undefined ? {} : { parentToolUseId: summary.parentToolUseId }),
  };
}

function isSameWorkRange(left: HistoryWorkSummary, right: HistoryWorkSummary): boolean {
  return left.firstMessageId === right.firstMessageId && left.lastMessageId === right.lastMessageId
    && left.messageCount === right.messageCount && left.toolCount === right.toolCount;
}

function detailCharacters(value: unknown): number {
  const pending = [value];
  const seen = new Set<object>();
  let size = 0;
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') size += item.length;
    else if (item && typeof item === 'object' && !seen.has(item)) {
      seen.add(item);
      for (const child of Object.values(item)) pending.push(child);
    }
  }
  return size;
}

interface PendingGap<T extends HistoryMessageSource> {
  windows: readonly HistoryEarlierWindow<T>[];
  details: ReadonlyMap<string, HistoryWorkDetailState<T>>;
  bridgedPrefix: readonly HistoryViewItem<T>[];
  nextCursor: string | null;
  hasMore: boolean;
  fetchedPages: number;
  seenCursors: Set<string>;
  failedAttempts: number;
  paused: boolean;
  awaitingLatest: boolean;
}

function firstHistoryItemId<T extends HistoryMessageSource>(item: HistoryViewItem<T>): string | undefined {
  return item.type === 'work' ? item.summary.firstMessageId : item.messages[0]?.id;
}

function sameHistoryItemStart<T extends HistoryMessageSource>(a: HistoryViewItem<T>, b: HistoryViewItem<T>): boolean {
  const id = firstHistoryItemId(a);
  return id !== undefined && a.type === b.type && a.key === b.key && id === firstHistoryItemId(b);
}

function historyItemIds<T extends HistoryMessageSource>(item: HistoryViewItem<T>): string[] {
  const summary = item.type === 'work' ? item.summary : item.deferred;
  const ids = summary
    ? [summary.firstMessageId, summary.lastMessageId, summary.firstStoredMessageId, summary.lastStoredMessageId]
      .filter((id): id is string => id !== undefined)
    : [];
  return item.type === 'messages' ? [...ids, ...item.messages.map(({ id }) => id)]
    : [...ids, ...(item.children?.flatMap(historyItemIds) ?? [])];
}

function isStoredHistoryCursor(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.startsWith('history-live:');
}

function assertForwardHistoryPage<T extends HistoryMessageSource>(page: HistoryViewForwardPage<T>): void {
  if (page?.version !== HISTORY_VIEW_VERSION || !Array.isArray(page.items)
    || typeof page.hasMoreOlder !== 'boolean' || typeof page.hasMoreNewer !== 'boolean'
    || page.reachedStoredEnd !== !page.hasMoreNewer
    || (page.hasMoreNewer ? !isStoredHistoryCursor(page.nextNewerCursor) : page.nextNewerCursor !== null)
    || (page.hasMoreOlder && page.items.length > 0 && !isStoredHistoryCursor(page.prevCursor))
    || (page.prevCursor !== null && (!page.hasMoreOlder || !isStoredHistoryCursor(page.prevCursor)))) {
    throw new Error('Invalid forward history page');
  }
}

interface LegacyHistoryContinuation {
  anchorId: string;
  rows: readonly Pick<HistoryMessageSource, 'id'>[];
}

function firstStoredHistoryItemId<T extends HistoryMessageSource>(item: HistoryViewItem<T>): string | undefined {
  const id = item.type === 'work' ? item.summary.firstStoredMessageId ?? item.summary.firstMessageId : item.messages[0]?.id;
  return isStoredHistoryCursor(id) ? id : undefined;
}

function lastHistoryItemId<T extends HistoryMessageSource>(item: HistoryViewItem<T> | undefined): string | undefined {
  return item?.type === 'work' ? item.summary.lastStoredMessageId ?? item.summary.lastMessageId : item?.messages.at(-1)?.id;
}

function isCoveredLegacyAnchor<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], continuation: LegacyHistoryContinuation,
): boolean {
  const { anchorId, rows } = continuation;
  const anchorIndex = rows.findIndex((row) => row.id === anchorId);
  const finalId = lastHistoryItemId(historyViewLeaves(items).at(-1));
  if (anchorIndex < 0 || rows.findIndex((row) => row.id === finalId) <= anchorIndex) return false;
  return items.some((item) => {
    if (historyItemIds(item).includes(anchorId)) return true;
    if (item.type !== 'work') return false;
    const firstId = firstStoredHistoryItemId(item);
    if (!firstId) return false;
    const first = rows.findIndex((row) => row.id === firstId);
    const last = rows.findIndex((row) => row.id === lastHistoryItemId(item));
    return first < anchorIndex && last > anchorIndex;
  });
}

export class HistoryViewController<T extends HistoryMessageSource> {
  private state: HistoryViewSnapshot<T> = {
    items: [], details: new Map(), expanded: new Set(), nextCursor: null,
    hasMore: false, loading: false, ready: false, error: null,
  };
  private listeners = new Set<() => void>();
  private resetListeners = new Set<() => void>();
  private generation = 0;
  private cacheGeneration = 0;
  private gapBridgeGeneration = 0;
  private gapBridgeActiveGen = 0;
  private gapRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private gapBridgeFetch: {
    cursor: string;
    promise: Promise<HistoryViewPage<T> | null | undefined>;
  } | null = null;
  private pendingGap: PendingGap<T> | null = null;
  private settledWindows = new WeakMap<HistoryEarlierWindow<T>, HistoryEarlierWindow<T>>();
  private detailRuns = new Map<string, { promise: Promise<void> }>();
  private expandedHolds = new Map<string, number>();
  private loopReleases = new Map<string, number>();
  private loopReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  private loopPinned = new Set<string>();
  private active = true;
  private networkAvailable = true;
  private pagePromise: Promise<void> | null = null;
  private newerPromise: Promise<'extended' | 'history-end' | 'noop'> | null = null;
  private seenNewerCursors = new Set<string>();
  private pageResult: HistoryPageResult = {};
  private pageOlder = false;
  private olderGeneration = 0;
  private pageErrorOlder = false;
  private pageGeneration = 0;
  private pageFreshKey: string | null = null;
  private pageInvalidationEpoch = 0;
  private invalidationEpoch = 0;
  private lastCommittedFreshKey: string | null = null;
  private lastCommittedGeneration = 0;
  private lastCommittedInvalidationEpoch = 0;
  private intentVersion = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshRetryEpoch = 0;
  private refreshRetryAttempts = 0;
  private latestReadStartedAtMs = 0;
  private latestReadOkStartedAtMs = 0;

  constructor(
    private readonly transport: HistoryViewTransport<T>,
    private readonly intentQueue = { tail: Promise.resolve() as Promise<void> },
    private readonly readingSection = false,
  ) {}
  private clearFreshCommit(): void {
    this.lastCommittedFreshKey = null;
  }
  private hasPendingInvalidation(): boolean {
    return this.invalidationEpoch > this.lastCommittedInvalidationEpoch;
  }
  private resetRefreshRetry(): void {
    this.refreshRetryEpoch = this.invalidationEpoch;
    this.refreshRetryAttempts = 0;
  }
  private canAutoRetryLatest(error: unknown): boolean {
    return !isHistoryViewUnavailable(error)
      && !HISTORY_REFRESH_TERMINAL_ERROR_CODES.has(historyViewErrorCode(error));
  }
  private clearRefreshTimer(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }
  private clearLoopReleaseTimer(): void {
    if (this.loopReleaseTimer) clearTimeout(this.loopReleaseTimer);
    this.loopReleaseTimer = null;
    this.loopReleases.clear();
  }
  private scheduleRefresh(retry = false): void {
    if (!this.isActive() || isHistoryViewUnavailable(this.state.error)) return;
    if (this.refreshRetryEpoch !== this.invalidationEpoch) this.resetRefreshRetry();
    if (!retry && this.refreshRetryAttempts >= HISTORY_REFRESH_RETRY_MAX_ATTEMPTS) return;
    if (retry) {
      if (this.refreshRetryAttempts >= HISTORY_REFRESH_RETRY_MAX_ATTEMPTS) return;
      this.refreshRetryAttempts++;
    }
    if (this.refreshTimer) return;
    const delayMs = retry
      ? HISTORY_REFRESH_RETRY_BASE_MS * 2 ** (this.refreshRetryAttempts - 1)
      : HISTORY_REFRESH_RETRY_BASE_MS;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const inFlight = this.pagePromise;
      if (inFlight) {
        void inFlight.finally(() => {
          if (this.isActive() && this.hasPendingInvalidation()) this.scheduleRefresh();
        });
      } else if (this.isActive() && this.hasPendingInvalidation() && !isHistoryViewUnavailable(this.state.error)) {
        void this.refresh();
      }
    }, delayMs);
  }
  noteRemoteChange(): void {
    this.invalidationEpoch++;
    this.clearFreshCommit();
  }
  isActive = (): boolean => this.active && this.networkAvailable;
  canReloadDetails = (): boolean => this.networkAvailable && this.state.ready && !this.state.error;
  setNetworkAvailable(available: boolean): void {
    if (this.networkAvailable === available) return;
    this.networkAvailable = available;
    this.generation++;
    this.pageFreshKey = null;
    this.clearFreshCommit();
    this.resetRefreshRetry();
    this.cancelGapBridge();
    if (available) this.resumePausedGap(true);
    else this.clearLoopReleaseTimer();
    this.detailRuns.clear();
    this.clearRefreshTimer();
    this.newerPromise = null;
    this.publish({ loading: false, ...(this.state.loadingNewer ? { loadingNewer: false } : {}), ...(available ? {} : { stale: this.state.ready }),
      details: new Map([...this.state.details].map(([key, detail]) =>
        [key, detail.loading ? { ...detail, loading: false } : detail])) });
    if (available && this.active && this.transport.refreshOnResume !== false) void this.refresh();
  }
  getSnapshot = (): HistoryViewSnapshot<T> => this.state;
  isBridgingGap = (): boolean => this.pendingGap !== null && !this.pendingGap.paused
    && !this.pendingGap.awaitingLatest;
  private earlierWindows(): HistoryEarlierWindows<T> | undefined {
    const pending = this.pendingGap;
    if (!pending) return undefined;
    const windows = pending.windows.map((window) => {
      let settled = this.settledWindows.get(window);
      if (!settled) {
        settled = { ...window, items: settleHistoryViewItems(window.items) };
        this.settledWindows.set(window, settled);
      }
      return settled;
    });
    const loading = !pending.paused && !pending.awaitingLatest && this.isActive();
    const current = this.state.earlier;
    return current && current.loading === loading && current.windows.length === windows.length
      && current.windows.every((window, index) => window === windows[index]) ? current : { windows, loading };
  }
  private restoreEarlier(snapshot: HistoryViewSnapshot<T>): void {
    this.pendingGap = snapshot.earlier?.windows.length && snapshot.hasMore ? {
      windows: snapshot.earlier.windows, details: snapshot.details, bridgedPrefix: [],
      nextCursor: snapshot.nextCursor, hasMore: snapshot.hasMore,
      fetchedPages: 0, seenCursors: new Set(), failedAttempts: 0, paused: !this.active,
      awaitingLatest: !this.state.loading,
    } : null;
  }
  private resumePausedGap(awaitingLatest = false): void {
    if (!this.pendingGap) return;
    this.pendingGap = this.pendingGap.paused
      ? { ...this.pendingGap, fetchedPages: 0, failedAttempts: 0, seenCursors: new Set(), paused: false, awaitingLatest }
      : { ...this.pendingGap, awaitingLatest };
  }
  private isGapBridgeRunning(): boolean {
    return this.gapBridgeActiveGen !== 0 && this.gapBridgeActiveGen === this.gapBridgeGeneration;
  }
  private clearGapRetryTimer(): void {
    if (this.gapRetryTimer) clearTimeout(this.gapRetryTimer);
    this.gapRetryTimer = null;
  }
  private cancelGapBridge(): void {
    this.clearGapRetryTimer();
    this.gapBridgeGeneration++;
    this.gapBridgeActiveGen = 0;
    this.gapBridgeFetch = null;
  }
  private scheduleGapRetry(generation: number, pending: PendingGap<T>): void {
    this.clearGapRetryTimer();
    const delayMs = HISTORY_GAP_BRIDGE_RETRY_BASE_MS * Math.max(1, pending.failedAttempts);
    this.gapRetryTimer = setTimeout(() => {
      this.gapRetryTimer = null;
      const resume = () => {
        if (this.isActive() && generation === this.generation && this.pendingGap === pending && !this.gapRetryTimer) {
          void this.runGapBridge(generation);
        }
      };
      if (this.pagePromise) void this.pagePromise.then(resume);
      else resume();
    }, delayMs);
  }
  isLoadingOlder = (): boolean => this.state.loading && this.pageOlder;
  latestReadStartedAt = (): number => this.latestReadStartedAtMs;
  latestReadOkStartedAt = (): number => this.latestReadOkStartedAtMs;
  isReadingLatest = (): boolean => this.pagePromise !== null && !this.pageOlder;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  subscribeToReset = (listener: () => void): (() => void) => {
    this.resetListeners.add(listener);
    return () => this.resetListeners.delete(listener);
  };
  private emitDiagnostic(
    source: HistoryViewDiagnostic['source'],
    previousItemCount: number,
    failure?: HistoryViewDiagnostic['failure'],
    gap?: HistoryViewDiagnostic['gap'],
  ): void {
    if (!this.transport.diagnostic) return;
    try {
      this.transport.diagnostic({ source, previousItemCount, itemCount: this.state.items.length,
        messageCount: historyViewLeaves(this.state.items).reduce((count, item) =>
          count + (item.type === 'messages' ? item.messages.length : 0), 0),
        detailMessageCount: [...this.state.details.values()].reduce((count, detail) => count + detail.messages.length, 0),
        ready: this.state.ready, stale: this.state.stale === true,
        ...(failure ? { failure } : {}),
        ...(gap ? { gap } : {}) });
    } catch { }
  }
  private publish(
    patch: Partial<HistoryViewSnapshot<T>>,
    source?: HistoryViewDiagnostic['source'],
    failure?: HistoryViewDiagnostic['failure'],
    gap?: HistoryViewDiagnostic['gap'],
  ): void {
    const previousItemCount = this.state.items.length;
    const next = { ...this.state, ...patch, earlier: this.earlierWindows() };
    this.state = next.ready && next.retained ? { ...next, retained: undefined } : next;
    if (source) this.emitDiagnostic(source, previousItemCount, failure, gap);
    for (const listener of this.listeners) listener();
  }

  async restoreCachedView(read: () => Promise<HistoryViewSnapshot<T> | null>): Promise<void> {
    if (this.state.ready || isHistoryViewUnavailable(this.state.error)) return;
    const generation = this.cacheGeneration;
    const cached = await read().catch(() => null);
    if (!cached || this.state.ready || isHistoryViewUnavailable(this.state.error) || generation !== this.cacheGeneration) return;
    this.clearFreshCommit();
    this.restoreEarlier(cached);
    this.publish({ ...cached, loading: this.state.loading, error: this.state.error, stale: true }, 'cache');
  }

  applyPrefetchedSnapshot(snapshot: HistoryViewSnapshot<T>): void {
    if (this.active || !snapshot.ready || isHistoryViewUnavailable(this.state.error)) return;
    this.cacheGeneration++;
    this.clearFreshCommit();
    this.cancelGapBridge();
    this.restoreEarlier(snapshot);
    const previous = new Map(this.state.items.map((item) => [item.key, item]));
    const items = snapshot.items.map((item) => {
      const cached = previous.get(item.key);
      return cached && JSON.stringify(cached) === JSON.stringify(item) ? cached : item;
    });
    const stableItems = items.length === this.state.items.length
      && items.every((item, index) => item === this.state.items[index]) ? this.state.items : items;
    const presentKeys = new Set(this.loadedSummaries(stableItems).map((summary) => summary.key));
    for (const key of this.detailRuns.keys()) {
      if (!presentKeys.has(key)) this.detailRuns.delete(key);
    }
    this.publish({
      items: stableItems,
      details: snapshot.details,
      expanded: snapshot.expanded,
      nextCursor: snapshot.nextCursor,
      hasMore: snapshot.hasMore,
      ready: true,
      loading: false,
      error: null,
      stale: true,
      readReceipt: snapshot.readReceipt,
    }, 'cache');
  }

  refresh(older = false, fresh: HistoryFreshness = false): Promise<void> {
    return this.requestPage(older, fresh);
  }

  refreshLatest(fresh: HistoryFreshness = false): Promise<HistoryCacheReceipt | undefined> {
    let result: HistoryPageResult | undefined;
    return this.requestPage(false, fresh, (page) => { result = page; }).then(() => result?.receipt);
  }

  loadOlder(): Promise<unknown | null> {
    let result: HistoryPageResult | undefined;
    return this.requestPage(true, false, (page) => { result = page; }, true)
      .then(() => result?.failure ?? this.state.error);
  }

  private requestPage(
    older: boolean, fresh: HistoryFreshness, capture?: (page: HistoryPageResult) => void, keepLoaded = false,
  ): Promise<void> {
    if (/UNSUPPORTED_CAPABILITY/.test(String(this.state.error))) return Promise.resolve(undefined);
    const freshKey = !older && typeof fresh === 'string' && fresh.length > 0 ? fresh : null;
    if (this.pagePromise) {
      const canJoinInFlight = older === this.pageOlder
        && this.pageGeneration === this.generation
        && (
          fresh === false
          || (
            freshKey !== null
            && this.pageFreshKey === freshKey
            && this.pageInvalidationEpoch === this.invalidationEpoch
          )
        );
      if (canJoinInFlight) {
        if (freshKey !== null) {
          const joinedGeneration = this.generation;
          const joinedInvalidationEpoch = this.pageInvalidationEpoch;
          const joinedResult = this.pageResult;
          return this.pagePromise.then(() => {
            if (
              this.isActive()
              && joinedGeneration === this.generation
              && this.invalidationEpoch !== joinedInvalidationEpoch
            ) {
              return this.requestPage(older, freshKey, capture);
            }
            capture?.(joinedResult);
          });
        }
        capture?.(this.pageResult);
        return this.pagePromise;
      }
      const generation = this.generation;
      const nextFresh: HistoryFreshness = freshKey ?? false;
      return this.pagePromise.then(() => {
        if (this.isActive() && generation === this.generation && (Boolean(fresh) || !this.state.error)) {
          return this.requestPage(older, nextFresh, capture, keepLoaded);
        }
      });
    }
    if (
      freshKey !== null
      && this.isActive()
      && this.lastCommittedFreshKey === freshKey
      && this.lastCommittedGeneration === this.generation
      && this.lastCommittedInvalidationEpoch === this.invalidationEpoch
      && this.state.ready
      && !this.state.stale
      && !this.state.error
      && this.state.readReceipt !== undefined
    ) {
      capture?.({ receipt: this.state.readReceipt });
      return Promise.resolve();
    }
    const invalidationEpoch = this.invalidationEpoch;
    if (!older && this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.pageOlder = older;
    this.pageGeneration = this.generation;
    this.pageFreshKey = freshKey;
    this.pageInvalidationEpoch = invalidationEpoch;
    this.pageResult = {};
    capture?.(this.pageResult);
    const promise = this.readPage(older, this.pageResult, freshKey, invalidationEpoch, keepLoaded);
    this.pagePromise = promise;
    void promise.finally(() => {
      if (this.pagePromise === promise) {
        this.pagePromise = null;
        this.pageFreshKey = null;
      }
    });
    return promise;
  }

  invalidate(): void {
    this.invalidationEpoch++;
    this.clearFreshCommit();
    this.scheduleRefresh();
  }

  applyWorkPatch(patch: HistoryWorkPatch): void {
    const hadPendingInvalidation = this.hasPendingInvalidation();
    this.invalidationEpoch++;
    this.clearFreshCommit();
    if (!this.isActive()) return;
    const index = this.state.items.findIndex((item) => item.key === patch.item.key);
    const current = this.state.items[index];
    if (this.pagePromise || this.refreshTimer || !this.state.ready || !current || current.type !== 'work' || current.children
      || current.summary.revision !== patch.baseRevision
      || current.summary.firstMessageId !== patch.item.summary.firstMessageId) {
      this.invalidate();
      return;
    }
    const items = [...this.state.items];
    items[index] = patch.item;
    this.publish({ items });
    if (!hadPendingInvalidation) {
      this.lastCommittedInvalidationEpoch = this.invalidationEpoch;
      this.resetRefreshRetry();
    }
    else this.scheduleRefresh();
    for (const summary of historyWorkSummaries([patch.item])) {
      if (this.state.expanded.has(summary.key)) void this.loadDetails(summary);
    }
  }

  private fallbackContent(): HistoryRetainedContent<T> | undefined {
    if (!this.transport.retainOnFallback) return undefined;
    const { ready, items, details, expanded, nextCursor, hasMore, earlier, readReceipt, retained } = this.state;
    return ready && items.length > 0
      ? { items, details, expanded, nextCursor, hasMore, readReceipt, earlier: earlier && { ...earlier, loading: false } }
      : retained;
  }

  releaseRetained(): void {
    if (this.state.retained) this.publish({ retained: undefined });
  }

  private downgradeUnavailable(error: unknown, read: HistoryViewFailure['read']): void {
    const retained = this.fallbackContent();
    this.generation++;
    this.cacheGeneration++;
    this.pageFreshKey = null;
    this.clearFreshCommit();
    this.resetRefreshRetry();
    this.cancelGapBridge();
    this.pendingGap = null;
    this.detailRuns.clear();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.publish({ items: [], details: new Map(), expanded: new Set(), ready: false,
      nextCursor: null, hasMore: false, loading: false, error, retained }, 'fallback', historyViewFailure(read, error));
  }

  private mergePriorDetails(
    items: readonly HistoryViewItem<T>[],
    priorDetails: ReadonlyMap<string, HistoryWorkDetailState<T>>,
  ): ReadonlyMap<string, HistoryWorkDetailState<T>> {
    if (priorDetails.size === 0) return this.state.details;
    let copied: Map<string, HistoryWorkDetailState<T>> | undefined;
    for (const summary of historyWorkSummaries(items)) {
      if (this.state.details.has(summary.key)) continue;
      const priorDetail = priorDetails.get(summary.key);
      if (!priorDetail || !priorDetail.complete || priorDetail.loading || priorDetail.error
        || priorDetail.revision !== historyDetailRevision(summary)) continue;
      (copied ??= new Map(this.state.details)).set(summary.key, priorDetail);
    }
    return copied ?? this.state.details;
  }

  private async readPage(
    older: boolean,
    result: HistoryPageResult,
    freshKey: string | null,
    startedInvalidationEpoch: number,
    keepLoaded: boolean,
  ): Promise<void> {
    if (!this.isActive() || this.state.loading || (older && !this.state.hasMore)) return;
    if (older) this.clearFreshCommit();
    const generation = this.generation;
    if (older) this.resumePausedGap();
    const olderGeneration = this.olderGeneration;
    const current = () => this.active && generation === this.generation
      && (!older || olderGeneration === this.olderGeneration);
    const savedGapForOlder = older ? this.pendingGap : null;
    const inFlightBridgeFetch = older ? this.gapBridgeFetch : null;
    if (older) this.cancelGapBridge();
    if (this.pendingGap) this.pendingGap.awaitingLatest = false;
    const before = older
      ? (savedGapForOlder && savedGapForOlder.bridgedPrefix.length > 0
        ? savedGapForOlder.nextCursor ?? undefined
        : this.state.nextCursor ?? undefined)
      : undefined;
    const readReceipt = nextHistoryCacheReceipt();
    const readStartedAt = Date.now();
    if (!older) this.latestReadStartedAtMs = readStartedAt;
    this.pageErrorOlder = false;
    this.publish({ loading: true, error: null, ...(older ? { olderError: null } : {}) });
    try {
      let page: HistoryViewPage<T> | null | undefined;
      if (older && savedGapForOlder && savedGapForOlder.bridgedPrefix.length > 0 && !savedGapForOlder.hasMore) {
        page = {
          version: HISTORY_VIEW_VERSION,
          items: [...savedGapForOlder.bridgedPrefix],
          hasMore: false,
          nextCursor: null,
        };
      } else if (older && before && inFlightBridgeFetch && inFlightBridgeFetch.cursor === before) {
        page = await inFlightBridgeFetch.promise;
      } else {
        page = await this.transport.page(before);
      }
      if (!current()) return;
      if (page == null) throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
      let gapDiagnostic: HistoryViewDiagnostic['gap'];
      const twoPhaseGap = !older && this.transport.publishLatestBeforeGap === true
        && (this.transport.maxGapPages === undefined || this.transport.maxGapPages > 0);
      let continuous: HistoryViewPage<T> | null;
      if (older) {
        if (savedGapForOlder && savedGapForOlder.bridgedPrefix.length > 0 && savedGapForOlder.hasMore) {
          const prefixKeys = new Set(savedGapForOlder.bridgedPrefix.map((item) => item.key));
          page = {
            ...page,
            items: [...page.items.filter((item) => !prefixKeys.has(item.key)), ...savedGapForOlder.bridgedPrefix],
          };
        }
        continuous = page;
      } else if (twoPhaseGap) {
        continuous = page;
      } else {
        this.cancelGapBridge();
        this.pendingGap = null;
        continuous = await readContinuousHistoryPage(page, this.state,
          (cursor) => this.transport.page(cursor), () => this.active && generation === this.generation,
          {
            ...(this.transport.maxGapPages !== undefined ? { maxPages: this.transport.maxGapPages } : {}),
            ...(this.transport.fallbackOnGapError ? { fallbackOnError: true } : {}),
            onDiagnostic: (info) => {
              gapDiagnostic = {
                pages: info.gapPages,
                capped: info.gapCapped,
                fallbackOnError: info.gapFallbackOnError,
                ...(info.gapError !== undefined ? { errorCode: historyViewErrorCode(info.gapError) } : {}),
              };
            },
          });
      }
      if (!continuous || !current()) return;
      const previousFirstKey = this.state.items[0]?.key;
      let retained = older ? continuous : retainHistoryViewPrefix(continuous, this.state);
      let restoredPriorDetails: ReadonlyMap<string, HistoryWorkDetailState<T>> | undefined;
      let startGapBridge = false;
      if (older && savedGapForOlder) {
        const stitched = stitchHistoryWindows(retained, savedGapForOlder.windows);
        retained = stitched.page;
        if (!stitched.windows.length) {
          restoredPriorDetails = savedGapForOlder.details;
          this.pendingGap = null;
        } else {
          this.pendingGap = {
            ...savedGapForOlder,
            windows: stitched.windows,
            bridgedPrefix: [],
            hasMore: retained.hasMore,
            nextCursor: retained.nextCursor,
            seenCursors: new Set([
              ...savedGapForOlder.seenCursors,
              ...(before ? [before] : []),
            ]),
          };
          startGapBridge = true;
        }
      } else if (!older && twoPhaseGap) {
        const pending = this.pendingGap;
        const continuousWithExistingPhase1 = pending !== null
          && retained.hasMore
          && retained.items.length > 0
          && previousFirstKey !== undefined
          && retained.items[0]?.key === previousFirstKey;
        if (continuousWithExistingPhase1) {
          startGapBridge = !pending.paused && !this.isGapBridgeRunning();
        } else if (historyNeedsGapFill(page, this.state)) {
          this.cancelGapBridge();
          this.pendingGap = {
            windows: [...(pending?.windows ?? []), pending ? {
              items: [...pending.bridgedPrefix, ...this.state.items],
              hasMore: pending.hasMore,
              nextCursor: pending.nextCursor,
            } : {
              items: this.state.items,
              hasMore: this.state.hasMore,
              nextCursor: this.state.nextCursor,
            }].slice(-HISTORY_EARLIER_WINDOW_LIMIT),
            details: pending ? new Map([...pending.details, ...this.state.details]) : this.state.details,
            bridgedPrefix: [],
            nextCursor: retained.nextCursor,
            hasMore: retained.hasMore,
            fetchedPages: pending && !pending.paused ? pending.fetchedPages : 0,
            seenCursors: new Set(),
            failedAttempts: 0,
            paused: false,
            awaitingLatest: false,
          };
          startGapBridge = true;
        } else {
          this.cancelGapBridge();
          this.pendingGap = null;
          if (pending && retained.hasMore) {
            const stitched = stitchHistoryWindows(retained, pending.windows);
            retained = stitched.page;
            restoredPriorDetails = pending.details;
            if (stitched.windows.length) {
              this.pendingGap = {
                ...pending,
                windows: stitched.windows,
                bridgedPrefix: [],
                hasMore: retained.hasMore,
                nextCursor: retained.nextCursor,
                seenCursors: new Set(),
              };
              startGapBridge = !pending.paused;
            }
          }
        }
      }
      let items = retained.items;
      if (older) {
        const keys = new Set(items.map((item) => item.key));
        items = [...items, ...this.state.items.filter((item) => !keys.has(item.key))];
      }
      const previous = new Map(this.state.items.map((item) => [item.key, item]));
      const priorByKey = older && savedGapForOlder
        ? new Map(savedGapForOlder.windows.flatMap((window) => window.items).map((item) => [item.key, item]))
        : null;
      items = items.map((item) => {
        const cached = previous.get(item.key) ?? priorByKey?.get(item.key);
        if (cached === item) return item;
        return cached && JSON.stringify(cached) === JSON.stringify(item) ? cached : item;
      });
      const stableItems = items.length === this.state.items.length
        && items.every((item, index) => item === this.state.items[index]) ? this.state.items : items;
      const presentKeys = new Set(this.loadedSummaries(stableItems).map(summary => summary.key));
      for (const key of this.detailRuns.keys()) {
        if (!presentKeys.has(key)) this.detailRuns.delete(key);
      }
      let expanded = this.state.expanded;
      for (const key of this.loopPinned) {
        if (presentKeys.has(key)) continue;
        this.loopPinned.delete(key);
        if (this.expandedHolds.has(key) || !expanded.has(key)) continue;
        if (expanded === this.state.expanded) expanded = new Set(expanded);
        (expanded as Set<string>).delete(key);
      }
      const baseDetails = restoredPriorDetails
        ? this.mergePriorDetails(stableItems, restoredPriorDetails)
        : this.state.details;
      this.publish({ items: stableItems, ready: true, loading: false, expanded,
        details: this.trimCollapsedDetails(expanded, stableItems, baseDetails),
        ...(older ? {} : { stale: false, readReceipt }),
        hasMore: retained.hasMore, nextCursor: retained.nextCursor }, older ? 'older' : 'latest', undefined, gapDiagnostic);
      if (!older) this.latestReadOkStartedAtMs = readStartedAt;
      for (const summary of this.loadedSummaries(stableItems)) {
        if (this.state.expanded.has(summary.key)) void this.loadDetails(summary);
      }
      this.sendIntent();
      if (startGapBridge) {
        void this.runGapBridge(generation);
      }
      if (!older) {
        result.receipt = readReceipt;
        if (startedInvalidationEpoch === this.invalidationEpoch) {
          this.lastCommittedInvalidationEpoch = startedInvalidationEpoch;
          this.resetRefreshRetry();
          if (freshKey !== null) {
            this.lastCommittedFreshKey = freshKey;
            this.lastCommittedGeneration = generation;
          } else {
            this.clearFreshCommit();
          }
        } else {
          this.clearFreshCommit();
          this.scheduleRefresh();
        }
      }
    } catch (error) {
      if (current()) {
        this.clearFreshCommit();
        const read = older ? 'older' : 'latest';
        const unavailable = isHistoryViewUnavailable(error);
        result.failure = error;
        if (older && this.readingSection && historyViewErrorCode(error) === 'UNSUPPORTED_CAPABILITY') {
          this.publish({ loading: false, hasMore: false, olderError: error }, 'failed', historyViewFailure(read, error));
        } else if (unavailable && !keepLoaded) {
          this.downgradeUnavailable(error, read);
        } else {
          this.pageErrorOlder = older;
          if (!older && this.pendingGap && !this.gapRetryTimer && !this.isGapBridgeRunning()) {
            this.pendingGap.awaitingLatest = true;
          }
          this.publish({ loading: false, ...(unavailable ? {} : { error }) }, 'failed', historyViewFailure(read, error));
          if (older && this.pendingGap) this.scheduleGapRetry(generation, this.pendingGap);
          else if (!older && this.hasPendingInvalidation() && this.canAutoRetryLatest(error)) this.scheduleRefresh(true);
        }
      }
    }
  }

  private loadedSummaries(items: readonly HistoryViewItem<T>[] = this.state.items): HistoryWorkSummary[] {
    const summaries = historyWorkSummaries(items);
    if (!this.pendingGap) return summaries;
    const present = new Set(summaries.map((summary) => summary.key));
    return [...this.pendingGap.windows.flatMap((window) => historyWorkSummaries(window.items))
      .filter((summary) => !present.has(summary.key)), ...summaries];
  }

  private commitGapBridge(
    pending: PendingGap<T>,
    gapDiagnostic?: HistoryViewDiagnostic['gap'],
  ): void {
    const error = this.pageErrorOlder ? null : this.state.error;
    this.pageErrorOlder = false;
    const tailKeys = new Set(this.state.items.map((item) => item.key));
    const prefixItems = pending.bridgedPrefix.filter((item) => !tailKeys.has(item.key));
    const windowPage: HistoryViewPage<T> = {
      version: HISTORY_VIEW_VERSION,
      items: [...prefixItems, ...this.state.items],
      hasMore: pending.hasMore,
      nextCursor: pending.nextCursor,
    };
    const { page: stitched, windows } = stitchHistoryWindows(windowPage, pending.windows);
    this.pendingGap = windows.length ? {
      ...pending, windows, bridgedPrefix: [], hasMore: stitched.hasMore, nextCursor: stitched.nextCursor, paused: true,
    } : null;
    const latestByKey = new Map(this.state.items.map((item) => [item.key, item]));
    const priorByKey = new Map(pending.windows.flatMap((window) => window.items).map((item) => [item.key, item]));
    const items = stitched.items.map((item) => {
      const current = latestByKey.get(item.key);
      if (current) return current;
      const cached = priorByKey.get(item.key);
      if (cached === item) return item;
      return cached && JSON.stringify(cached) === JSON.stringify(item) ? cached : item;
    });
    const stableItems = items.length === this.state.items.length
      && items.every((item, index) => item === this.state.items[index]) ? this.state.items : items;
    if (stableItems === this.state.items
      && stitched.hasMore === this.state.hasMore
      && stitched.nextCursor === this.state.nextCursor) {
      this.publish({ error }, 'older', undefined, gapDiagnostic);
      return;
    }
    const mergedDetails = this.mergePriorDetails(stableItems, pending.details);
    this.publish({
      items: stableItems,
      details: this.trimCollapsedDetails(this.state.expanded, stableItems, mergedDetails),
      hasMore: stitched.hasMore,
      nextCursor: stitched.nextCursor,
      error,
    }, 'older', undefined, gapDiagnostic);
    for (const summary of historyWorkSummaries(stableItems)) {
      if (this.state.expanded.has(summary.key)) void this.loadDetails(summary);
    }
    this.sendIntent();
  }

  private async runGapBridge(generation: number): Promise<void> {
    if (this.isGapBridgeRunning() || !this.pendingGap || !this.isActive() || generation !== this.generation) return;
    this.clearGapRetryTimer();
    const bridgeGeneration = ++this.gapBridgeGeneration;
    this.gapBridgeActiveGen = bridgeGeneration;
    const isBridgeCurrent = () => this.active && this.networkAvailable
      && generation === this.generation && bridgeGeneration === this.gapBridgeGeneration
      && this.pendingGap !== null;
    const maxPages = this.transport.maxGapPages ?? Number.POSITIVE_INFINITY;
    try {
      while (isBridgeCurrent()) {
        const pending = this.pendingGap!;
        const currentWindow: HistoryViewPage<T> = {
          version: HISTORY_VIEW_VERSION,
          items: pending.bridgedPrefix.length > 0 ? [...pending.bridgedPrefix] : [...this.state.items],
          hasMore: pending.hasMore,
          nextCursor: pending.nextCursor,
        };
        if (!stitchHistoryWindows(currentWindow, pending.windows).windows.length) {
          this.commitGapBridge(
            pending,
            pending.fetchedPages > 0 ? { pages: pending.fetchedPages, capped: false, fallbackOnError: false } : undefined,
          );
          return;
        }
        if (pending.fetchedPages >= maxPages) {
          this.commitGapBridge(pending, { pages: pending.fetchedPages, capped: true, fallbackOnError: false });
          return;
        }
        const cursor = pending.nextCursor;
        if (!cursor || pending.seenCursors.has(cursor)) {
          const error = new Error('History page cursor did not advance');
          this.commitGapBridge(pending, {
            pages: pending.fetchedPages,
            capped: false,
            fallbackOnError: true,
            errorCode: historyViewErrorCode(error),
          });
          return;
        }
        let older: HistoryViewPage<T> | null | undefined;
        const fetchPromise = this.transport.page(cursor);
        this.gapBridgeFetch = { cursor, promise: fetchPromise };
        try {
          older = await fetchPromise;
        } catch (error) {
          if (this.gapBridgeFetch?.promise === fetchPromise) this.gapBridgeFetch = null;
          if (!isBridgeCurrent()) return;
          pending.failedAttempts += 1;
          const exhausted = pending.failedAttempts >= HISTORY_GAP_BRIDGE_MAX_RETRIES;
          const reason = historyViewLimit(error);
          const diag: HistoryViewDiagnostic['gap'] = {
            pages: pending.fetchedPages + 1,
            capped: false,
            fallbackOnError: exhausted,
            errorCode: historyViewErrorCode(error),
            ...(reason ? { reason } : {}),
          };
          if (exhausted) {
            this.commitGapBridge(pending, diag);
          } else {
            this.emitDiagnostic('older', this.state.items.length, undefined, diag);
            this.scheduleGapRetry(generation, pending);
          }
          return;
        }
        if (this.gapBridgeFetch?.promise === fetchPromise) this.gapBridgeFetch = null;
        if (!isBridgeCurrent()) return;
        if (!older) {
          const error = new Error('History page is unavailable while filling a gap');
          pending.failedAttempts += 1;
          const exhausted = pending.failedAttempts >= HISTORY_GAP_BRIDGE_MAX_RETRIES;
          const diag: HistoryViewDiagnostic['gap'] = {
            pages: pending.fetchedPages + 1,
            capped: false,
            fallbackOnError: exhausted,
            errorCode: historyViewErrorCode(error),
          };
          if (exhausted) {
            this.commitGapBridge(pending, diag);
          } else {
            this.emitDiagnostic('older', this.state.items.length, undefined, diag);
            this.scheduleGapRetry(generation, pending);
          }
          return;
        }
        pending.seenCursors.add(cursor);
        pending.fetchedPages += 1;
        pending.failedAttempts = 0;
        const covered = stitchHistoryWindows(older, pending.windows);
        older = covered.windows.length ? covered.page : older;
        const existingKeys = new Set([
          ...pending.bridgedPrefix.map((item) => item.key),
          ...this.state.items.map((item) => item.key),
        ]);
        pending.bridgedPrefix = [
          ...older.items.filter((item) => !existingKeys.has(item.key)),
          ...pending.bridgedPrefix,
        ];
        pending.hasMore = older.hasMore;
        pending.nextCursor = older.nextCursor;
      }
    } finally {
      if (this.gapBridgeActiveGen === bridgeGeneration) {
        this.gapBridgeActiveGen = 0;
      }
    }
  }

  setExpanded(key: string, expanded: boolean): void {
    if (!expanded) {
      this.collapseDetails([key]);
      return;
    }
    if (this.state.expanded.has(key)) return;
    this.publish({ expanded: new Set(this.state.expanded).add(key) });
    this.sendIntent();
    const summary = this.loadedSummaries().find((value) => value.key === key);
    if (summary) void this.loadDetails(summary);
  }

  private collapseDetails(keys: readonly string[]): void {
    const collapsed = keys.filter(key => this.state.expanded.has(key));
    if (!collapsed.length) return;

    const next = new Set(this.state.expanded);
    for (const key of collapsed) {
      next.delete(key);
      this.detailRuns.delete(key);
      this.loopPinned.delete(key);
    }
    const trimmed = this.trimCollapsedDetails(next);
    let settled: Map<string, HistoryWorkDetailState<T>> | undefined;
    for (const key of collapsed) {
      const detail = trimmed.get(key);
      if (detail?.loading) {
        (settled ??= new Map(trimmed)).set(key, { ...detail, loading: false });
      }
    }
    this.publish({ expanded: next, details: settled ?? trimmed });
    this.sendIntent();
  }

  private trimCollapsedDetails(
    expanded: ReadonlySet<string>,
    items = this.state.items,
    baseDetails: ReadonlyMap<string, HistoryWorkDetailState<T>> = this.state.details,
  ) {
    if (!this.networkAvailable) return baseDetails;
    const details = new Map(baseDetails);
    const summaries = historyWorkSummaries(items);
    const present = new Set(this.loadedSummaries(items).map(row => row.key));
    const running = new Set(summaries.filter(row => row.isStreaming).map(row => row.key));
    const maxCollapsedChars = this.transport.maxCollapsedDetailChars ?? 32 * 1024 * 1024;
    let retained = 0;
    for (const [key, detail] of [...details].reverse()) {
      if (!present.has(key)) { details.delete(key); continue; }
      if (expanded.has(key) || running.has(key) || (detail.loading && this.detailRuns.has(key))) continue;
      const size = detailCharacters(detail.messages);
      if (size >= 1024 * 1024 || retained + size > maxCollapsedChars) details.delete(key);
      else retained += size;
    }
    return details.size === baseDetails.size ? baseDetails : details;
  }

  retainExpanded(keys: readonly string[]): () => void {
    for (const key of keys) {
      this.expandedHolds.set(key, (this.expandedHolds.get(key) ?? 0) + 1);
      this.setExpanded(key, true);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const collapsed: string[] = [];
      for (const key of keys) {
        const holds = (this.expandedHolds.get(key) ?? 1) - 1;
        if (holds > 0) {
          this.expandedHolds.set(key, holds);
          continue;
        }
        this.expandedHolds.delete(key);
        collapsed.push(key);
      }
      this.collapseDetails(this.guardReleaseLoop(collapsed, keys));
    };
  }

  private guardReleaseLoop(keys: readonly string[], retainedWith: readonly string[]): string[] {
    if (!keys.length) return [];
    this.loopReleaseTimer ??= setTimeout(() => {
      this.loopReleaseTimer = null;
      this.loopReleases.clear();
    }, 0);
    const released: string[] = [];
    for (const key of keys) {
      const releases = (this.loopReleases.get(key) ?? 0) + 1;
      this.loopReleases.set(key, releases);
      if (releases <= EXPANSION_LOOP_RELEASES) {
        this.loopPinned.delete(key);
        released.push(key);
        continue;
      }
      if (this.loopPinned.has(key)) continue;
      this.loopPinned.add(key);
      this.reportExpansionLoop(key, retainedWith, releases);
    }
    return released;
  }

  private reportExpansionLoop(key: string, retainedWith: readonly string[], releases: number): void {
    if (!this.transport.expansionLoop) return;
    try {
      const summaries = historyWorkSummaries(this.state.items);
      const owner = summaries.find((summary) => summary.preview?.key === key);
      const summary = owner?.preview ?? summaries.find((summary) => summary.key === key);
      const detail = this.state.details.get(key);
      this.transport.expansionLoop({
        key, retainedWith: [...retainedWith], releases,
        itemCount: this.state.items.length, expandedCount: this.state.expanded.size,
        ...(summary ? { range: {
          preview: !!owner, isStreaming: summary.isStreaming, revision: historyDetailRevision(summary),
          firstMessageId: summary.firstMessageId, lastMessageId: summary.lastMessageId,
          messageCount: summary.messageCount, hasLines: !!summary.lines,
          ...(owner ? { fullExpanded: this.state.expanded.has(owner.key) } : {}),
        } } : {}),
        ...(detail ? { detail: {
          revision: detail.revision, loading: detail.loading, complete: detail.complete,
          failed: detail.error != null, messageCount: detail.messages.length,
        } } : {}),
      });
    } catch { }
  }

  private sendIntent(): void {
    if (!this.networkAvailable) return;
    const generation = this.generation;
    const version = ++this.intentVersion;
    this.intentQueue.tail = this.intentQueue.tail.catch(() => undefined).then(async () => {
      if (version !== this.intentVersion || generation !== this.generation || !this.networkAvailable) return;
      const summaries = this.active ? historyWorkSummaries(this.state.items).filter((item) => this.state.expanded.has(item.key)) : [];
      await this.transport.expanded(summaries.map(workReference));
    }).catch(() => {
      if (this.active && version === this.intentVersion && generation === this.generation) this.invalidate();
    });
  }

  async loadDetails(summary: HistoryWorkSummary, options?: { allowCollapsed?: boolean }): Promise<void> {
    const allowCollapsed = options?.allowCollapsed === true;
    if (!this.isActive() || (!allowCollapsed && !this.state.expanded.has(summary.key))) return;
    const inFlight = this.detailRuns.get(summary.key);
    if (inFlight) return inFlight.promise;
    const existing = this.state.details.get(summary.key);
    const revision = historyDetailRevision(summary);
    if (existing?.complete && existing.revision === revision) return;
    const token = { promise: Promise.resolve() };
    const generation = this.generation;
    this.detailRuns.set(summary.key, token);
    const current = () => this.active && generation === this.generation
      && this.detailRuns.get(summary.key) === token
      && (allowCollapsed || this.state.expanded.has(summary.key));
    let collected: T[] = [];
    const update = (patch: Partial<HistoryWorkDetailState<T>>) => {
      const completed = this.state.details.get(summary.key);
      if (completed?.complete && completed.revision === revision && !patch.complete) return;
      const details = new Map(this.state.details);
      const settled = patch.complete === true;
      const deferFirstBody = !!summary.preview && !summary.lines;
      const messages = !settled && (existing?.messages?.length || deferFirstBody) ? (existing?.messages ?? [])
        : collected.length ? collected : (existing?.messages ?? []);
      details.set(summary.key, { messages, revision,
        lastMessageId: summary.lastMessageId, loading: true, complete: false, error: null, ...patch });
      this.publish({ details }, settled ? 'details' : undefined);
    };
    update({});
    token.promise = (async () => {
      try {
        await readHistoryWorkDetails({
          readPage: (cursor) => this.transport.details(workReference(summary), cursor ?? undefined),
          isCurrent: current,
          onPage: (rows) => {
            const incoming = new Set(rows.map((row) => row.clientId));
            collected = [...collected.filter((row) => !incoming.has(row.clientId)), ...rows];
            update({});
          },
        });
        if (current()) update({ loading: false, complete: true });
      } catch (error) {
        if (current()) update({ loading: false, error });
      } finally {
        if (this.detailRuns.get(summary.key) === token) {
          const stillCurrent = current();
          this.detailRuns.delete(summary.key);
          const latest = this.loadedSummaries().find((item) => item.key === summary.key);
          if (stillCurrent && latest && historyDetailRevision(latest) !== revision) await this.loadDetails(latest);
        }
      }
    })();
    return token.promise;
  }

  async openReadingWindow(
    before: string,
    matches: (row: T) => boolean,
    isCurrent: () => boolean,
    legacyForwardOnly?: true,
  ): Promise<HistoryViewController<T> | null> {
    const generation = this.generation;
    if (!this.isActive() || !isCurrent()) return null;
    const page = await this.transport.page(before);
    if (!this.isActive() || generation !== this.generation || !isCurrent()) return null;
    if (!historyViewLeaves(page.items).some(item => item.type === 'messages' && item.messages.some(matches))) return null;
    const section = this.createReadingSection();
    section.publish({ items: page.items, hasMore: page.hasMore, nextCursor: page.nextCursor, ready: true,
      ...(legacyForwardOnly ? { legacyForwardOnly } : {}) });
    return section;
  }

  async openReadingWindowFrom(
    opts: HistoryViewAfterOptions, matches: (row: T) => boolean, isCurrent: () => boolean,
    targetTime?: () => Promise<number | undefined>,
  ): Promise<{ section: HistoryViewController<T>; reachedStoredEnd: boolean } | null> {
    const generation = this.generation;
    const current = () => this.isActive() && generation === this.generation && isCurrent();
    if (!current()) return null;
    if (!this.transport.pageAfter) throw new Error('[CHANNEL_NOT_ALLOWED] Forward history view is unavailable');
    const page = await this.transport.pageAfter(opts);
    if (!current()) return null;
    assertForwardHistoryPage(page);
    const section = this.createReadingSection();
    section.publish({ items: page.items, hasMore: page.hasMoreOlder, nextCursor: page.prevCursor,
      ready: true, hasMoreNewer: page.hasMoreNewer, nextNewerCursor: page.nextNewerCursor });
    if (historyViewLeaves(page.items).some((item) => item.type === 'messages' && item.messages.some(matches))) {
      return { section, reachedStoredEnd: page.reachedStoredEnd };
    }
    const time = await targetTime?.();
    for (const summary of historyWorkSummaries(page.items)) {
      if (!current()) break;
      if (time !== undefined && (time < summary.startedAtMs || time > summary.endedAtMs)) continue;
      await section.loadDetails(summary, { allowCollapsed: true });
      const detail = section.state.details.get(summary.key);
      if (current() && detail?.messages.some(matches)) {
        section.setExpanded(summary.key, true);
        return { section, reachedStoredEnd: page.reachedStoredEnd };
      }
    }
    section.setActive(false);
    return null;
  }

  loadNewer(isCurrent: () => boolean = () => true): Promise<'extended' | 'history-end' | 'noop'> {
    if (this.newerPromise) return this.newerPromise;
    const cursor = this.state.nextNewerCursor;
    const pageAfter = this.transport.pageAfter;
    if (!this.isActive() || !this.state.hasMoreNewer || !cursor || !pageAfter) return Promise.resolve('noop');
    const generation = this.generation;
    const active = () => this.isActive() && generation === this.generation;
    const current = () => active() && isCurrent();
    const promise = Promise.resolve().then(async () => {
      if (!current()) return 'noop';
      this.publish({ loadingNewer: true, newerError: null });
      let anchorId = cursor;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const page = await pageAfter({ anchorId, anchorKind: 'id', inclusive: false, lazyDetails: true });
          if (!current()) return 'noop';
          assertForwardHistoryPage(page);
          const next = page.nextNewerCursor;
          if (next && (next === anchorId || this.seenNewerCursors.has(next))) {
            throw new Error('Forward history cursor did not advance');
          }
          this.seenNewerCursors.add(anchorId);
          const keys = new Set(this.state.items.map((item) => item.key));
          const ids = new Set(this.state.items.flatMap(historyItemIds));
          const appended = page.items.filter((item) => {
            const itemIds = historyItemIds(item);
            if (keys.has(item.key) || itemIds.some((id) => ids.has(id))) return false;
            keys.add(item.key);
            itemIds.forEach((id) => ids.add(id));
            return true;
          });
          this.publish({
            ...(appended.length ? { items: [...this.state.items, ...appended] } : {}),
            hasMoreNewer: page.hasMoreNewer,
            nextNewerCursor: page.hasMoreNewer ? next : null,
          });
          if (!page.hasMoreNewer) return 'history-end';
          if (appended.length) return 'extended';
          anchorId = next!;
        }
        return 'extended';
      } catch (error) {
        if (current()) this.publish({ newerError: error });
        return 'noop';
      } finally {
        if (active()) this.publish({ loadingNewer: false });
      }
    });
    this.newerPromise = promise;
    void promise.then(() => { if (this.newerPromise === promise) this.newerPromise = null; });
    return promise;
  }

  setReconnectPending(): void {
    this.publish({ reconnectPending: true });
  }

  absorbSection(section: HistoryViewController<T>, matches?: (row: T) => boolean): boolean {
    if (this.pendingGap || this.state.stale || !section.state.items.length || !section.isActive()) return false;
    const tailItems = this.state.items;
    const tailFirst = tailItems[0];
    let items = section.state.items;
    if (tailFirst) {
      const overlap = items.findIndex((item) => sameHistoryItemStart(tailFirst, item));
      const containedAt = overlap < 0 ? tailItems.findIndex((item) => sameHistoryItemStart(items[0], item)) : 0;
      if (containedAt < 0) return false;
      const sectionLast = lastHistoryItemId(historyViewLeaves(items).at(-1));
      const sectionEnd = historyViewEndMs(section.state);
      if (sectionEnd > historyViewEndMs(this.state)) return false;
      const tailIds = new Set(tailItems.slice(containedAt).flatMap(historyItemIds));
      if (sectionLast && !tailIds.has(sectionLast)) {
        const last = historyViewLeaves(tailItems).at(-1);
        const timestamp = last?.type === 'messages' ? Date.parse(last.messages.at(-1)?.createdAt ?? '') : Number.NaN;
        if (!(timestamp > sectionEnd)) return false;
      }
      const prefix = items.slice(0, Math.max(0, overlap));
      const keys = new Set(tailItems.map((item) => item.key));
      if (prefix.some((item) => keys.has(item.key) || historyItemIds(item).some((id) => tailIds.has(id)))) return false;
      items = prefix.length ? [...prefix, ...tailItems] : tailItems;
    } else if (section.state.hasMoreNewer !== false) return false;
    const details = new Map(this.state.details);
    const expanded = new Set(this.state.expanded);
    const sectionRevisions = new Map(historyWorkSummaries(section.state.items).map((summary) => [summary.key, historyDetailRevision(summary)]));
    const summaries = historyWorkSummaries(items);
    for (const summary of summaries) {
      const revision = historyDetailRevision(summary);
      const previous = section.state.details.get(summary.key);
      if (previous && previous.revision === revision) {
        if (details.get(summary.key)?.revision !== revision || previous.complete) {
          details.set(summary.key, { ...previous, loading: false });
        }
      }
      if (section.state.expanded.has(summary.key) && sectionRevisions.get(summary.key) === revision) expanded.add(summary.key);
    }
    if (matches && !historyViewLeaves(items).some((item) => item.type === 'messages' && item.messages.some(matches))
      && !summaries.some((summary) => {
        const detail = details.get(summary.key);
        return detail?.revision === historyDetailRevision(summary) && detail.messages.some(matches);
      })) return false;
    const extendsOlder = items !== tailItems;
    const supersedesOlder = extendsOlder && this.pageOlder && this.state.loading;
    if (supersedesOlder) {
      this.olderGeneration++;
      this.pagePromise = null;
    }
    this.publish({ items, details, expanded, ready: true,
      ...(extendsOlder ? { hasMore: section.state.hasMore || !!(section.state.olderError && section.state.nextCursor),
        nextCursor: section.state.nextCursor } : {}),
      ...(supersedesOlder ? { loading: false } : {}) }, 'older');
    for (const summary of historyWorkSummaries(items)) {
      if (expanded.has(summary.key)) void this.loadDetails(summary);
    }
    this.sendIntent();
    if (!tailFirst) void this.refresh();
    return true;
  }

  private createReadingSection(): HistoryViewController<T> {
    return new HistoryViewController<T>({
      page: before => this.transport.page(before),
      pageAfter: this.transport.pageAfter,
      details: (ref, after) => this.transport.details(ref, after),
      expanded: async () => {},
      refreshOnResume: false,
    }, undefined, true);
  }

  async appendFollowingPage(before: string, isCurrent: () => boolean, continuation?: LegacyHistoryContinuation): Promise<boolean> {
    const generation = this.generation;
    if (!this.isActive() || !isCurrent()) return false;
    const page = await this.transport.page(before);
    if (!this.isActive() || generation !== this.generation || !isCurrent()) return false;
    const previous = this.state.items;
    if (this.state.legacyForwardOnly && continuation) {
      const incomingStarts = new Map(page.items.map((item, index) => [firstStoredHistoryItemId(item), index]));
      const start = previous.findIndex((item) => {
        const id = firstStoredHistoryItemId(item);
        return id !== undefined && incomingStarts.has(id);
      });
      if (start < 0 || lastHistoryItemId(historyViewLeaves(previous).at(-1)) !== continuation.anchorId) return false;
      const incoming = page.items.slice(incomingStarts.get(firstStoredHistoryItemId(previous[start]))!);
      if (!isCoveredLegacyAnchor(incoming, continuation)) return false;
      const prefix = previous.slice(0, start);
      const incomingIds = new Set(incoming.flatMap(historyItemIds));
      const incomingKeys = new Set(incoming.map((item) => item.key));
      if (prefix.some((item) => incomingKeys.has(item.key) || historyItemIds(item).some((id) => incomingIds.has(id)))) return false;
      const items = [...prefix, ...incoming];
      this.publish({ items, details: this.trimCollapsedDetails(this.state.expanded, items) });
      return true;
    }
    const start = previous.findIndex(item => item.key === page.items[0]?.key);
    if (start < 0) return false;
    const overlap = previous.slice(start);
    if (overlap.length >= page.items.length || !overlap.every((item, index) => {
      const next = page.items[index];
      if (item.key !== next.key || item.type !== next.type) return false;
      if (item.type === 'work') return next.type === 'work' && isSameWorkRange(item.summary, next.summary);
      return next.type === 'messages' && item.messages.length === next.messages.length
        && item.messages.every((row, i) => row.id === next.messages[i].id);
    })) return false;
    this.publish({ items: [...previous.slice(0, start), ...page.items] });
    for (const summary of historyWorkSummaries(page.items)) {
      if (this.state.expanded.has(summary.key)) void this.loadDetails(summary);
    }
    return true;
  }

  async locate(clientId: string, createdAt: string, isCurrent?: () => boolean): Promise<T | null> {
    if (!isCurrent) return this.locateInSection(clientId, createdAt, () => true);
    if (this.pagePromise) await this.pagePromise;
    if (!isCurrent() || !this.isActive() || this.isBridgingGap()) return null;
    const start = this.state;
    const current = () => this.state === start && this.isActive() && isCurrent();
    const section = this.createReadingSection();
    section.publish({ items: start.items, details: start.details, hasMore: start.hasMore,
      nextCursor: start.nextCursor, ready: start.ready });
    const found = await section.locateInSection(clientId, createdAt, current);
    if (!current() || !found) return null;
    const { items, details, hasMore, nextCursor } = section.state;
    const { page, windows } = stitchHistoryWindows(
      { version: HISTORY_VIEW_VERSION, items: [...items], hasMore, nextCursor }, this.pendingGap?.windows ?? []);
    this.pendingGap = this.pendingGap && windows.length
      ? { ...this.pendingGap, windows, bridgedPrefix: [], hasMore: page.hasMore, nextCursor: page.nextCursor } : null;
    this.publish({ items: page.items, details, hasMore: page.hasMore, nextCursor: page.nextCursor }, 'older');
    return found;
  }

  private async locateInSection(clientId: string, createdAt: string, isCurrent: () => boolean): Promise<T | null> {
    const generation = this.generation;
    const targetMs = Date.parse(createdAt);
    const tried = new Set<string>();
    while (this.active && generation === this.generation && isCurrent()) {
      for (const item of historyViewLeaves(this.state.items)) {
        if (item.type === 'messages') {
          const found = item.messages.find((row) => row.clientId === clientId);
          if (found) return found;
        }
        const summary = item.type === 'work' ? item.summary : item.deferred;
        if (summary && !tried.has(summary.key) && targetMs >= summary.startedAtMs && targetMs <= summary.endedAtMs) {
          tried.add(summary.key);
          const revision = historyDetailRevision(summary);
          const current = () => this.active && generation === this.generation && isCurrent()
            && historyWorkSummaries(this.state.items).some((value) => value.key === summary.key && historyDetailRevision(value) === revision
              && value.firstMessageId === summary.firstMessageId && value.lastMessageId === summary.lastMessageId);
          const cached = this.state.details.get(summary.key);
          let messages = cached?.complete && cached.revision === revision ? [...cached.messages] : [];
          if (!messages.length && this.networkAvailable) {
            try {
              await readHistoryWorkDetails({
                readPage: (cursor) => this.transport.details(workReference(summary), cursor ?? undefined),
                isCurrent: current,
                onPage: (rows) => { messages.push(...rows); },
              });
            } catch (error) {
              if (!current()) return null;
              throw error;
            }
            if (!current()) return null;
            const details = new Map(this.state.details);
            details.set(summary.key, { messages, revision, lastMessageId: summary.lastMessageId,
              loading: false, complete: true, error: null });
            this.publish({ details });
          }
          if (!current()) return null;
          const found = messages.find((row) => row.clientId === clientId);
          if (found) return found;
        }
      }
      if (!this.networkAvailable || !this.state.hasMore) return null;
      await this.refresh(true);
      if (this.state.error) throw this.state.error;
    }
    return null;
  }

  setActive(active: boolean): void {
    if (active === this.active) {
      if (active && !this.state.ready && this.transport.refreshOnResume !== false) void this.refresh();
      return;
    }
    this.clearRefreshTimer();
    this.active = active;
    this.generation++;
    this.pageFreshKey = null;
    this.clearFreshCommit();
    this.resetRefreshRetry();
    this.cancelGapBridge();
    if (active) this.resumePausedGap(true);
    else {
      this.cacheGeneration++;
      this.clearLoopReleaseTimer();
    }
    this.detailRuns.clear();
    this.newerPromise = null;
    this.publish({ loading: false, ...(this.state.loadingNewer ? { loadingNewer: false } : {}), ...(active ? {} : { stale: this.state.ready }) });
    this.sendIntent();
    if (active && this.transport.refreshOnResume !== false) void this.refresh();
  }
  reset(options?: { keepRetained: boolean }): void {
    this.generation++;
    this.cacheGeneration++;
    this.pageFreshKey = null;
    this.clearFreshCommit();
    this.resetRefreshRetry();
    this.clearRefreshTimer();
    this.clearLoopReleaseTimer();
    this.cancelGapBridge();
    this.pendingGap = null;
    this.detailRuns.clear();
    this.loopPinned.clear();
    this.newerPromise = null;
    this.seenNewerCursors.clear();
    for (const listener of this.resetListeners) listener();
    this.publish({ items: [], details: new Map(), expanded: new Set(), ready: false,
      nextCursor: null, hasMore: false, loading: false, error: null, stale: false, readReceipt: undefined,
      retained: options?.keepRetained ? this.state.retained : undefined,
      ...(this.state.hasMoreNewer !== undefined ? { hasMoreNewer: false, nextNewerCursor: null,
        loadingNewer: false, newerError: null, reconnectPending: false } : {}) }, 'reset');
    this.sendIntent();
    if (this.active) void this.refresh();
  }
}
