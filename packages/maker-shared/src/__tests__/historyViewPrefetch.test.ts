import { describe, expect, it, vi } from 'vitest';
import {
  classifyHistoryPrefetchError,
  createHistoryPrefetchNegativeCache,
  extractRemoteHistoryError,
  historyPrefetchVersion,
  historySnapshotCovers,
  historySnapshotForCache,
  historySnapshotFromPage,
  selectHistoryPrefetchSessions,
  mergeHistoryPrefetchRequest,
} from '../historyViewPrefetch.js';
import { HistoryViewController, type HistoryViewSnapshot } from '../historyViewController.js';
import { HISTORY_VIEW_GAP_MAX_PAGES, historyDetailRevision, readContinuousHistoryPage, type HistoryMessageSource, type HistoryViewItem, type HistoryViewPage, type HistoryWorkSummary } from '../historyView.js';

const summary = (key: string, revision: string, endedAtMs = 0): HistoryWorkSummary => ({
  key, firstMessageId: `${key}-first`, lastMessageId: `${key}-last`, startedAtMs: 0, endedAtMs,
  isStreaming: false, messageCount: 1, toolCount: 1, revision,
});
const work = (key: string, revision: string, endedAtMs = 0): HistoryViewItem<HistoryMessageSource> =>
  ({ type: 'work', key, summary: summary(key, revision, endedAtMs) });
const detail = (revision: string) => ({ messages: [], revision, lastMessageId: 'x', loading: false, complete: true, error: null });

describe('history read ahead', () => {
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

    await expect(readContinuousHistoryPage(latest, previous, readOlder, () => true)).rejects.toThrow('timeout');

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

  it.each(['UNSUPPORTED_CAPABILITY', 'CHANNEL_NOT_ALLOWED'])('keeps the latest page when the gap above it cannot be read (%s)', async (code) => {
    const timedWork = (id: number): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work', key: 'w-' + id, summary: { ...summary('w-' + id, 'r1', id), startedAtMs: id },
    });
    vi.useFakeTimers();
    try {
      let available = false;
      const diagnostic = vi.fn();
      const page = vi.fn(async (before?: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
        if (!before) return { version: 1, items: [timedWork(20)], hasMore: true, nextCursor: '20' };
        if (!available) throw new Error(`[${code}] History view scan budget exceeded`);
        return { version: 1, items: [timedWork(5), timedWork(15)], hasMore: true, nextCursor: '5' };
      });
      const controller = new HistoryViewController<HistoryMessageSource>({
        page, diagnostic, details: vi.fn(), expanded: vi.fn(async () => undefined),
        publishLatestBeforeGap: true, fallbackOnGapError: true, maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
      });
      await controller.restoreCachedView(async () => ({
        items: [timedWork(4)], details: new Map(), expanded: new Set(), ready: true,
        hasMore: false, nextCursor: null, loading: false, error: null,
      }));
      await controller.refresh();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(page.mock.calls).toEqual([[undefined], ['20'], ['20'], ['20']]);
      expect(controller.isBridgingGap()).toBe(false);
      expect(controller.getSnapshot()).toMatchObject({ ready: true, error: null, hasMore: true, nextCursor: '20' });
      expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-20']);
      expect(diagnostic.mock.calls.map(([event]) => event.source)).not.toContain('fallback');
      expect(diagnostic).toHaveBeenLastCalledWith(expect.objectContaining({
        source: 'older', gap: { pages: 1, capped: false, fallbackOnError: true, errorCode: code, reason: 'scan-budget' },
      }));
      available = true;
      expect(await controller.loadOlder()).toBeNull();
      expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-5', 'w-15', 'w-20']);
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

    await controller.refresh();
    expect(controller.getSnapshot().loading).toBe(false);
    expect(controller.getSnapshot().stale).toBe(false);
    expect(controller.getSnapshot().items.map((item) => item.key)).toEqual(['w-46', 'w-47']);
    expect(controller.getSnapshot().nextCursor).toBe('46');
    expect(readOlder).toHaveBeenCalledWith('46');

    const patched47 = timedWork(47, 'r2');
    controller.applyWorkPatch({
      version: 1,
      sessionId: 's',
      baseRevision: 'r1',
      item: patched47 as { type: 'work'; key: string; summary: HistoryWorkSummary },
    });
    expect((controller.getSnapshot().items.at(-1) as { type: 'work'; summary: HistoryWorkSummary }).summary.revision).toBe('r2');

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

    latestMax = 66;
    await streamController.refresh();
    latestMax = 67;
    await streamController.refresh();
    expect(olderCalls).toEqual(['61']);
    expect(streamController.getSnapshot().items.map((item) => item.key)).toEqual(['w-61', 'w-62', 'w-63', 'w-64', 'w-65', 'w-66', 'w-67']);

    held.shift()!({ version: 1, items: [timedWork(41)], hasMore: true, nextCursor: '41' });
    await vi.waitFor(() => expect(olderCalls).toEqual(['61', '41']));
    held.shift()!({ version: 1, items: [timedWork(21)], hasMore: true, nextCursor: '21' });
    await vi.waitFor(() => expect(olderCalls).toEqual(['61', '41', '21']));
    held.shift()!({ version: 1, items: [timedWork(3), timedWork(10)], hasMore: true, nextCursor: '3' });
    await vi.waitFor(() => expect(streamController.isBridgingGap()).toBe(false));
    expect(olderCalls).toEqual(['61', '41', '21']);
    expect(streamController.getSnapshot().items.map((item) => item.key)).toEqual([
      'w-1', 'w-2', 'w-3', 'w-10', 'w-21', 'w-41', 'w-61', 'w-62', 'w-63', 'w-64', 'w-65', 'w-66', 'w-67',
    ]);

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
    expect(leaveCalls).toBe(1);
    await leaveController.refresh();
    await vi.waitFor(() => expect(leaveController.isBridgingGap()).toBe(false));
    expect(leaveController.getSnapshot().items.map((item) => item.key)).toEqual(['w-4', 'w-5', 'w-15', 'w-20']);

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
      await vi.advanceTimersByTimeAsync(1_000);
      expect(retryController.isBridgingGap()).toBe(false);
      expect(retryController.getSnapshot().items.map((item) => item.key)).toEqual(['w-9', 'w-10', 'w-20', 'w-30']);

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

  describe('already read history while newer pages are missing', () => {
    const timedWork = (id: number, streaming = false): HistoryViewItem<HistoryMessageSource> => ({
      type: 'work',
      key: `w-${id}`,
      summary: { ...summary(`w-${id}`, 'r1', id * 1000), startedAtMs: id * 1000, isStreaming: streaming,
        ...(streaming ? { hasRunningTools: true } : {}) },
    });
    const keys = (items: readonly HistoryViewItem<HistoryMessageSource>[]) => items.map((item) => item.key);
    const shown = (controller: HistoryViewController<HistoryMessageSource>) => {
      const { earlier, items } = controller.getSnapshot();
      return [...(earlier?.windows ?? []).map((window) => keys(window.items)), keys(items)];
    };
    const cached = (items: HistoryViewItem<HistoryMessageSource>[]): HistoryViewSnapshot<HistoryMessageSource> => ({
      items, hasMore: true, nextCursor: 'before-cached', details: new Map(), expanded: new Set(),
      ready: true, loading: false, error: null,
    });
    const open = async (options: {
      latest(): number[];
      older(before: number): Promise<number[]>;
      items?: HistoryViewItem<HistoryMessageSource>[];
    }) => {
      const page = (ids: number[]): HistoryViewPage<HistoryMessageSource> => ({
        version: 1, items: ids.map((id) => timedWork(id)), hasMore: ids[0] > 0, nextCursor: String(ids[0]),
      });
      const controller = new HistoryViewController<HistoryMessageSource>({
        refreshOnResume: false,
        maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
        publishLatestBeforeGap: true,
        fallbackOnGapError: true,
        page: async (before) => page(before ? await options.older(Number(before)) : options.latest()),
        details: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
        expanded: vi.fn(async () => undefined),
      });
      await controller.restoreCachedView(async () => cached(options.items ?? [timedWork(1), timedWork(2)]));
      return controller;
    };

    it('stays on screen in every update until the missing pages arrive', async () => {
      let release!: (ids: number[]) => void;
      const controller = await open({
        latest: () => [9],
        older: () => new Promise((resolve) => { release = resolve; }),
        items: [timedWork(1), timedWork(2, true)],
      });
      const seen: boolean[] = [];
      controller.subscribe(() => { seen.push(shown(controller).flat().includes('w-1')); });
      await controller.refresh();
      expect(shown(controller)).toEqual([['w-1', 'w-2'], ['w-9']]);
      expect(controller.getSnapshot().earlier?.loading).toBe(true);
      const settled = controller.getSnapshot().earlier!.windows[0].items[1] as { summary: HistoryWorkSummary };
      expect(settled.summary.isStreaming).toBe(false);
      expect(settled.summary.hasRunningTools).toBeUndefined();
      release([2, 5]);
      await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
      expect(shown(controller)).toEqual([['w-1', 'w-2', 'w-5', 'w-9']]);
      expect(controller.getSnapshot().earlier).toBeUndefined();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(Boolean)).toBe(true);
    });

    it('pauses at the page limit and continues from the same place when asked', async () => {
      const older = vi.fn(async (before: number) => [before - 1]);
      const controller = await open({ latest: () => [12], older });
      await controller.refresh();
      await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
      expect(shown(controller)).toEqual([['w-1', 'w-2'], ['w-8', 'w-9', 'w-10', 'w-11', 'w-12']]);
      expect(controller.getSnapshot().earlier?.loading).toBe(false);
      await controller.refresh();
      expect(older).toHaveBeenCalledTimes(HISTORY_VIEW_GAP_MAX_PAGES);
      await controller.loadOlder();
      await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
      await controller.loadOlder();
      await vi.waitFor(() => expect(controller.getSnapshot().earlier).toBeUndefined());
      expect(older.mock.calls.map(([before]) => before)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
      expect(shown(controller)).toEqual([Array.from({ length: 12 }, (_, index) => `w-${index + 1}`)]);
      expect(controller.getSnapshot().nextCursor).toBe('before-cached');
    });

    it('survives repeated failures and resumes when the task is opened again', async () => {
      vi.useFakeTimers();
      try {
        let online = false;
        const controller = await open({
          latest: () => [9],
          older: async () => { if (!online) throw new Error('[INVOKE_TIMEOUT] offline'); return [2, 5]; },
        });
        await controller.refresh();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(controller.isBridgingGap()).toBe(false);
        expect(shown(controller)).toEqual([['w-1', 'w-2'], ['w-9']]);
        expect(controller.getSnapshot().earlier?.loading).toBe(false);
        online = true;
        controller.setActive(false);
        controller.setActive(true);
        await controller.refresh();
        await vi.advanceTimersByTimeAsync(0);
        expect(shown(controller)).toEqual([['w-1', 'w-2', 'w-5', 'w-9']]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['reopened', 'reconnected', 'restored'] as const)(
      'offers to continue instead of loading forever when the newest page fails (%s)', async (mode) => {
        let failing = false;
        const older = vi.fn(async (before: number) => [before - 1]);
        const controller = await open({
          latest: () => {
            if (failing) throw new Error('[TIMEOUT] slow');
            return [12];
          },
          older,
        });
        if (mode === 'restored') {
          controller.setActive(false);
          controller.reset();
          controller.setActive(true);
          await controller.restoreCachedView(async () => ({
            ...cached([timedWork(12)]), nextCursor: '12',
            earlier: { windows: [{ items: [timedWork(1), timedWork(2)], hasMore: true, nextCursor: 'before-cached' }], loading: false },
          }));
        } else {
          await controller.refresh();
          await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
          if (mode === 'reopened') {
            controller.setActive(false);
            controller.setActive(true);
          } else {
            controller.setNetworkAvailable(false);
            expect(controller.getSnapshot().earlier?.loading).toBe(false);
            controller.setNetworkAvailable(true);
          }
        }
        failing = true;
        await controller.refresh();
        expect(controller.getSnapshot().error).not.toBeNull();
        expect(controller.getSnapshot().earlier?.windows).toHaveLength(1);
        expect(controller.getSnapshot().earlier?.loading).toBe(false);
        failing = false;
        const reads = older.mock.calls.length;
        await controller.refresh();
        await vi.waitFor(() => expect(older.mock.calls.length).toBeGreaterThan(reads));
        for (let index = 0; index < 3 && controller.getSnapshot().earlier; index += 1) {
          await controller.loadOlder();
          await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
        }
        expect(shown(controller)).toEqual([Array.from({ length: 12 }, (_, index) => `w-${index + 1}`)]);
      },
    );

    it.each([false, true])('joins read history that was restored after the newest page (scrolling up=%s)', async (scrolling) => {
      let restore!: (snapshot: HistoryViewSnapshot<HistoryMessageSource>) => void;
      const page = (ids: number[]): HistoryViewPage<HistoryMessageSource> => ({
        version: 1, items: ids.map((id) => timedWork(id)), hasMore: true, nextCursor: String(ids[0]),
      });
      const older = vi.fn(async (before: number) => page([before - 1]));
      const controller = new HistoryViewController<HistoryMessageSource>({
        refreshOnResume: false,
        maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
        publishLatestBeforeGap: true,
        fallbackOnGapError: true,
        page: async (before) => before ? older(Number(before)) : page([5]),
        details: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
        expanded: vi.fn(async () => undefined),
      });
      const restoring = controller.restoreCachedView(() => new Promise((resolve) => { restore = resolve; }));
      await controller.refresh();
      expect(shown(controller)).toEqual([['w-5']]);
      const scrolled = scrolling ? controller.loadOlder() : undefined;
      restore({
        ...cached([timedWork(5)]), nextCursor: '5',
        earlier: { windows: [{ items: [timedWork(1), timedWork(2)], hasMore: true, nextCursor: 'before-cached' }], loading: false },
      });
      await restoring;
      await scrolled;
      expect(shown(controller)).toEqual([['w-1', 'w-2'], scrolling ? ['w-4', 'w-5'] : ['w-5']]);
      await vi.waitFor(() => expect(controller.getSnapshot().earlier).toBeUndefined());
      expect(shown(controller)).toEqual([['w-1', 'w-2', 'w-3', 'w-4', 'w-5']]);
      expect(older.mock.calls.map(([before]) => before)).toEqual([5, 4, 3]);
      expect(controller.getSnapshot().nextCursor).toBe('before-cached');
    });

    it('stops reporting a gap fill while the newest page failed to refresh', async () => {
      let failing = false;
      const controller = await open({
        latest: () => {
          if (failing) throw new Error('[TIMEOUT] slow');
          return [12];
        },
        older: async (before) => [before - 1],
      });
      await controller.refresh();
      await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
      controller.setActive(false);
      controller.setActive(true);
      failing = true;
      await controller.refresh();
      expect(controller.getSnapshot().earlier?.loading).toBe(false);
      expect(controller.isBridgingGap()).toBe(false);
      failing = false;
      await controller.refresh();
      await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
    });

    it('reloads work details inside a retained window after leaving mid-load', async () => {
      let release!: (ids: number[]) => void;
      const detailReads = vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }));
      const page = (ids: number[]): HistoryViewPage<HistoryMessageSource> => ({
        version: 1, items: ids.map((id) => timedWork(id)), hasMore: ids[0] > 0, nextCursor: String(ids[0]),
      });
      const controller = new HistoryViewController<HistoryMessageSource>({
        refreshOnResume: false,
        maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
        publishLatestBeforeGap: true,
        fallbackOnGapError: true,
        page: async (before) => before ? new Promise<HistoryViewPage<HistoryMessageSource>>((resolve) => {
          release = (ids) => resolve(page(ids));
        }) : page([9]),
        details: detailReads,
        expanded: vi.fn(async () => undefined),
      });
      await controller.restoreCachedView(async () => cached([timedWork(1), timedWork(2)]));
      await controller.refresh();
      controller.setExpanded('w-1', true);
      controller.setActive(false);
      controller.setActive(true);
      detailReads.mockClear();
      await controller.refresh();
      await vi.waitFor(() => expect(controller.getSnapshot().details.get('w-1')?.complete).toBe(true));
      expect(detailReads).toHaveBeenCalled();
      expect(release).toBeDefined();
    });

    it('brings back opened work and its details when cached history joins after the newest page', async () => {
      let restore!: (snapshot: HistoryViewSnapshot<HistoryMessageSource>) => void;
      const controller = new HistoryViewController<HistoryMessageSource>({
        refreshOnResume: false,
        maxGapPages: HISTORY_VIEW_GAP_MAX_PAGES,
        publishLatestBeforeGap: true,
        fallbackOnGapError: true,
        page: async (before) => before ? new Promise(() => undefined)
          : { version: 1, items: [timedWork(9)], hasMore: true, nextCursor: '9' },
        details: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
        expanded: vi.fn(async () => undefined),
      });
      const restoring = controller.restoreCachedView(() => new Promise((resolve) => { restore = resolve; }));
      await controller.refresh();
      const opened = timedWork(1);
      const revision = historyDetailRevision((opened as { summary: HistoryWorkSummary }).summary);
      restore({
        ...cached([opened, timedWork(2)]),
        details: new Map([['w-1', { messages: [], revision, lastMessageId: 'x', loading: false, complete: true, error: null }]]),
        expanded: new Set(['w-1']),
      });
      await restoring;
      expect(controller.getSnapshot().details.get('w-1')?.complete).toBe(true);
      expect(controller.getSnapshot().expanded.has('w-1')).toBe(true);
    });

    it('keeps both windows when the newest page jumps ahead again', async () => {
      let latest = [20];
      let held: Array<() => void> | null = [];
      const controller = await open({
        latest: () => latest,
        older: (before) => new Promise((resolve) => {
          const answer = () => resolve([before - 1]);
          if (held) held.push(answer);
          else answer();
        }),
      });
      await controller.refresh();
      latest = [23];
      await controller.refresh();
      expect(shown(controller)).toEqual([['w-1', 'w-2'], ['w-20'], ['w-23']]);
      const waiting = held;
      held = null;
      for (const answer of waiting) answer();
      await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
      for (let turn = 0; turn < 6 && controller.getSnapshot().earlier; turn += 1) {
        await controller.loadOlder();
        await vi.waitFor(() => expect(controller.isBridgingGap()).toBe(false));
      }
      expect(shown(controller)).toEqual([Array.from({ length: 23 }, (_, index) => `w-${index + 1}`)]);
    });

    it('opens work inside the earlier window and drops it on a reset', async () => {
      const controller = await open({ latest: () => [9], older: () => new Promise(() => undefined) });
      await controller.refresh();
      controller.setExpanded('w-1', true);
      await vi.waitFor(() => expect(controller.getSnapshot().details.get('w-1')?.complete).toBe(true));
      await controller.refresh();
      expect(controller.getSnapshot().details.get('w-1')?.complete).toBe(true);
      controller.setActive(false);
      controller.reset();
      expect(controller.getSnapshot().earlier).toBeUndefined();
      expect(controller.getSnapshot().items).toEqual([]);
    });

    it('carries through background read ahead and back into the controller', async () => {
      const latest = { version: 1 as const, items: [timedWork(9)], hasMore: true, nextCursor: '9' };
      const merged = historySnapshotFromPage(latest, cached([timedWork(1), timedWork(2)]), { keepEarlier: true });
      expect(merged.earlier?.windows.map((window) => keys(window.items))).toEqual([['w-1', 'w-2']]);
      expect(historySnapshotFromPage(latest, cached([timedWork(1)])).earlier).toBeUndefined();
      const controller = await open({ latest: () => [9], older: async () => [2, 5] });
      controller.setActive(false);
      controller.applyPrefetchedSnapshot(merged);
      expect(shown(controller)).toEqual([['w-1', 'w-2'], ['w-9']]);
      controller.setActive(true);
      await controller.refresh();
      await vi.waitFor(() => expect(shown(controller)).toEqual([['w-1', 'w-2', 'w-5', 'w-9']]));
    });
  });

  it('classifies structured device-unsupported, plain scan-budget, IPC_ERROR-wrapped, and transient errors', () => {
    const channelErr = Object.assign(new Error("channel 'local-db:messages:view' not allowed remotely"), {
      code: 'CHANNEL_NOT_ALLOWED',
    });
    expect(classifyHistoryPrefetchError(channelErr)).toEqual({
      kind: 'device-unsupported',
      code: 'CHANNEL_NOT_ALLOWED',
    });

    expect(classifyHistoryPrefetchError({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'History view scan budget exceeded',
    })).toEqual({
      kind: 'session-limit',
      code: 'UNSUPPORTED_CAPABILITY',
      reason: 'scan-budget',
    });

    expect(classifyHistoryPrefetchError({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'Capability is not supported by this Host',
    })).toEqual({
      kind: 'device-unsupported',
      code: 'UNSUPPORTED_CAPABILITY',
    });

    expect(extractRemoteHistoryError({ code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' })).toEqual({
      code: 'NOT_FOUND',
      message: '[NOT_FOUND] Session does not exist',
    });
    expect(classifyHistoryPrefetchError(new Error('[IPC_ERROR] [NOT_FOUND] History is unavailable'))).toEqual({
      kind: 'session-terminal',
      code: 'NOT_FOUND',
    });
    expect(
      classifyHistoryPrefetchError(
        new Error(
          "Error invoking remote method 'device-link:invoke': Error: [IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'local-db:messages:view'",
        ),
      ),
    ).toEqual({
      kind: 'device-unsupported',
      code: 'NOT_FOUND',
    });
    expect(
      classifyHistoryPrefetchError({ code: 'IPC_ERROR', message: '[NOT_FOUND] History range changed' }),
    ).toEqual({
      kind: 'session-transient',
      code: 'NOT_FOUND',
    });
    expect(classifyHistoryPrefetchError(new Error('[INVOKE_TIMEOUT] timed out'))).toEqual({
      kind: 'transient',
      code: 'INVOKE_TIMEOUT',
    });
  });

  it('enforces monotonic fences across clearDeviceCapability, clearDevice, clearSession, and fence eviction', () => {
    let clock = 1_000;
    const cache = createHistoryPrefetchNegativeCache({
      sessionTtlMs: 60_000,
      deviceTtlMs: 60_000,
      maxEntries: 2,
      now: () => clock,
    });

    const sessionFence = cache.begin();
    expect(cache.recordSession('dev-1', 'huge', sessionFence)).toBe(true);
    expect(cache.recordSession('dev-1', 'huge', sessionFence)).toBe(false);

    const staleDeviceFence = cache.begin();
    cache.clearDeviceCapability('dev-1');
    expect(cache.recordDevice('dev-1', staleDeviceFence)).toBe(false);
    expect(cache.isDeviceActive('dev-1')).toBe(false);
    expect(cache.isSessionActive('dev-1', 'huge')).toBe(true);

    const freshDeviceFence = cache.begin();
    expect(cache.recordDevice('dev-1', freshDeviceFence)).toBe(true);
    expect(cache.recordDevice('dev-1', freshDeviceFence)).toBe(false);

    const inFlightUncachedOnDev1 = cache.begin();
    const inFlightOnDev2 = cache.begin();
    expect(cache.recordSession('dev-2', 'other', inFlightOnDev2)).toBe(true);
    cache.clearDevice('dev-1');
    expect(cache.isDeviceActive('dev-1')).toBe(false);
    expect(cache.isSessionActive('dev-1', 'huge')).toBe(false);
    expect(cache.recordSession('dev-1', 'uncached', inFlightUncachedOnDev1)).toBe(false);
    expect(cache.recordDevice('dev-1', inFlightUncachedOnDev1)).toBe(false);
    expect(cache.isSessionActive('dev-2', 'other')).toBe(true);

    const staleS1 = cache.begin();
    cache.clearSession('dev-3', 's1');
    cache.clearSession('dev-3', 's2');
    cache.clearSession('dev-3', 's3');
    expect(cache.recordSession('dev-3', 's1', staleS1)).toBe(false);
    expect(cache.recordSession('dev-3', 's1', cache.begin())).toBe(true);

    clock += 60_000;
    expect(cache.isSessionActive('dev-3', 's1')).toBe(false);
    expect(cache.recordSession('dev-3', 's1', cache.begin())).toBe(true);

    let valid = false;
    expect(cache.recordSession('dev-3', 's4', cache.begin(), { isValid: () => valid })).toBe(false);
    valid = true;
    expect(cache.recordSession('dev-3', 's4', cache.begin(), { isValid: () => valid })).toBe(true);
    valid = false;
    expect(cache.isSessionActive('dev-3', 's4')).toBe(false);
  });

  it('suppresses consecutive identical transient failure logs per device until code changes, fence advances, or device recovers', () => {
    const cache = createHistoryPrefetchNegativeCache({ maxEntries: 2 });
    const fence = cache.begin();
    expect(cache.noteTransientFailure('dev-1', 'abort:INVOKE_TIMEOUT', fence)).toBe(true);
    expect(cache.noteTransientFailure('dev-1', 'abort:INVOKE_TIMEOUT', fence)).toBe(false);
    expect(cache.noteTransientFailure('dev-1', 'abort:OFFLINE', fence)).toBe(true);
    expect(cache.noteTransientFailure('dev-1', 'abort:OFFLINE', fence)).toBe(false);

    cache.clearDeviceCapability('dev-1');
    expect(cache.noteTransientFailure('dev-1', 'abort:OFFLINE', fence)).toBe(false);
    expect(cache.noteTransientFailure('dev-1', 'abort:OFFLINE', cache.begin())).toBe(true);

    cache.clearDevice('dev-1');
    expect(cache.noteTransientFailure('dev-1', 'abort:OFFLINE', cache.begin())).toBe(true);

    expect(cache.noteTransientFailure('dev-2', 'abort:INVOKE_TIMEOUT')).toBe(true);
    expect(cache.noteTransientFailure('dev-3', 'abort:INVOKE_TIMEOUT')).toBe(true);
    expect(cache.noteTransientFailure('dev-1', 'abort:OFFLINE')).toBe(true);
  });
});
