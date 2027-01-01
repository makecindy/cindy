import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { HistoryViewController } from '../historyViewController.js';
import type { HistoryMessageSource, HistoryViewPage } from '../historyView.js';

const page: HistoryViewPage<HistoryMessageSource> = {
  version: 1, items: [], hasMore: true, nextCursor: 'older',
};

function fixture() {
  const transport = { page: vi.fn(async () => page), details: vi.fn(), expanded: vi.fn(async () => undefined) };
  const view = new HistoryViewController(transport);
  return { view, transport };
}

describe('history read coverage', () => {
  it.each(['join', 'same-time', 'failure', 'blur', 'repeated-cursor'] as const)('keeps the cached reading window until a disconnected refresh settles (%s)', async (outcome) => {
    const makePage = (ids: number[], hasMore = true): HistoryViewPage<HistoryMessageSource> => ({
      version: 1, items: ids.map(id => ({ type: 'messages', key: String(id), messages: [{
        id: String(id), clientId: String(id), role: 'user', content: String(id),
        createdAt: new Date(1700000000000 + (outcome === 'same-time' ? 0 : id * 1000)).toISOString(),
      }] })), hasMore, nextCursor: hasMore ? String(ids[0]) : null,
    });
    let finish!: (page: HistoryViewPage<HistoryMessageSource>) => void;
    let fail!: (error: Error) => void;
    const read = vi.fn().mockResolvedValueOnce(makePage([1, 2, 3], false))
      .mockResolvedValueOnce(makePage([7, 8]))
      .mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const view = new HistoryViewController<HistoryMessageSource>({ page: read, details: vi.fn(), expanded: vi.fn(async () => undefined) });
    await view.refresh();
    const visible: string[][] = [];
    view.subscribe(() => visible.push(view.getSnapshot().items.map(item => item.key)));
    const pending = view.refresh();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3), { interval: 1 });
    expect(view.getSnapshot().items.map(item => item.key)).toEqual(['1', '2', '3']);
    if (outcome === 'blur') view.setActive(false);
    if (outcome === 'failure') fail(new Error('temporary read failure'));
    else finish(outcome === 'repeated-cursor' ? makePage([7, 8]) : makePage([3, 4, 5, 6]));
    await pending;
    expect(view.getSnapshot().items.map(item => item.key)).toEqual(outcome === 'join' || outcome === 'same-time'
      ? ['1', '2', '3', '4', '5', '6', '7', '8'] : ['1', '2', '3']);
    expect(visible.every(items => items[0] === '1')).toBe(true);
    expect(view.getSnapshot().hasMore).toBe(false);
    if (outcome === 'failure' || outcome === 'repeated-cursor') expect(view.getSnapshot().error).toBeTruthy();
  });
  it('reports when the latest page was last read and whether a latest read is in flight', async () => {
    const { view, transport } = fixture();
    expect(view.latestReadStartedAt()).toBe(0);
    expect(view.isReadingLatest()).toBe(false);
    let finish!: (value: typeof page) => void;
    transport.page.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const before = Date.now();
    const latest = view.refresh();
    expect(view.isReadingLatest()).toBe(true);
    expect(view.latestReadStartedAt()).toBeGreaterThanOrEqual(before);
    finish(page);
    await latest;
    expect(view.isReadingLatest()).toBe(false);
    const startedAt = view.latestReadStartedAt();
    transport.page.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const older = view.refresh(true);
    expect(view.isReadingLatest()).toBe(false);
    expect(view.latestReadStartedAt()).toBe(startedAt);
    finish(page);
    await older;
  });

  it('stamps a latest read as certified only after it was applied', async () => {
    const { view, transport } = fixture();
    expect(view.latestReadOkStartedAt()).toBe(0);
    transport.page.mockRejectedValueOnce(new Error('link hiccup'));
    await view.refresh();
    expect(view.latestReadStartedAt()).toBeGreaterThan(0);
    expect(view.latestReadOkStartedAt()).toBe(0);
    await view.refresh();
    expect(view.latestReadOkStartedAt()).toBe(view.latestReadStartedAt());
  });
});

describe('history pagination feedback', () => {
  it('keeps initial and repeated background reads silent, including a queued older page', async () => {
    const { view, transport } = fixture();
    const feedback: boolean[] = [];
    view.subscribe(() => feedback.push(view.isLoadingOlder()));
    await view.refresh();
    for (let index = 0; index < 3; index++) await view.refresh();
    expect(feedback.every((loading) => !loading)).toBe(true);

    let finish!: (value: typeof page) => void;
    transport.page.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const refresh = view.refresh();
    const older = view.refresh(true);
    expect(view.getSnapshot().loading).toBe(true);
    expect(view.isLoadingOlder()).toBe(false);
    finish(page);
    await refresh; await older;
    expect(feedback.slice(-4)).toEqual([false, false, true, false]);
    expect(transport.page).toHaveBeenLastCalledWith('older');
  });

  it.each(['failure', 'offline', 'blur', 'reset'] as const)('clears pagination feedback after %s', async (end) => {
    const { view, transport } = fixture();
    await view.refresh();
    let finish!: (value: typeof page) => void;
    let fail!: (error: Error) => void;
    transport.page.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const older = view.refresh(true);
    expect(view.isLoadingOlder()).toBe(true);
    if (end === 'failure') fail(new Error('unavailable'));
    else {
      if (end === 'offline') view.setNetworkAvailable(false);
      if (end === 'blur') view.setActive(false);
      if (end === 'reset') view.reset();
      expect(view.isLoadingOlder()).toBe(false);
      finish(page);
    }
    await older;
    expect(view.isLoadingOlder()).toBe(false);
  });

  it('reports a failed read with its error code and without the error text', async () => {
    const diagnostic = vi.fn();
    const transport = {
      page: vi.fn(async (): Promise<typeof page> => { throw new Error('[DEVICE_LINK_TIMEOUT] /Users/alice/secret.txt'); }),
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      diagnostic,
    };
    const view = new HistoryViewController(transport);
    await view.refresh();
    transport.page.mockRejectedValueOnce(new Error(
      "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_NOT_CONNECTED] secret detail"));
    await view.refresh();
    transport.page.mockRejectedValueOnce(new Error('connection reset by peer [DEVICE_LINK_TIMEOUT]'));
    await view.refresh();

    const failures = diagnostic.mock.calls.map(([event]) => event).filter((event) => event.source === 'failed');
    expect(failures.map((event) => event.failure)).toEqual([
      { read: 'latest', code: 'DEVICE_LINK_TIMEOUT' },
      { read: 'latest', code: 'DEVICE_LINK_NOT_CONNECTED' },
      { read: 'latest', code: 'UNKNOWN' },
    ]);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('secret');
    expect(view.getSnapshot().error).toBeTruthy();
  });
});

describe('history reading window properties from fix history', () => {
  type HostItem = { source: string; key: string; at: number; work: boolean };
  type Op = { kind: 'append'; count: number; sameTime: boolean } | { kind: 'latest' } | { kind: 'older' }
    | { kind: 'complete'; index: number };

  const toViewItem = (item: HostItem): HistoryViewPage<HistoryMessageSource>['items'][number] => item.work
    ? { type: 'work', key: item.key, summary: { key: item.key, firstMessageId: item.source, lastMessageId: item.source,
      startedAtMs: item.at, endedAtMs: item.at, isStreaming: item.key.startsWith('run:'), messageCount: 1, toolCount: 1,
      revision: item.key } }
    : { type: 'messages', key: item.key, messages: [{ id: item.source, clientId: `c-${item.source}`, role: 'assistant',
      content: item.source, createdAt: new Date(item.at).toISOString() }] };
  const sourceOf = (item: HistoryViewPage<HistoryMessageSource>['items'][number]) => item.type === 'work'
    ? item.summary.firstMessageId : item.messages[0].id;

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('append' as const), count: fc.integer({ min: 1, max: 6 }), sameTime: fc.boolean() }) },
    { weight: 3, arbitrary: fc.constant({ kind: 'latest' as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: 'older' as const }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('complete' as const), index: fc.nat() }) },
  );

  it('keeps a contiguous, gap-free window of the append-only host history across refreshes', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 6 }),
      fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 8 }),
      fc.array(opArb, { minLength: 1, maxLength: 12 }),
      fc.boolean(),
      async (initial, pageSizes, ops, sameTimeStart) => {
        const host: HostItem[] = [];
        let clock = 1_700_000_000_000;
        const append = (count: number, sameTime: boolean) => {
          for (let index = 0; index < count; index += 1) {
            if (!sameTime) clock += 1000;
            const n = host.length;
            const work = n % 3 === 1;
            host.push({ source: `m${n}`, key: work ? `run:m${n}` : `msg:m${n}`, at: clock, work });
          }
        };
        append(initial, sameTimeStart);
        let reads = 0;
        const page = vi.fn(async (before?: string): Promise<HistoryViewPage<HistoryMessageSource>> => {
          const size = pageSizes[reads++ % pageSizes.length];
          const end = before === undefined ? host.length : Number(before);
          const start = Math.max(0, end - size);
          return { version: 1, items: host.slice(start, end).map(toViewItem), hasMore: start > 0,
            nextCursor: start > 0 ? String(start) : null };
        });
        const view = new HistoryViewController<HistoryMessageSource>({ page, details: vi.fn(), expanded: vi.fn(async () => undefined) });
        let windowStart = Number.POSITIVE_INFINITY;
        for (const op of [{ kind: 'latest' } as Op, ...ops]) {
          if (op.kind === 'append') { append(op.count, op.sameTime); continue; }
          if (op.kind === 'complete') {
            const item = host[op.index % host.length];
            if (item.work) item.key = item.key.replace(/^run:/, 'done:');
            continue;
          }
          await view.refresh(op.kind === 'older');
          const snapshot = view.getSnapshot();
          expect(snapshot.error).toBeNull();
          const sources = snapshot.items.map(sourceOf);
          const start = host.findIndex((item) => item.source === sources[0]);
          expect(sources).toEqual(host.slice(start, start + sources.length).map((item) => item.source));
          if (op.kind === 'latest') expect(start + sources.length).toBe(host.length);
          expect(snapshot.hasMore).toBe(start > 0);
          expect(snapshot.nextCursor).toBe(start > 0 ? String(start) : null);
          expect(start).toBeLessThanOrEqual(windowStart);
          windowStart = start;
        }
      },
    ), { seed: 0x6a01, numRuns: 300 });
  });

  it('cancels pending refresh and expansion-loop release timers on reset and deactivation', async () => {
    vi.useFakeTimers();
    try {
      const { view, transport } = fixture();
      await view.refresh();
      expect(transport.page).toHaveBeenCalledTimes(1);

      view.invalidate();
      expect(vi.getTimerCount()).toBe(1);

      view.reset();
      expect(vi.getTimerCount()).toBe(0);
      await Promise.resolve();
      await Promise.resolve();

      const releaseA = view.retainExpanded(['work-a']);
      releaseA();
      expect(vi.getTimerCount()).toBe(1);
      view.setActive(false);
      expect(vi.getTimerCount()).toBe(0);

      view.setActive(true);
      await Promise.resolve();
      await Promise.resolve();
      const releaseB = view.retainExpanded(['work-b']);
      releaseB();
      expect(vi.getTimerCount()).toBe(1);
      view.reset();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
