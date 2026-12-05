import { describe, expect, it, vi } from 'vitest';
import { historyPrefetchVersion, historySnapshotCovers, historySnapshotForCache, historySnapshotFromPage, selectHistoryPrefetchSessions, mergeHistoryPrefetchRequest } from '../historyViewPrefetch.js';
import { HistoryViewController, type HistoryViewSnapshot } from '../historyViewController.js';
import { HISTORY_VIEW_GAP_MAX_PAGES, readContinuousHistoryPage, type HistoryMessageSource, type HistoryViewItem, type HistoryViewPage, type HistoryWorkSummary } from '../historyView.js';

const summary = (key: string, revision: string, endedAtMs = 0): HistoryWorkSummary => ({
  key, firstMessageId: `${key}-first`, lastMessageId: `${key}-last`, startedAtMs: 0, endedAtMs,
  isStreaming: false, messageCount: 1, toolCount: 1, revision,
});
const work = (key: string, revision: string, endedAtMs = 0): HistoryViewItem<HistoryMessageSource> =>
  ({ type: 'work', key, summary: summary(key, revision, endedAtMs) });
const detail = (revision: string) => ({ messages: [], revision, lastMessageId: 'x', loading: false, complete: true, error: null });

describe('history read ahead', () => {
  // The bridge and both in-flight queues use this union, so a reconnect cannot
  // erase a completion outside the five-task list budget in either arrival order.
  it.each([false, true])('selects recent tasks plus explicit completions (recent first=%s)', (recentFirst) => {
    let request = mergeHistoryPrefetchRequest(undefined, recentFirst ? undefined : new Set(['done']));
    request = mergeHistoryPrefetchRequest(request, recentFirst ? new Set(['done']) : undefined);
    const running = Array.from({ length: 5 }, (_, i) => ({ id: `running-${i}`, updatedAt: '2026-10-11T00:00:09Z', activeTurnStartedAt: 100 }));
    const picked = selectHistoryPrefetchSessions([...running,
      { id: 'done', updatedAt: '2026-10-11T00:00:01Z' }, { id: 'unrelated', updatedAt: '2026-10-11T00:00:02Z' }], {
      limit: request.recent ? undefined : 0, targets: request.targets, eligible: () => true, prefetchedAt: () => undefined,
    });
    expect(picked.map(s => s.id)).toEqual([...running.map(s => s.id), 'done']);
  });

  it('discards collapsed details before expanded ones and folds only if the latest page still cannot fit', () => {
    const page = { version: 1 as const, items: [work('collapsed', 'r1'), work('expanded', 'r1')], hasMore: false, nextCursor: null };
    const previous: HistoryViewSnapshot<HistoryMessageSource> = {
      ...page, details: new Map([['collapsed', detail('r1')], ['expanded', detail('r1')]]),
      expanded: new Set(['expanded']), loading: false, ready: true, error: null,
    };
    const expanded = historySnapshotForCache(page, previous, snapshot => snapshot.details.size <= 1)!;
    expect([...expanded.details.keys()]).toEqual(['expanded']);
    expect([...expanded.expanded]).toEqual(['expanded']);
    const folded = historySnapshotForCache(page, previous, snapshot => snapshot.details.size === 0)!;
    expect(folded.items).toEqual(page.items);
    expect(folded.expanded.size).toBe(0);
    expect(previous.details.size).toBe(2);
    expect(previous.expanded.size).toBe(1);
  });

  it('reads only the newest changed tasks it has not read at their current version', () => {
    const ms = (second: number) => Date.parse(`2026-10-11T00:00:0${second}Z`);
    const sessions = [
      { id: 'old', updatedAt: '2026-10-01T00:00:00Z' },
      { id: 'a', updatedAt: '2026-10-11T00:00:05Z' },
      // updatedAt stays at the turn start; the turn end is the newer activity.
      { id: 'ended', updatedAt: '2026-10-11T00:00:01Z', activeTurnStartedAt: ms(1), lastTurnEndedAt: ms(6) },
      { id: 'running', updatedAt: '2026-10-01T00:00:00Z', activeTurnStartedAt: ms(2), lastTurnEndedAt: ms(1) },
      { id: 'skip', updatedAt: '2026-10-11T00:00:09Z' },
      { id: 'done', updatedAt: '2026-10-11T00:00:04Z' },
    ];
    const pick = () => selectHistoryPrefetchSessions(sessions, {
      eligible: (session) => session.id !== 'skip',
      prefetchedAt: (id) => id === 'done' ? String(ms(4)) : id === 'running' ? 'any' : undefined,
      limit: 4,
    }).map((session) => session.id);
    expect(pick()).toEqual(['running', 'ended', 'a']);
    expect(historyPrefetchVersion(sessions[2])).toBe(String(ms(6)));
    expect(historyPrefetchVersion(sessions[3])).toBeUndefined();
  });

  it('treats a snapshot reaching the last activity as current, never a running turn', () => {
    const end = Date.parse('2026-10-11T00:00:05Z');
    const snapshot = { items: [work('w', 'r', end)] };
    expect(historySnapshotCovers(snapshot, { id: 's', updatedAt: '2026-10-11T00:00:05Z' })).toBe(true);
    expect(historySnapshotCovers(snapshot, { id: 's', updatedAt: '2026-10-11T00:00:01Z', lastTurnEndedAt: end + 1 })).toBe(false);
    expect(historySnapshotCovers(snapshot, { id: 's', updatedAt: '2026-10-11T00:00:01Z', activeTurnStartedAt: end - 1, lastTurnEndedAt: 0 })).toBe(false);
    expect(historySnapshotCovers(null, { id: 's', updatedAt: '2026-10-11T00:00:01Z' })).toBe(false);
  });

  it('keeps expanded work only while its range is unchanged', () => {
    const previous: HistoryViewSnapshot<HistoryMessageSource> = {
      items: [work('same', 'r1'), work('changed', 'r1')], expanded: new Set(['same', 'changed']),
      details: new Map([['same', detail('r1')], ['changed', detail('r1')]]),
      nextCursor: null, hasMore: false, loading: false, ready: true, error: null,
    };
    const next = historySnapshotFromPage({ version: 1, items: [work('same', 'r1'), work('changed', 'r2')],
      nextCursor: 'older', hasMore: true }, previous);
    expect([...next.expanded]).toEqual(['same']);
    expect([...next.details.keys()]).toEqual(['same']);
    expect(next).toMatchObject({ ready: true, loading: false, error: null, hasMore: true, nextCursor: 'older' });
  });

  it.each([true, false])('retains previously read pages and their pagination (hasMore=%s)', (hasMore) => {
    const previous: HistoryViewSnapshot<HistoryMessageSource> = {
      items: [work('earlier', 'r1'), work('latest', 'r1')],
      details: new Map([['earlier', detail('r1')], ['latest', detail('r1')]]),
      expanded: new Set(['earlier']), nextCursor: hasMore ? 'oldest' : null,
      hasMore, loading: false, ready: true, error: null,
    };
    const next = historySnapshotFromPage({ version: 1,
      items: [work('latest', 'r1'), work('new', 'r1')], hasMore: true, nextCursor: 'latest' }, previous);
    expect(next.items.map(item => item.key)).toEqual(['earlier', 'latest', 'new']);
    expect(next).toMatchObject({ hasMore, nextCursor: previous.nextCursor });
    expect([...next.details.keys()]).toEqual(['earlier', 'latest']);
    expect([...next.expanded]).toEqual(['earlier']);
  });

  it('keeps read details after collapse, but removes changed and absent ranges', () => {
    const previous: HistoryViewSnapshot<HistoryMessageSource> = {
      items: [work('same', 'r1'), work('changed', 'r1'), work('removed', 'r1')],
      details: new Map(['same', 'changed', 'removed'].map(key => [key, detail('r1')])),
      expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null,
    };
    const next = historySnapshotFromPage({ version: 1,
      items: [work('same', 'r1'), work('changed', 'r2')], hasMore: false, nextCursor: null }, previous);
    expect([...next.details.keys()]).toEqual(['same']);
    expect(next.expanded.size).toBe(0);
  });

  it('does not join disconnected history or restore rows removed by an authoritative full page', () => {
    const previous: HistoryViewSnapshot<HistoryMessageSource> = {
      items: [work('earlier', 'r1'), work('latest', 'r1')], details: new Map(), expanded: new Set(),
      nextCursor: 'oldest', hasMore: true, loading: false, ready: true, error: null,
    };
    for (const page of [
      { version: 1 as const, items: [work('unrelated', 'r1'), work('latest', 'r1')], hasMore: true, nextCursor: 'gap' },
      { version: 1 as const, items: [work('latest', 'r1')], hasMore: false, nextCursor: null },
    ]) {
      expect(historySnapshotFromPage(page, previous)).toMatchObject({
        items: page.items, hasMore: page.hasMore, nextCursor: page.nextCursor,
      });
    }
  });

  it('caps backward gap walks at maxPages and retains all fetched contiguous pages with diagnostics', async () => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: {
        ...summary(`w-${id}`, 'r1', id * 1000),
        startedAtMs: id * 1000,
      },
    });
    const previous = { items: [timedWork(1)], hasMore: false, nextCursor: null };
    const latest: HistoryViewPage<HistoryMessageSource> = {
      version: 1,
      items: [timedWork(100)],
      hasMore: true,
      nextCursor: '99',
    };
    const readOlder = vi.fn(async (cursor: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
      const n = Number(cursor);
      return {
        version: 1,
        items: [timedWork(n)],
        hasMore: n > 1,
        nextCursor: n > 1 ? String(n - 1) : null,
      };
    });
    const onDiagnostic = vi.fn();
    const result = await readContinuousHistoryPage(latest, previous, readOlder, () => true, {
      maxPages: HISTORY_VIEW_GAP_MAX_PAGES,
      onDiagnostic,
    });
    expect(readOlder).toHaveBeenCalledTimes(HISTORY_VIEW_GAP_MAX_PAGES);
    expect(result?.items.map((item) => item.key)).toEqual(['w-96', 'w-97', 'w-98', 'w-99', 'w-100']);
    expect(result?.hasMore).toBe(true);
    expect(result?.nextCursor).toBe('95');
    expect(onDiagnostic).toHaveBeenCalledWith({
      gapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      gapCapped: true,
      gapFallbackOnError: false,
    });

    // HistoryViewController with maxGapPages publishes the contiguous fetched window cleanly when a stale cache is far behind.
    const pageTransport = vi.fn(async (before?: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
      if (!before) return latest;
      return readOlder(before);
    });
    const diagnostic = vi.fn();
    const controller = new HistoryViewController<HistoryMessageSource>({
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      page: pageTransport,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      diagnostic,
    });
    await controller.restoreCachedView(async () => ({
      ...previous,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    readOlder.mockClear();
    await controller.refresh();
    expect(readOlder).toHaveBeenCalledTimes(HISTORY_VIEW_GAP_MAX_PAGES);
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-96', 'w-97', 'w-98', 'w-99', 'w-100']);
    expect(controller.getSnapshot().hasMore).toBe(true);
    expect(controller.getSnapshot().nextCursor).toBe('95');
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      gap: { pages: HISTORY_VIEW_GAP_MAX_PAGES, capped: true, fallbackOnError: false },
    }));
  });

  it('publishes fresh latest pages when gap backfill hits a transient error under fallbackOnGapError, while preserving UNSUPPORTED_CAPABILITY', async () => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: {
        ...summary(`w-${id}`, 'r1', id * 1000),
        startedAtMs: id * 1000,
      },
    });
    const previous = { items: [timedWork(1)], hasMore: false, nextCursor: null };
    const latest: HistoryViewPage<HistoryMessageSource> = {
      version: 1,
      items: [timedWork(100)],
      hasMore: true,
      nextCursor: '99',
    };
    const transientErr = Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' });
    const readOlder = vi.fn(async (cursor: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
      if (cursor === '99') {
        return { version: 1, items: [timedWork(99)], hasMore: true, nextCursor: '98' };
      }
      throw transientErr;
    });

    // Default (prefetch mode): transient mid-gap failure still rejects so previous snapshot stays intact.
    await expect(readContinuousHistoryPage(latest, previous, readOlder, () => true)).rejects.toThrow('timeout');

    // Active HistoryViewController with fallbackOnGapError: publishes the fresh window collected so far.
    const diagnostic = vi.fn();
    const controller = new HistoryViewController<HistoryMessageSource>({
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      fallbackOnGapError: true,
      page: async (before) => (before ? readOlder(before) : latest),
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      diagnostic,
    });
    await controller.restoreCachedView(async () => ({
      ...previous,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await controller.refresh();
    expect(controller.getSnapshot().error).toBeNull();
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-99', 'w-100']);
    expect(controller.getSnapshot().hasMore).toBe(true);
    expect(controller.getSnapshot().nextCursor).toBe('98');
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      gap: { pages: 2, capped: false, fallbackOnError: true, errorCode: 'INVOKE_TIMEOUT' },
    }));

    // Capability downgrade errors must never be swallowed by fallbackOnError.
    await expect(readContinuousHistoryPage(
      latest,
      previous,
      async () => { throw new Error('[UNSUPPORTED_CAPABILITY] unavailable'); },
      () => true,
      { fallbackOnError: true },
    )).rejects.toThrow('UNSUPPORTED_CAPABILITY');
  });

  it('publishes latest immediately with zero backward reads when maxGapPages is 0, while stitching overlapping caches', async () => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: { ...summary(`w-${id}`, 'r1', id * 1000), startedAtMs: id * 1000 },
    });
    const diagnostic = vi.fn();
    const readOlder = vi.fn(async () => { throw new Error('must not backfill when maxGapPages=0'); });
    const latestGap: HistoryViewPage<HistoryMessageSource> = {
      version: 1,
      items: [timedWork(100)],
      hasMore: true,
      nextCursor: '99',
    };
    const controller = new HistoryViewController<HistoryMessageSource>({
      maxGapPages: 0,
      page: async (before) => (before ? readOlder() : latestGap),
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      diagnostic,
    });
    await controller.restoreCachedView(async () => ({
      items: [timedWork(1)],
      hasMore: false,
      nextCursor: null,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await controller.refresh();
    expect(readOlder).not.toHaveBeenCalled();
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-100']);
    expect(controller.getSnapshot().nextCursor).toBe('99');
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      gap: { pages: 0, capped: true, fallbackOnError: false },
    }));

    // Overlapping latest page still retains earlier cached prefix with zero gap reads.
    const latestOverlap: HistoryViewPage<HistoryMessageSource> = {
      version: 1,
      items: [timedWork(100), timedWork(101)],
      hasMore: true,
      nextCursor: '99',
    };
    const overlapController = new HistoryViewController<HistoryMessageSource>({
      maxGapPages: 0,
      page: async (before) => (before ? readOlder() : latestOverlap),
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
    });
    await overlapController.restoreCachedView(async () => ({
      items: [timedWork(99), timedWork(100)],
      hasMore: true,
      nextCursor: '98',
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await overlapController.refresh();
    expect(readOlder).not.toHaveBeenCalled();
    expect(overlapController.getSnapshot().items.map((item) => item.key)).toEqual(['w-99', 'w-100', 'w-101']);
    expect(overlapController.getSnapshot().nextCursor).toBe('98');
  });

  it.each([false, true])('resumes a failed scroll bridge without losing a latest page failure (%s)', async (latestFails) => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work', key: 'w-' + id, summary: { ...summary('w-' + id, 'r1', id), startedAtMs: id },
    });
    vi.useFakeTimers();
    try {
      let rejectFirst!: (error: Error) => void;
      const firstOlder = new Promise<HistoryViewPage<HistoryMessageSource>>((_, reject) => { rejectFirst = reject; });
      let rejectLatest!: (error: Error) => void;
      const latestFailure = new Error('latest timed out');
      let readsLatest = 0;
      const page = vi.fn(async (before?: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
        if (!before) {
          readsLatest += 1;
          if (latestFails && readsLatest === 2) {
            return new Promise<HistoryViewPage<HistoryMessageSource>>((_, reject) => { rejectLatest = reject; });
          }
          return { version: 1, items: [timedWork(20)], hasMore: true, nextCursor: '20' };
        }
        if (page.mock.calls.length === 2) return firstOlder;
        return { version: 1 as const, items: [timedWork(5), timedWork(15)], hasMore: true, nextCursor: '5' };
      });
      const controller = new HistoryViewController<HistoryMessageSource>({
        page, details: vi.fn(), expanded: vi.fn(async () => undefined),
        publishLatestBeforeGap: true, maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      });
      await controller.restoreCachedView(async () => ({
        items: [timedWork(4), timedWork(5)], details: new Map(), expanded: new Set(), ready: true,
        hasMore: false, nextCursor: null, loading: false, error: null,
      }));
      await controller.refresh();
      const scroll = controller.refresh(true);
      rejectFirst(new Error('INVOKE_TIMEOUT'));
      await scroll;
      expect(controller.isBridgingGap()).toBe(true);
      expect(page).toHaveBeenCalledTimes(2);
      const latest = latestFails ? controller.refresh() : undefined;
      await vi.advanceTimersByTimeAsync(800);
      if (latestFails) {
        expect(page).toHaveBeenCalledTimes(3);
        rejectLatest(latestFailure);
        await latest;
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(page).toHaveBeenCalledTimes(latestFails ? 4 : 3);
      expect(controller.isBridgingGap()).toBe(false);
      expect(controller.getSnapshot().error).toBe(latestFails ? latestFailure : null);
      expect(controller.getSnapshot().items.map(item => item.key)).toEqual(['w-4', 'w-5', 'w-15', 'w-20']);
      if (latestFails) {
        await controller.refresh();
        expect(controller.getSnapshot().error).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['joined', 'capped', 'stalled', 'retry exhausted'] as const)(
    'settles a second disjoint tail without inventing continuity (%s)', async (outcome) => {
      vi.useFakeTimers();
      try {
        const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => {
          const id = first + index;
          return { type: 'work' as const, key: 'w-' + id, summary: { ...summary('w-' + id, 'r1', id), startedAtMs: id } };
        });
        const page = (first: number, last: number): HistoryViewPage<HistoryMessageSource> => ({
          version: 1, items: range(first, last), hasMore: true, nextCursor: String(first),
        });
        let releaseOld!: (value: HistoryViewPage<HistoryMessageSource>) => void;
        let signalOldStarted!: () => void;
        const oldStarted = new Promise<void>(resolve => { signalOldStarted = resolve; });
        const olderReads: string[] = [];
        let latestReads = 0;
        const controller = new HistoryViewController<HistoryMessageSource>({
          publishLatestBeforeGap: true, maxGapPages: outcome === 'capped' ? 2 : 4,
          details: vi.fn(), expanded: vi.fn(async () => undefined),
          page: async (before) => {
            if (!before) return latestReads++ === 0 ? page(10, 11) : page(15, 16);
            olderReads.push(before);
            if (before === '10') return page(7, 9);
            if (before === '15') {
              if (outcome === 'retry exhausted') throw new Error('INVOKE_TIMEOUT');
              if (outcome === 'stalled') return { ...page(13, 14), nextCursor: '15' };
              return outcome === 'capped' ? page(13, 14) : page(9, 14);
            }
            if (before === '7' && olderReads.length === 2) {
              return new Promise(resolve => { releaseOld = resolve; signalOldStarted(); });
            }
            if (before === '7') return page(4, 6);
            throw new Error('Unexpected cursor: ' + before);
          },
        });
        await controller.restoreCachedView(async () => ({
          items: range(1, 4), details: new Map(), expanded: new Set(), ready: true,
          hasMore: false, nextCursor: null, loading: false, error: null,
        }));
        await controller.refresh();
        await oldStarted;
        await controller.refresh();
        await vi.advanceTimersByTimeAsync(outcome === 'retry exhausted' ? 2_400 : 0);
        expect(controller.isBridgingGap()).toBe(false);
        expect(olderReads).toEqual(outcome === 'joined' ? ['10', '7', '15', '7']
          : outcome === 'retry exhausted' ? ['10', '7', '15', '15', '15'] : ['10', '7', '15']);
        const first = outcome === 'joined' ? 1 : outcome === 'retry exhausted' ? 15 : 13;
        const expectedKeys = range(first, 16).map(item => item.key);
        expect(controller.getSnapshot().items.map(item => item.key)).toEqual(expectedKeys);
        expect(controller.getSnapshot().nextCursor).toBe(outcome === 'joined' ? null : outcome === 'capped' ? '13' : '15');
        releaseOld(page(2, 3));
        await Promise.resolve();
        expect(controller.getSnapshot().items.map(item => item.key)).toEqual(expectedKeys);
      } finally {
        vi.useRealTimers();
      }
    });

  it('with publishLatestBeforeGap publishes fresh latest immediately without blocking, then bridges the gap and stitches prior cache', async () => {
    const timedWork = (id: number, rev = 'r1'): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: { ...summary(`w-${id}`, rev, id * 1000), startedAtMs: id * 1000 },
    });
    const diagnostic = vi.fn();
    let releaseGap!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const readOlder = vi.fn((before: string) => new Promise<HistoryViewPage<HistoryMessageSource>>((resolve) => {
      if (before === '46') {
        releaseGap = resolve;
      } else {
        resolve({ version: 1, items: [timedWork(40), timedWork(41)], hasMore: true, nextCursor: '39' });
      }
    }));
    const latestPage: HistoryViewPage<HistoryMessageSource> = {
      version: 1,
      items: [timedWork(46), timedWork(47)],
      hasMore: true,
      nextCursor: '46',
    };
    const controller = new HistoryViewController<HistoryMessageSource>({
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => (before ? readOlder(before) : latestPage),
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      diagnostic,
    });
    const priorDetail = detail('r1');
    await controller.restoreCachedView(async () => ({
      items: [timedWork(38), timedWork(39), timedWork(40)],
      hasMore: true,
      nextCursor: '37',
      details: new Map([['w-38', priorDetail]]),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));

    // Phase 1: refresh() resolves immediately once latest arrives — BEFORE the gap page resolves.
    await controller.refresh();
    expect(controller.getSnapshot().loading).toBe(false);
    expect(controller.getSnapshot().stale).toBe(false);
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-46', 'w-47']);
    expect(controller.getSnapshot().nextCursor).toBe('46');
    expect(readOlder).toHaveBeenCalledWith('46');

    // A live work patch on the latest tail while Phase 2 is in flight must survive Phase 2 stitching.
    const patched47 = timedWork(47, 'r2');
    controller.applyWorkPatch({
      version: 1,
      sessionId: 's',
      baseRevision: 'r1',
      item: patched47 as { type: 'work'; key: string; summary: HistoryWorkSummary },
    });
    expect((controller.getSnapshot().items.at(-1) as { type: 'work'; summary: HistoryWorkSummary }).summary.revision).toBe('r2');

    // Phase 2: resolve the held gap page; controller silently bridges and stitches 38..40 behind 41..47.
    releaseGap({
      version: 1,
      items: [timedWork(42), timedWork(43), timedWork(44), timedWork(45)],
      hasMore: true,
      nextCursor: '42',
    });
    await vi.waitFor(() => {
      expect(controller.getSnapshot().items.map((item) => item.key)).toEqual([
        'w-38', 'w-39', 'w-40', 'w-41', 'w-42', 'w-43', 'w-44', 'w-45', 'w-46', 'w-47',
      ]);
    });
    expect(controller.getSnapshot().hasMore).toBe(true);
    expect(controller.getSnapshot().nextCursor).toBe('37');
    expect(controller.getSnapshot().details.get('w-38')).toBe(priorDetail);
    expect((controller.getSnapshot().items.at(-1) as { type: 'work'; summary: HistoryWorkSummary }).summary.revision).toBe('r2');
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      source: 'older',
      gap: { pages: 2, capped: false, fallbackOnError: false },
    }));
  });

  it('reuses the in-flight Phase-2 fetch and stitches prior cache when the user scrolls up mid-bridge', async () => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: { ...summary(`w-${id}`, 'r1', id * 1000), startedAtMs: id * 1000 },
    });
    let releasePage1!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const readOlder = vi.fn((before: string) => {
      if (before === '50') {
        return new Promise<HistoryViewPage<HistoryMessageSource>>((resolve) => { releasePage1 = resolve; });
      }
      if (before === '48') {
        return Promise.resolve({ version: 1 as const, items: [timedWork(45), timedWork(46), timedWork(47)], hasMore: true, nextCursor: '45' });
      }
      throw new Error(`unexpected backward read ${before}`);
    });
    const controller = new HistoryViewController<HistoryMessageSource>({
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => (before
        ? readOlder(before)
        : { version: 1, items: [timedWork(50)], hasMore: true, nextCursor: '50' }),
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
    });
    const priorDetail = detail('r1');
    await controller.restoreCachedView(async () => ({
      items: [timedWork(43), timedWork(44), timedWork(45)],
      hasMore: true,
      nextCursor: '42',
      details: new Map([['w-43', priorDetail]]),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await controller.refresh();
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-50']);
    expect(controller.isBridgingGap()).toBe(true);
    expect(readOlder).toHaveBeenCalledTimes(1);

    // User scrolls up while Phase 2 is awaiting before='50': reuses that exact promise (no duplicate request),
    // and then automatically resumes background bridging on before='48' to stitch prior 43..45 + details from memory.
    const scroll1 = controller.refresh(true);
    expect(readOlder).toHaveBeenCalledTimes(1);
    releasePage1({ version: 1, items: [timedWork(48), timedWork(49)], hasMore: true, nextCursor: '48' });
    await scroll1;
    await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual([
      'w-43', 'w-44', 'w-45', 'w-46', 'w-47', 'w-48', 'w-49', 'w-50',
    ]);
    expect(controller.getSnapshot().nextCursor).toBe('42');
    expect(controller.getSnapshot().details.get('w-43')).toBe(priorDetail);
    expect(readOlder).toHaveBeenCalledTimes(2);
  });

  it('survives leaving mid-Phase-2, streaming tail refreshes without restarts, bounded timer retries, Host clears/rewinds, and maxGapPages cap', async () => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: { ...summary(`w-${id}`, 'r1', id * 1000), startedAtMs: id * 1000 },
    });

    // 1. Streaming tail refreshes during a 3-page gap must NOT restart Phase 2 (zero wasted reads).
    const held: Array<(page: HistoryViewPage<HistoryMessageSource>) => void> = [];
    const olderCalls: string[] = [];
    let latestMax = 65;
    const streamController = new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false,
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => {
        if (!before) {
          return {
            version: 1,
            items: Array.from({ length: latestMax - 60 }, (_, idx) => timedWork(61 + idx)),
            hasMore: true,
            nextCursor: '61',
          };
        }
        olderCalls.push(before);
        return new Promise<HistoryViewPage<HistoryMessageSource>>((resolve) => { held.push(resolve); });
      },
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
    });
    await streamController.restoreCachedView(async () => ({
      items: [timedWork(1), timedWork(2), timedWork(3)],
      hasMore: false,
      nextCursor: null,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await streamController.refresh();
    expect(olderCalls).toEqual(['61']);

    // Two overlapping streaming refreshes arrive while page 1 (before='61') is still in flight.
    latestMax = 66;
    await streamController.refresh();
    latestMax = 67;
    await streamController.refresh();
    expect(olderCalls).toEqual(['61']); // Never restarted!
    expect(streamController.getSnapshot().items.map((item) => item.key)).toEqual(['w-61', 'w-62', 'w-63', 'w-64', 'w-65', 'w-66', 'w-67']);

    // Resolve all 3 gap pages sequentially (each finishes without duplicate fetches).
    held.shift()!({ version: 1, items: [timedWork(41)], hasMore: true, nextCursor: '41' });
    await vi.waitFor(() => expect(olderCalls).toEqual(['61', '41']));
    held.shift()!({ version: 1, items: [timedWork(21)], hasMore: true, nextCursor: '21' });
    await vi.waitFor(() => expect(olderCalls).toEqual(['61', '41', '21']));
    held.shift()!({ version: 1, items: [timedWork(3), timedWork(10)], hasMore: true, nextCursor: '3' });
    await vi.waitFor(() => expect(streamController.isBridgingGap()).toBe(false));
    expect(olderCalls).toEqual(['61', '41', '21']); // Exactly 3 gap reads!
    expect(streamController.getSnapshot().items.map((item) => item.key)).toEqual([
      'w-1', 'w-2', 'w-3', 'w-10', 'w-21', 'w-41', 'w-61', 'w-62', 'w-63', 'w-64', 'w-65', 'w-66', 'w-67',
    ]);

    // 2. Leaving mid-Phase-2 preserves pendingGap; re-entering waits for a fresh latest read
    // (avoiding stitching onto a stale tail if Host rewound while away) and then resumes bridging.
    let leaveCalls = 0;
    let releaseFirstAttempt!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    const leaveController = new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false,
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => {
        if (!before) return { version: 1, items: [timedWork(20)], hasMore: true, nextCursor: '20' };
        leaveCalls += 1;
        if (leaveCalls === 1) {
          return new Promise<HistoryViewPage<HistoryMessageSource>>((resolve) => { releaseFirstAttempt = resolve; });
        }
        return { version: 1, items: [timedWork(5), timedWork(15)], hasMore: true, nextCursor: '5' };
      },
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
    });
    await leaveController.restoreCachedView(async () => ({
      items: [timedWork(4), timedWork(5)],
      hasMore: false,
      nextCursor: null,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await leaveController.refresh();
    expect(leaveController.isBridgingGap()).toBe(true);
    leaveController.setActive(false);
    expect(leaveController.isBridgingGap()).toBe(true);
    releaseFirstAttempt({ version: 1, items: [timedWork(19)], hasMore: true, nextCursor: '19' });
    await Promise.resolve();
    leaveController.setActive(true);
    await Promise.resolve();
    // Does not resume before fresh latest validates the tail against Host rewinds.
    expect(leaveCalls).toBe(1);
    await leaveController.refresh();
    await vi.waitFor(() => expect(leaveController.isBridgingGap()).toBe(false));
    expect(leaveController.getSnapshot().items.map((item) => item.key)).toEqual(['w-4', 'w-5', 'w-15', 'w-20']);

    // 3. Quiet/idle task: 1 transient error auto-retries on backoff timer (no extra refresh needed);
    // permanently failing gap read releases isBridgingGap() after 3 bounded attempts and notifies listeners.
    vi.useFakeTimers();
    try {
      let failOnce = true;
      const retryController = new HistoryViewController<HistoryMessageSource>({
        refreshOnResume: false,
        maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
        publishLatestBeforeGap: true,
        fallbackOnGapError: true,
        page: async (before) => {
          if (!before) return { version: 1, items: [timedWork(30)], hasMore: true, nextCursor: '30' };
          if (failOnce) {
            failOnce = false;
            throw new Error('[INVOKE_TIMEOUT] transient');
          }
          return { version: 1, items: [timedWork(10), timedWork(20)], hasMore: true, nextCursor: '10' };
        },
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
      });
      await retryController.restoreCachedView(async () => ({
        items: [timedWork(9), timedWork(10)],
        hasMore: false,
        nextCursor: null,
        details: new Map(),
        expanded: new Set(),
        ready: true,
        loading: false,
        error: null,
      }));
      await retryController.refresh();
      await Promise.resolve();
      expect(retryController.isBridgingGap()).toBe(true);
      expect(retryController.getSnapshot().error).toBeNull();
      // No second refresh() needed — backoff timer fires and stitches automatically.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(retryController.isBridgingGap()).toBe(false);
      expect(retryController.getSnapshot().items.map((item) => item.key)).toEqual(['w-9', 'w-10', 'w-20', 'w-30']);

      // Always-failing gap read terminates after 3 attempts and notifies subscribers so disk commits latest.
      const exhaustDiagnostic = vi.fn();
      let failCount = 0;
      const exhaustController = new HistoryViewController<HistoryMessageSource>({
        refreshOnResume: false,
        maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
        publishLatestBeforeGap: true,
        fallbackOnGapError: true,
        page: async (before) => {
          if (!before) return { version: 1, items: [timedWork(30)], hasMore: true, nextCursor: '30' };
          failCount += 1;
          throw new Error('[INVOKE_TIMEOUT] persistent');
        },
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
        diagnostic: exhaustDiagnostic,
      });
      await exhaustController.restoreCachedView(async () => ({
        items: [timedWork(1)],
        hasMore: false,
        nextCursor: null,
        details: new Map(),
        expanded: new Set(),
        ready: true,
        loading: false,
        error: null,
      }));
      let settledNotifications = 0;
      exhaustController.subscribe(() => {
        if (!exhaustController.isBridgingGap()) settledNotifications += 1;
      });
      await exhaustController.refresh();
      expect(exhaustController.isBridgingGap()).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(failCount).toBe(3);
      expect(exhaustController.isBridgingGap()).toBe(false);
      expect(settledNotifications).toBeGreaterThanOrEqual(1);
      expect(exhaustDiagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
        source: 'older',
        gap: { pages: 1, capped: false, fallbackOnError: true, errorCode: 'INVOKE_TIMEOUT' },
      }));
    } finally {
      vi.useRealTimers();
    }

    // 4. Host clear mid-Phase-2 cancels bridge cleanly and drops prior.
    let cleared = false;
    const clearController = new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false,
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => {
        if (!before) {
          return cleared
            ? { version: 1, items: [], hasMore: false, nextCursor: null }
            : { version: 1, items: [timedWork(30)], hasMore: true, nextCursor: '30' };
        }
        return new Promise<HistoryViewPage<HistoryMessageSource>>(() => undefined);
      },
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
    });
    await clearController.restoreCachedView(async () => ({
      items: [timedWork(1)],
      hasMore: false,
      nextCursor: null,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await clearController.refresh();
    expect(clearController.isBridgingGap()).toBe(true);
    cleared = true;
    await clearController.refresh();
    expect(clearController.isBridgingGap()).toBe(false);
    expect(clearController.getSnapshot().items).toEqual([]);

    // 5. Gap exceeding maxGapPages caps at 4 pages, commits contiguous 5-page window, and ends bridging.
    const capDiagnostic = vi.fn();
    const capController = new HistoryViewController<HistoryMessageSource>({
      refreshOnResume: false,
      maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      publishLatestBeforeGap: true,
      fallbackOnGapError: true,
      page: async (before) => {
        const id = before ? Number(before) - 1 : 100;
        return { version: 1, items: [timedWork(id)], hasMore: true, nextCursor: String(id) };
      },
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      diagnostic: capDiagnostic,
    });
    await capController.restoreCachedView(async () => ({
      items: [timedWork(1)],
      hasMore: false,
      nextCursor: null,
      details: new Map(),
      expanded: new Set(),
      ready: true,
      loading: false,
      error: null,
    }));
    await capController.refresh();
    await vi.waitFor(() => expect(capController.isBridgingGap()).toBe(false));
    expect(capController.getSnapshot().items.map((item) => item.key)).toEqual(['w-96', 'w-97', 'w-98', 'w-99', 'w-100']);
    expect(capDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      source: 'older',
      gap: { pages: HISTORY_VIEW_GAP_MAX_PAGES, capped: true, fallbackOnError: false },
    }));
  });
});
