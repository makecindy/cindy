import {
  nextHistoryCacheReceipt, type HistoryCacheReceipt,
  readHistoryWorkDetails, readContinuousHistoryPage, retainHistoryViewPrefix, isHistoryViewUnavailable, historyWorkSummaries, historyViewLeaves, type HistoryDetailPage, type HistoryMessageSource,
  type HistoryViewItem, type HistoryViewPage, type HistoryWorkPatch, type HistoryWorkReference, type HistoryWorkSummary,
} from './historyView.js';

export interface HistoryWorkDetailState<T extends HistoryMessageSource> {
  messages: readonly T[];
  revision: string;
  lastMessageId: string;
  loading: boolean;
  complete: boolean;
  error: unknown | null;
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
  /**
   * The latest page may be behind rows the raw store already received: it came from
   * disk, or was read before the view went inactive/offline. Cleared by a latest-page read.
   */
  stale?: boolean;
  /** Controller-local start of the latest page read, also retained in its disk cache. */
  readReceipt?: HistoryCacheReceipt;
}

export interface HistoryViewTransport<T extends HistoryMessageSource> {
  /** False when the owning screen already coordinates focus/reconnect snapshots. */
  refreshOnResume?: boolean;
  page(before?: string): Promise<HistoryViewPage<T>>;
  details(ref: HistoryWorkReference, after?: string): Promise<HistoryDetailPage<T>>;
  /** Full replacement of this view's intent; empty releases detail streaming. */
  expanded(refs: readonly HistoryWorkReference[]): Promise<void>;
  /** Local diagnostics only: counts and lifecycle, never message bodies. */
  diagnostic?(event: HistoryViewDiagnostic): void;
  /** A mounted surface kept releasing and re-retaining a range; ids and counts only. */
  expansionLoop?(event: HistoryViewExpansionLoop): void;
  /** Exact empty response accepted by this controller, never proof of DOM display.
   * Details report only a terminal empty page after the whole range commits.
   * Observers must be synchronous; exceptions cannot affect reading state. */
  emptyResultAccepted?(page: HistoryViewPage<T> | HistoryDetailPage<T>): void;
}

/**
 * A render feedback loop: retaining a range changed the display so its surface
 * unmounted (releasing it), which changed the display back and remounted it.
 * The controller keeps the range retained to break the loop; this records why.
 */
export interface HistoryViewExpansionLoop {
  key: string;
  /** All keys the looping surface retained together. */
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
    /** For a preview key: the enclosing range's state. */
    fullExpanded?: boolean;
  };
  detail?: { revision: string; loading: boolean; complete: boolean; failed: boolean; messageCount: number };
}

/** Releases of one range within one synchronous update before the guard keeps it retained. */
const EXPANSION_LOOP_RELEASES = 3;

export interface HistoryViewDiagnostic {
  source: 'cache' | 'latest' | 'older' | 'details' | 'fallback' | 'reset' | 'failed';
  previousItemCount: number;
  itemCount: number;
  messageCount: number;
  detailMessageCount: number;
  ready: boolean;
  stale: boolean;
  /**
   * 只在 source='failed' 时出现:哪一种分页读取失败,以及错误码(`[CODE]` 前缀,缺省 UNKNOWN)。
   * 只带枚举,不带错误正文 —— 正文可能含路径或对端返回内容。
   */
  failure?: { read: 'latest' | 'older'; code: string };
}

/**
 * 诊断只取 `[CODE] …` 前缀里的错误码;其它形状一律记 UNKNOWN。
 * Desktop 的读取经 `ipcRenderer.invoke`,失败消息带 Electron 包装:
 * `Error invoking remote method '<channel>': Error: [CODE] …`,同样只取其中的错误码。
 */
export function historyViewErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /^(?:Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?)?\[([A-Z][A-Z0-9_]{0,63})\]/
    .exec(message)?.[1] ?? 'UNKNOWN';
}

/** Display-only artifact paths and live tool inputs are not read-request inputs. */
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

// Keep small collapsed ranges warm, but never serialize large bodies just to
// measure them. Count every string field (including tool input), with cycle safety.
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

/**
 * Shared reading state for native and desktop controllers. Raw message stores never
 * receive synthetic rows or a false promise that deferred source ranges are loaded.
 */
export class HistoryViewController<T extends HistoryMessageSource> {
  private state: HistoryViewSnapshot<T> = {
    items: [], details: new Map(), expanded: new Set(), nextCursor: null,
    hasMore: false, loading: false, ready: false, error: null,
  };
  private listeners = new Set<() => void>();
  private generation = 0;
  // Transport changes invalidate remote reads, not local disk restoration.
  private cacheGeneration = 0;
  private detailRuns = new Map<string, { promise: Promise<void> }>();
  private expandedHolds = new Map<string, number>();
  // Release counts within the current synchronous update (cleared on the next task), and
  // ranges kept retained after a loop. See `guardReleaseLoop`.
  private loopReleases = new Map<string, number>();
  private loopReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  private loopPinned = new Set<string>();
  private active = true;
  private networkAvailable = true;
  private pagePromise: Promise<void> | null = null;
  private pageOlder = false;
  private pageGeneration = 0;
  private intentVersion = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private latestReadStartedAtMs = 0;
  private latestReadOkStartedAtMs = 0;

  constructor(
    private readonly transport: HistoryViewTransport<T>,
    // A replacement controller can inherit the same ordering without waiting
    // for the old source's page/detail requests.
    private readonly intentQueue = { tail: Promise.resolve() as Promise<void> },
  ) {}
  isActive = (): boolean => this.active && this.networkAvailable;
  /** Inactive views can reload on return; offline/fallback views cannot. */
  canReloadDetails = (): boolean => this.networkAvailable && this.state.ready && !this.state.error;
  /** Offline reading retains the view, but never sends page/detail/interest requests. */
  setNetworkAvailable(available: boolean): void {
    if (this.networkAvailable === available) return;
    this.networkAvailable = available;
    this.generation++;
    this.detailRuns.clear();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.publish({ loading: false, ...(available ? {} : { stale: this.state.ready }),
      details: new Map([...this.state.details].map(([key, detail]) =>
        [key, detail.loading ? { ...detail, loading: false } : detail])) });
    if (available && this.active && this.transport.refreshOnResume !== false) void this.refresh();
  }
  getSnapshot = (): HistoryViewSnapshot<T> => this.state;
  /** Pagination feedback only; background validation must not disturb the reading viewport. */
  isLoadingOlder = (): boolean => this.state.loading && this.pageOlder;
  /**
   * Wall-clock start of the most recent latest-page read (0 before the first). A caller
   * holding the time a change notice arrived can tell whether a read already covers it,
   * instead of forcing one more page read per notice.
   */
  latestReadStartedAt = (): number => this.latestReadStartedAtMs;
  /**
   * Start time of the most recent latest-page read that completed and was applied (0 before
   * the first). A failed or superseded read never advances it, so "covered by a read" can
   * be certified without trusting an error-cleared snapshot.
   */
  latestReadOkStartedAt = (): number => this.latestReadOkStartedAtMs;
  /** True while a latest-page read is in flight; older-page reads do not count. */
  isReadingLatest = (): boolean => this.pagePromise !== null && !this.pageOlder;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private publish(
    patch: Partial<HistoryViewSnapshot<T>>,
    source?: HistoryViewDiagnostic['source'],
    failure?: HistoryViewDiagnostic['failure'],
  ): void {
    const previousItemCount = this.state.items.length;
    this.state = { ...this.state, ...patch };
    if (source && this.transport.diagnostic) {
      try {
        this.transport.diagnostic({ source, previousItemCount, itemCount: this.state.items.length,
          messageCount: historyViewLeaves(this.state.items).reduce((count, item) =>
            count + (item.type === 'messages' ? item.messages.length : 0), 0),
          detailMessageCount: [...this.state.details.values()].reduce((count, detail) => count + detail.messages.length, 0),
          ready: this.state.ready, stale: this.state.stale === true,
          ...(failure ? { failure } : {}) });
      } catch { /* Diagnostics must not interrupt cache restoration or remote reads. */ }
    }
    for (const listener of this.listeners) listener();
  }

  private observeEmptyResult(page: HistoryViewPage<T> | HistoryDetailPage<T> | undefined): void {
    if (!page) return;
    try { this.transport.emptyResultAccepted?.(page); }
    catch { /* Observation must not alter an already accepted read. */ }
  }

  /** Optimistic local display only. A fresh response or reset always wins over disk IO. */
  async restoreCachedView(read: () => Promise<HistoryViewSnapshot<T> | null>): Promise<void> {
    if (this.state.ready || isHistoryViewUnavailable(this.state.error)) return;
    const generation = this.cacheGeneration;
    const cached = await read().catch(() => null);
    if (!cached || this.state.ready || isHistoryViewUnavailable(this.state.error) || generation !== this.cacheGeneration) return;
    this.publish({ ...cached, loading: this.state.loading, error: this.state.error, stale: true }, 'cache');
  }

  /**
   * Update a detached retained view with a newer prefetched snapshot in place so
   * reopening does not drop back to an empty controller and wait for disk IO.
   */
  applyPrefetchedSnapshot(snapshot: HistoryViewSnapshot<T>): void {
    if (this.active || !snapshot.ready || isHistoryViewUnavailable(this.state.error)) return;
    this.cacheGeneration++;
    const previous = new Map(this.state.items.map((item) => [item.key, item]));
    const items = snapshot.items.map((item) => {
      const cached = previous.get(item.key);
      return cached && JSON.stringify(cached) === JSON.stringify(item) ? cached : item;
    });
    const stableItems = items.length === this.state.items.length
      && items.every((item, index) => item === this.state.items[index]) ? this.state.items : items;
    const presentKeys = new Set(historyWorkSummaries(stableItems).map((summary) => summary.key));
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

  refresh(older = false, fresh = false): Promise<void> {
    // Keep the existing raw fallback until an explicit reset; a later latest
    // page must not re-enable projection after an oversized older-page read.
    if (/UNSUPPORTED_CAPABILITY/.test(String(this.state.error))) return Promise.resolve();
    if (this.pagePromise) {
      // Subscription recovery must read after its ACK, not reuse a pre-ACK page.
      // Reuse the same wait queue and preserve expansion; no parallel read is needed.
      // A caller after reset/reactivation must await its own generation's read,
      // even when the invalidated request happened to have the same direction.
      if (!fresh && older === this.pageOlder && this.pageGeneration === this.generation) return this.pagePromise;
      const generation = this.generation;
      return this.pagePromise.then(() => {
        if (this.isActive() && generation === this.generation && (fresh || !this.state.error)) return this.refresh(older);
      });
    }
    this.pageOlder = older;
    this.pageGeneration = this.generation;
    const promise = this.readPage(older);
    this.pagePromise = promise;
    void promise.finally(() => { if (this.pagePromise === promise) this.pagePromise = null; });
    return promise;
  }

  /** Coalesce activity notices; full assistant streaming continues on its existing path. */
  invalidate(): void {
    if (!this.isActive() || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.pagePromise) {
        void this.pagePromise.then(() => this.invalidate());
      } else void this.refresh();
    }, 500);
  }

  /**
   * Replace one running top-level work item in place. Anything this controller cannot
   * prove to be the Host's base (a read in flight, a missing or reshaped item, another
   * revision) falls back to the ordinary page refresh the notice used to trigger.
   */
  applyWorkPatch(patch: HistoryWorkPatch): void {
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
    for (const summary of historyWorkSummaries([patch.item])) {
      if (this.state.expanded.has(summary.key)) void this.loadDetails(summary);
    }
  }

  private async readPage(older: boolean): Promise<void> {
    if (!this.isActive() || this.state.loading || (older && !this.state.hasMore)) return;
    const generation = this.generation;
    const before = older ? this.state.nextCursor ?? undefined : undefined;
    const readReceipt = nextHistoryCacheReceipt();
    const readStartedAt = Date.now();
    if (!older) this.latestReadStartedAtMs = readStartedAt;
    this.publish({ loading: true, error: null });
    try {
      const page = await this.transport.page(before);
      if (page == null) throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
      if (!this.active || generation !== this.generation) return;
      // At most one exact empty result is retained, independent of page count.
      let emptyResult = page.items.length === 0 ? page : undefined;
      const continuous = older ? page : await readContinuousHistoryPage(page, this.state,
        async (cursor) => {
          const result = await this.transport.page(cursor);
          if (result?.items.length === 0) emptyResult = result;
          return result;
        }, () => this.active && generation === this.generation);
      if (!continuous) return;
      const retained = older ? continuous : retainHistoryViewPrefix(continuous, this.state);
      let items = retained.items;
      if (older) {
        const keys = new Set(items.map((item) => item.key));
        items = [...items, ...this.state.items.filter((item) => !keys.has(item.key))];
      }
      // A background validation of the same page must not replace rendering
      // identities. Applies to both Mobile and Desktop history consumers.
      const previous = new Map(this.state.items.map((item) => [item.key, item]));
      items = items.map((item) => {
        const cached = previous.get(item.key);
        // Retained pages already share the view's references. Only compare the
        // bodies of items returned as new objects.
        if (cached === item) return item;
        return cached && JSON.stringify(cached) === JSON.stringify(item) ? cached : item;
      });
      const stableItems = items.length === this.state.items.length
        && items.every((item, index) => item === this.state.items[index]) ? this.state.items : items;
      const presentKeys = new Set(historyWorkSummaries(stableItems).map(summary => summary.key));
      // Evicting an obsolete range must also invalidate its pending read, or a
      // late reply can resurrect an unreachable detail body.
      for (const key of this.detailRuns.keys()) {
        if (!presentKeys.has(key)) this.detailRuns.delete(key);
      }
      // A range kept retained by the loop guard is released once it leaves the page
      // (a finished run drops its preview), unless a surface holds it again.
      let expanded = this.state.expanded;
      for (const key of this.loopPinned) {
        if (presentKeys.has(key)) continue;
        this.loopPinned.delete(key);
        if (this.expandedHolds.has(key) || !expanded.has(key)) continue;
        if (expanded === this.state.expanded) expanded = new Set(expanded);
        (expanded as Set<string>).delete(key);
      }
      this.publish({ items: stableItems, ready: true, loading: false, expanded,
        details: this.trimCollapsedDetails(expanded, stableItems),
        ...(older ? {} : { stale: false, readReceipt }),
        hasMore: retained.hasMore, nextCursor: retained.nextCursor }, older ? 'older' : 'latest');
      if (!older) this.latestReadOkStartedAtMs = readStartedAt;
      this.observeEmptyResult(emptyResult);
      for (const summary of historyWorkSummaries(items)) {
        if (this.state.expanded.has(summary.key)) void this.loadDetails(summary);
      }
      this.sendIntent();
    } catch (error) {
      if (generation === this.generation && this.active) {
        if (isHistoryViewUnavailable(error)) {
          // A downgraded Host must not leave a ready projection masking the raw
          // fallback. Invalidate in-flight details and every cached source row.
          this.generation++;
          this.cacheGeneration++;
          this.detailRuns.clear();
          if (this.refreshTimer) clearTimeout(this.refreshTimer);
          this.refreshTimer = null;
          this.publish({ items: [], details: new Map(), expanded: new Set(), ready: false,
            nextCursor: null, hasMore: false, loading: false, error }, 'fallback');
        } else {
          // 读取失败过去不留任何诊断:界面停在缓存上,事后无从判断是没发出去还是发出去失败了。
          this.publish({ loading: false, error }, 'failed',
            { read: older ? 'older' : 'latest', code: historyViewErrorCode(error) });
        }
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
    const summary = historyWorkSummaries(this.state.items).find((value) => value.key === key);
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
    // Apply the warm-cache budget to the final collapsed set, after cancelling
    // all of its pending reads so they cannot pin a body or publish a late reply.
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

  private trimCollapsedDetails(expanded: ReadonlySet<string>, items = this.state.items) {
    // Offline readers cannot reload an evicted body. Running/expanded ranges and
    // in-flight reads are owned by their visible surfaces, not this warm cache.
    if (!this.networkAvailable) return this.state.details;
    const details = new Map(this.state.details);
    const summaries = historyWorkSummaries(items);
    const present = new Set(summaries.map(row => row.key));
    const running = new Set(summaries.filter(row => row.isStreaming).map(row => row.key));
    let retained = 0;
    for (const [key, detail] of [...details].reverse()) {
      if (!present.has(key)) { details.delete(key); continue; }
      if (expanded.has(key) || running.has(key) || (detail.loading && this.detailRuns.has(key))) continue;
      const size = detailCharacters(detail.messages);
      if (size >= 1024 * 1024 || retained + size > 32 * 1024 * 1024) details.delete(key);
      else retained += size;
    }
    return details.size === this.state.details.size ? this.state.details : details;
  }

  /**
   * Mounted surfaces hold ranges open until the last one releases. Groups split
   * from one range share keys, so one unmount must not collapse the others.
   */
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

  /**
   * Break a retain/release feedback loop before React aborts the page (#185).
   * A surface that releases the same range repeatedly within one synchronous
   * update is oscillating with its own display. Keep that range retained, which
   * is a fixed point: further retains are no-ops and publish nothing. It is
   * collapsed by a user toggle, a later normal release, or once it leaves the page.
   */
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
      // Summaries list previews too; a preview key is identified by its enclosing range.
      const owner = summaries.find((summary) => summary.preview?.key === key);
      const summary = owner?.preview ?? summaries.find((summary) => summary.key === key);
      const detail = this.state.details.get(key);
      this.transport.expansionLoop({
        key, retainedWith: [...retainedWith], releases,
        itemCount: this.state.items.length, expandedCount: this.state.expanded.size,
        ...(summary ? { range: {
          preview: !!owner, isStreaming: summary.isStreaming, revision: summary.revision,
          firstMessageId: summary.firstMessageId, lastMessageId: summary.lastMessageId,
          messageCount: summary.messageCount, hasLines: !!summary.lines,
          ...(owner ? { fullExpanded: this.state.expanded.has(owner.key) } : {}),
        } } : {}),
        ...(detail ? { detail: {
          revision: detail.revision, loading: detail.loading, complete: detail.complete,
          failed: detail.error != null, messageCount: detail.messages.length,
        } } : {}),
      });
    } catch { /* Diagnostics must not interrupt the guard. */ }
  }

  private sendIntent(): void {
    if (!this.networkAvailable) return;
    // Serialize replacement intents: a late expand ACK can never win over collapse.
    const generation = this.generation;
    const version = ++this.intentVersion;
    this.intentQueue.tail = this.intentQueue.tail.catch(() => undefined).then(async () => {
      // Each replacement carries the latest state. Skip superseded *unsent*
      // requests, but still resend after page reads/reconnects. Keep this token
      // controller-local: a replacement Host must not cancel the old Host's release.
      if (version !== this.intentVersion || generation !== this.generation || !this.networkAvailable) return;
      // Empty replacement intents must release old interest even before a reset view is ready.
      const summaries = this.active ? historyWorkSummaries(this.state.items).filter((item) => this.state.expanded.has(item.key)) : [];
      await this.transport.expanded(summaries.map(workReference));
    }).catch(() => {
      // Detail interest is advisory; a transient ACK failure must not poison a successful page.
      if (this.active && version === this.intentVersion && generation === this.generation) this.invalidate();
    });
  }

  async loadDetails(summary: HistoryWorkSummary, options?: { allowCollapsed?: boolean }): Promise<void> {
    const allowCollapsed = options?.allowCollapsed === true;
    if (!this.isActive() || (!allowCollapsed && !this.state.expanded.has(summary.key))) return;
    const inFlight = this.detailRuns.get(summary.key);
    if (inFlight) return inFlight.promise;
    const existing = this.state.details.get(summary.key);
    if (existing?.complete && existing.revision === summary.revision) return;
    const token = { promise: Promise.resolve() };
    const generation = this.generation;
    this.detailRuns.set(summary.key, token);
    const current = () => this.active && generation === this.generation
      && this.detailRuns.get(summary.key) === token
      && (allowCollapsed || this.state.expanded.has(summary.key));
    // A changed revision may include late edits anywhere in the range, even
    // when its endpoint also advances. Keep the old display while rereading.
    let collected: T[] = [];
    const update = (patch: Partial<HistoryWorkDetailState<T>>) => {
      const completed = this.state.details.get(summary.key);
      if (completed?.complete && completed.revision === summary.revision && !patch.complete) return;
      const details = new Map(this.state.details);
      // Only a full range using the detail-preview fallback needs an atomic
      // first read: a partial body can split past the render-window boundary,
      // release its full-range owner and switch back to the preview in a loop.
      // Host lines (including []) do not use that fallback. Ordinary history
      // and previews keep incremental reads; rereads retain the previous body.
      const settled = patch.complete === true;
      const deferFirstBody = !!summary.preview && !summary.lines;
      const messages = !settled && (existing?.messages?.length || deferFirstBody) ? (existing?.messages ?? [])
        : collected.length ? collected : (existing?.messages ?? []);
      details.set(summary.key, { messages, revision: summary.revision,
        lastMessageId: summary.lastMessageId, loading: true, complete: false, error: null, ...patch });
      this.publish({ details }, settled ? 'details' : undefined);
    };
    update({});
    token.promise = (async () => {
      try {
        let emptyResult: HistoryDetailPage<T> | undefined;
        await readHistoryWorkDetails({
          readPage: async (cursor) => {
            const result = await this.transport.details(workReference(summary), cursor ?? undefined);
            if (!result.hasMore && result.messages.length === 0) emptyResult = result;
            return result;
          },
          isCurrent: current,
          onPage: (rows) => {
            const incoming = new Set(rows.map((row) => row.clientId));
            collected = [...collected.filter((row) => !incoming.has(row.clientId)), ...rows];
            update({});
          },
        });
        if (current()) {
          update({ loading: false, complete: true });
          this.observeEmptyResult(emptyResult);
        }
      } catch (error) {
        if (current()) update({ loading: false, error });
      } finally {
        if (this.detailRuns.get(summary.key) === token) {
          const stillCurrent = current();
          this.detailRuns.delete(summary.key);
          const latest = historyWorkSummaries(this.state.items).find((item) => item.key === summary.key);
          if (stillCurrent && latest && latest.revision !== summary.revision) await this.loadDetails(latest);
        }
      }
    })();
    return token.promise;
  }

  /** Locate by visible pages, preserving the original folded aggregate focus behavior. */
  async locate(clientId: string, createdAt: string): Promise<T | null> {
    const generation = this.generation;
    const targetMs = Date.parse(createdAt);
    const tried = new Set<string>();
    while (this.active && generation === this.generation) {
      for (const item of historyViewLeaves(this.state.items)) {
        if (item.type === 'messages') {
          const found = item.messages.find((row) => row.clientId === clientId);
          if (found) return found;
        }
        const summary = item.type === 'work' ? item.summary : item.deferred;
        if (summary && !tried.has(summary.key) && targetMs >= summary.startedAtMs && targetMs <= summary.endedAtMs) {
          tried.add(summary.key);
          const current = () => this.active && generation === this.generation
            && historyWorkSummaries(this.state.items).some((value) => value.key === summary.key && value.revision === summary.revision
              && value.firstMessageId === summary.firstMessageId && value.lastMessageId === summary.lastMessageId);
          const cached = this.state.details.get(summary.key);
          const messages = cached?.complete && cached.revision === summary.revision ? [...cached.messages] : [];
          if (!messages.length && this.networkAvailable) {
            let emptyResult: HistoryDetailPage<T> | undefined;
            // Search reads the bounded range without changing user expansion memory
            // or subscribing to hidden activity. Mount/collapse cannot cancel it.
            try {
              await readHistoryWorkDetails({
                readPage: async (cursor) => {
                  const result = await this.transport.details(workReference(summary), cursor ?? undefined);
                  if (!result.hasMore && result.messages.length === 0) emptyResult = result;
                  return result;
                },
                isCurrent: current,
                onPage: (rows) => { messages.push(...rows); },
              });
            } catch (error) {
              if (!current()) return null;
              throw error;
            }
            if (!current()) return null;
            const details = new Map(this.state.details);
            details.set(summary.key, { messages, revision: summary.revision, lastMessageId: summary.lastMessageId,
              loading: false, complete: true, error: null });
            this.publish({ details });
            this.observeEmptyResult(emptyResult);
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

  /** View blur/background and source resets invalidate all outstanding reads. */
  setActive(active: boolean): void {
    if (active === this.active) {
      if (active && !this.state.ready && this.transport.refreshOnResume !== false) void this.refresh();
      return;
    }
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.active = active;
    this.generation++;
    // Leaving drops a late disk read; gaining focus keeps it (pages mount hidden, then focus).
    if (!active) this.cacheGeneration++;
    this.detailRuns.clear();
    this.publish({ loading: false, ...(active ? {} : { stale: this.state.ready }) });
    this.sendIntent();
    if (active && this.transport.refreshOnResume !== false) void this.refresh();
  }
  reset(): void {
    this.generation++;
    this.cacheGeneration++;
    this.detailRuns.clear();
    this.loopPinned.clear();
    this.publish({ items: [], details: new Map(), expanded: new Set(), ready: false,
      nextCursor: null, hasMore: false, loading: false, error: null, stale: false, readReceipt: undefined }, 'reset');
    this.sendIntent();
    if (this.active) void this.refresh();
  }
}
