import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController } from '../historyViewController.js';
import type { HistoryMessageSource, HistoryViewPage, HistoryWorkPatch } from '../historyView.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeMessagePage(
  ids: readonly number[],
  hasMore = false,
  nextCursor: string | null = hasMore && ids.length > 0 ? String(ids[0]) : null,
): HistoryViewPage<HistoryMessageSource> {
  return {
    version: 1,
    items: ids.map((id) => ({
      type: 'messages',
      key: `m-${id}`,
      messages: [{
        id: String(id),
        clientId: `c-${id}`,
        role: 'assistant',
        content: `msg-${id}`,
        createdAt: new Date(1700000000000 + id * 1000).toISOString(),
      }],
    })),
    hasMore,
    nextCursor,
  };
}

function makeWorkPage(id: number, revision: string): HistoryViewPage<HistoryMessageSource> {
  return {
    version: 1,
    items: [{
      type: 'work',
      key: `w-${id}`,
      summary: {
        key: `w-${id}`,
        firstMessageId: String(id),
        lastMessageId: String(id),
        startedAtMs: 1700000000000 + id * 1000,
        endedAtMs: 1700000000000 + id * 1000,
        isStreaming: false,
        messageCount: 1,
        toolCount: 1,
        revision,
      },
    }],
    hasMore: false,
    nextCursor: null,
  };
}

describe('HistoryViewController scoped fresh-key coalescing', () => {
  it('never coalesces a post-subscribe freshKey read onto a pre-subscribe earlyPage read', async () => {
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });

    const earlyRead = view.refreshLatest();
    const subscribedRead = view.refreshLatest('owner:1:d1:s1:epoch1:sub10');
    expect(page).toHaveBeenCalledTimes(1);

    first.resolve(makeMessagePage([1]));
    await earlyRead;
    expect(page).toHaveBeenCalledTimes(2);

    second.resolve(makeMessagePage([1, 2]));
    const receipt = await subscribedRead;
    expect(receipt).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']);
    expect(view.getSnapshot().stale).toBe(false);
  });

  it('does not coalesce across different connection epochs or subscription identities', async () => {
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });

    const oldEpochRead = view.refresh(false, 'owner:1:d1:s1:epoch1:sub10');
    const newEpochRead = view.refreshLatest('owner:1:d1:s1:epoch2:sub11');
    expect(page).toHaveBeenCalledTimes(1);

    first.resolve(makeMessagePage([1]));
    await oldEpochRead;
    expect(page).toHaveBeenCalledTimes(2);

    second.resolve(makeMessagePage([1, 2]));
    const receipt = await newEpochRead;
    expect(receipt).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']);
  });

  it('coalesces matching freshKey reads in both orders and preserves readReceipt without extra reads', async () => {
    for (const order of ['refresh-first', 'latest-first', 'sequential-handoff'] as const) {
      const first = deferred<HistoryViewPage<HistoryMessageSource>>();
      const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
        .mockImplementationOnce(() => first.promise);
      const view = new HistoryViewController({
        page,
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
        refreshOnResume: false,
      });
      const key = 'owner:1:d1:s1:epoch1:sub10';

      if (order === 'refresh-first') {
        const recovery = view.refresh(false, key);
        const detail = view.refreshLatest(key);
        first.resolve(makeMessagePage([1, 2]));
        const [, receipt] = await Promise.all([recovery, detail]);
        expect(page).toHaveBeenCalledTimes(1);
        expect(receipt).toBe(view.getSnapshot().readReceipt);
      } else if (order === 'latest-first') {
        const detail = view.refreshLatest(key);
        const recovery = view.refresh(false, key);
        first.resolve(makeMessagePage([1, 2]));
        const [receipt] = await Promise.all([detail, recovery]);
        expect(page).toHaveBeenCalledTimes(1);
        expect(receipt).toBe(view.getSnapshot().readReceipt);
      } else {
        const recovery = view.refresh(false, key);
        first.resolve(makeMessagePage([1, 2]));
        await recovery;
        const receipt = await view.refreshLatest(key);
        expect(page).toHaveBeenCalledTimes(1);
        expect(receipt).toBe(view.getSnapshot().readReceipt);
      }
      expect(view.getSnapshot()).toMatchObject({ ready: true, stale: false, error: null });
    }
  });

  it('blocks coalescing when invalidate, repeated invalidate, applyWorkPatch, or cold-start noteRemoteChange fires in flight', async () => {
    vi.useFakeTimers();
    try {
      for (const trigger of ['invalidate', 'double-invalidate', 'work-patch', 'cold-start-note'] as const) {
        const first = deferred<HistoryViewPage<HistoryMessageSource>>();
        const second = deferred<HistoryViewPage<HistoryMessageSource>>();
        const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
          .mockImplementationOnce(() => first.promise)
          .mockImplementationOnce(() => second.promise);
        const view = new HistoryViewController({
          page,
          details: vi.fn(),
          expanded: vi.fn(async () => undefined),
          refreshOnResume: false,
        });
        const key = 'owner:1:d1:s1:epoch1:sub10';

        if (trigger === 'double-invalidate') {
          view.invalidate();
        }
        const readOne = view.refresh(false, key);
        if (trigger === 'invalidate' || trigger === 'double-invalidate') {
          view.invalidate();
        } else if (trigger === 'work-patch') {
          const patch: HistoryWorkPatch = {
            version: 1,
            sessionId: 's1',
            baseRevision: 'rev-old',
            item: makeWorkPage(1, 'rev-new').items[0] as HistoryWorkPatch['item'],
          };
          view.applyWorkPatch(patch);
        } else {
          expect(view.getSnapshot().ready).toBe(false);
          view.noteRemoteChange();
        }

        const readTwo = view.refreshLatest(key);
        first.resolve(makeMessagePage([1]));
        await readOne;
        expect(page).toHaveBeenCalledTimes(2);

        second.resolve(makeMessagePage([1, 2]));
        const receipt = await readTwo;
        expect(receipt).toBe(view.getSnapshot().readReceipt);
        expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-fetches instead of returning stale snapshot when remote change arrives after freshKey callers already joined in flight', async () => {
    vi.useFakeTimers();
    try {
      for (const trigger of ['cold-start-note', 'invalidate', 'work-patch'] as const) {
        const first = deferred<HistoryViewPage<HistoryMessageSource>>();
        const second = deferred<HistoryViewPage<HistoryMessageSource>>();
        const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
          .mockImplementationOnce(() => first.promise)
          .mockImplementationOnce(() => second.promise);
        const view = new HistoryViewController({
          page,
          details: vi.fn(),
          expanded: vi.fn(async () => undefined),
          refreshOnResume: false,
        });
        const key = 'owner:1:d1:s1:epoch1:sub10';

        expect(view.getSnapshot().ready).toBe(false);
        const readOne = view.refresh(false, key);
        const readTwo = view.refreshLatest(key);
        const readThree = view.refreshLatest(key);
        expect(page).toHaveBeenCalledTimes(1);

        if (trigger === 'cold-start-note') {
          view.noteRemoteChange();
        } else if (trigger === 'invalidate') {
          view.invalidate();
        } else {
          const patch: HistoryWorkPatch = {
            version: 1,
            sessionId: 's1',
            baseRevision: 'rev-old',
            item: makeWorkPage(1, 'rev-new').items[0] as HistoryWorkPatch['item'],
          };
          view.applyWorkPatch(patch);
        }

        let readTwoSettled = false;
        void readTwo.then(() => { readTwoSettled = true; });
        first.resolve(makeMessagePage([1]));
        await readOne;
        await Promise.resolve();
        expect(readTwoSettled).toBe(false);
        expect(page).toHaveBeenCalledTimes(2);

        second.resolve(makeMessagePage([1, 2]));
        const [receiptTwo, receiptThree] = await Promise.all([readTwo, readThree]);
        expect(receiptTwo).toBe(view.getSnapshot().readReceipt);
        expect(receiptThree).toBe(view.getSnapshot().readReceipt);
        expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']);

        await vi.advanceTimersByTimeAsync(1000);
        expect(page).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('never reuses an in-flight or committed read after reset', async () => {
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const third = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });
    const key = 'owner:1:d1:s1:epoch1:sub10';

    const oldRead = view.refresh(false, key);
    view.reset();
    const afterReset = view.refreshLatest(key);
    first.resolve(makeMessagePage([99]));
    await oldRead;
    second.resolve(makeMessagePage([]));
    third.resolve(makeMessagePage([]));
    const receipt = await afterReset;
    expect(receipt).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().items).toEqual([]);
  });

  it('keeps older pagination and latest freshKey reads isolated in both directions', async () => {
    const initial = makeMessagePage([4, 5], true, '4');
    const olderDeferred = deferred<HistoryViewPage<HistoryMessageSource>>();
    const latestDeferred = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce((before) => {
        expect(before).toBe('4');
        return olderDeferred.promise;
      })
      .mockImplementationOnce((before) => {
        expect(before).toBeUndefined();
        return latestDeferred.promise;
      });
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });
    const key1 = 'owner:1:d1:s1:epoch1:sub10';
    const key2 = 'owner:1:d1:s1:epoch2:sub11';

    await view.refresh(false, key1);
    const olderRead = view.refresh(true);
    const latestRead = view.refreshLatest(key1);
    expect(page).toHaveBeenCalledTimes(2);

    olderDeferred.resolve(makeMessagePage([2, 3], true, '2'));
    await olderRead;
    expect(page).toHaveBeenCalledTimes(3);

    latestDeferred.resolve(makeMessagePage([4, 5, 6], true, '4'));
    const receipt = await latestRead;
    expect(receipt).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-2', 'm-3', 'm-4', 'm-5', 'm-6']);

    const latestSecond = deferred<HistoryViewPage<HistoryMessageSource>>();
    const olderSecond = deferred<HistoryViewPage<HistoryMessageSource>>();
    page.mockImplementationOnce((before) => {
      expect(before).toBeUndefined();
      return latestSecond.promise;
    }).mockImplementationOnce((before) => {
      expect(before).toBe('2');
      return olderSecond.promise;
    });
    const reverseLatest = view.refreshLatest(key2);
    const reverseOlder = view.refresh(true);
    expect(page).toHaveBeenCalledTimes(4);
    latestSecond.resolve(makeMessagePage([4, 5, 6, 7], true, '4'));
    await reverseLatest;
    expect(page).toHaveBeenCalledTimes(5);
    olderSecond.resolve(makeMessagePage([1], false, null));
    await reverseOlder;
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7']);
  });

  it('bypasses coalescing on explicit boolean fresh=true force refresh', async () => {
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const third = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });
    const key = 'owner:1:d1:s1:epoch1:sub10';

    const scoped = view.refresh(false, key);
    const forcedDuringFlight = view.refreshLatest(true);
    first.resolve(makeMessagePage([1]));
    await scoped;
    expect(page).toHaveBeenCalledTimes(2);
    second.resolve(makeMessagePage([1, 2]));
    const forcedReceipt = await forcedDuringFlight;
    expect(forcedReceipt).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']);

    const forcedAfterCommit = view.refreshLatest(true);
    third.resolve(makeMessagePage([1, 2, 3]));
    await forcedAfterCommit;
    expect(page).toHaveBeenCalledTimes(3);
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2', 'm-3']);
  });

  it('recovers cleanly after transient failure and downgrades cleanly on UNSUPPORTED_CAPABILITY', async () => {
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });
    const key = 'owner:1:d1:s1:epoch1:sub10';

    const r1 = view.refresh(false, key);
    const r2 = view.refreshLatest(key);
    first.reject(new Error('[INVOKE_TIMEOUT] timed out'));
    const [, failedReceipt] = await Promise.all([r1, r2]);
    expect(failedReceipt).toBeUndefined();
    expect(view.getSnapshot().loading).toBe(false);
    expect(view.getSnapshot().error).toBeTruthy();

    const retry = view.refreshLatest(key);
    second.resolve(makeMessagePage([1]));
    const okReceipt = await retry;
    expect(page).toHaveBeenCalledTimes(2);
    expect(okReceipt).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().error).toBeNull();

    const unsupported = deferred<HistoryViewPage<HistoryMessageSource>>();
    page.mockImplementationOnce(() => unsupported.promise);
    const u1 = view.refresh(false, 'owner:1:d1:s1:epoch2:sub11');
    const u2 = view.refreshLatest('owner:1:d1:s1:epoch2:sub11');
    unsupported.reject(new Error('[UNSUPPORTED_CAPABILITY] legacy host'));
    const [, unsupportedReceipt] = await Promise.all([u1, u2]);
    expect(unsupportedReceipt).toBeUndefined();
    expect(String(view.getSnapshot().error)).toContain('UNSUPPORTED_CAPABILITY');
    expect(await view.refreshLatest('owner:1:d1:s1:epoch2:sub11')).toBeUndefined();
    expect(page).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['replacement starts before the debounce', true],
    ['replacement starts from the debounce', false],
  ] as const)('retries an invalidated latest read after %s fails', async (_name, startBeforeDebounce) => {
    vi.useFakeTimers();
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const third = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });
    const key = 'owner:1:d1:s1:epoch1:sub10';
    try {
      const initial = view.refreshLatest(key);
      first.resolve(makeMessagePage([1]));
      await initial;

      view.invalidate();
      let replacement: Promise<unknown> | undefined;
      if (startBeforeDebounce) {
        replacement = view.refreshLatest(key);
        expect(page).toHaveBeenCalledTimes(2);
      } else {
        await vi.advanceTimersByTimeAsync(500);
        expect(page).toHaveBeenCalledTimes(2);
      }

      const failure = new Error('[INVOKE_TIMEOUT] replacement timed out');
      second.reject(failure);
      if (replacement) await replacement;
      else await vi.waitFor(() => expect(view.getSnapshot().error).toBe(failure));
      expect(view.getSnapshot().error).toBe(failure);

      await vi.advanceTimersByTimeAsync(500);
      expect(page).toHaveBeenCalledTimes(3);
      third.resolve(makeMessagePage([1, 2]));
      await vi.waitFor(() => expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']));
      expect(view.getSnapshot()).toMatchObject({ loading: false, stale: false, error: null });

      await vi.advanceTimersByTimeAsync(1000);
      expect(page).toHaveBeenCalledTimes(3);
    } finally {
      view.setActive(false);
      vi.useRealTimers();
    }
  });

  it('backs off transient invalidated latest failures and stops after the retry budget', async () => {
    vi.useFakeTimers();
    let view: HistoryViewController<HistoryMessageSource> | undefined;
    try {
      const pages = Array.from({ length: 5 }, () => deferred<HistoryViewPage<HistoryMessageSource>>());
      const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
        .mockImplementationOnce(() => pages[0].promise)
        .mockImplementationOnce(() => pages[1].promise)
        .mockImplementationOnce(() => pages[2].promise)
        .mockImplementationOnce(() => pages[3].promise)
        .mockImplementationOnce(() => pages[4].promise);
      view = new HistoryViewController({
        page,
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
        refreshOnResume: false,
      });
      const key = 'owner:1:d1:s1:epoch1:sub10';

      const initial = view.refreshLatest(key);
      pages[0].resolve(makeMessagePage([1]));
      await initial;

      view.invalidate();
      await vi.advanceTimersByTimeAsync(500);
      expect(page).toHaveBeenCalledTimes(2);

      const firstFailure = new Error('[INVOKE_TIMEOUT] first replacement timed out');
      pages[1].reject(firstFailure);
      await vi.advanceTimersByTimeAsync(0);
      expect(view.getSnapshot().error).toBe(firstFailure);

      await vi.advanceTimersByTimeAsync(499);
      expect(page).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(page).toHaveBeenCalledTimes(3);

      const secondFailure = new Error('[INVOKE_TIMEOUT] second replacement timed out');
      pages[2].reject(secondFailure);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(999);
      expect(page).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(page).toHaveBeenCalledTimes(4);

      const thirdFailure = new Error('[INVOKE_TIMEOUT] third replacement timed out');
      pages[3].reject(thirdFailure);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1999);
      expect(page).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(page).toHaveBeenCalledTimes(5);

      pages[4].reject(new Error('[INVOKE_TIMEOUT] retry budget exhausted'));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(page).toHaveBeenCalledTimes(5);
    } finally {
      view?.setActive(false);
      vi.useRealTimers();
    }
  });

  it('does not automatically retry an invalidated latest read after a terminal error', async () => {
    vi.useFakeTimers();
    let view: HistoryViewController<HistoryMessageSource> | undefined;
    try {
      const first = deferred<HistoryViewPage<HistoryMessageSource>>();
      const second = deferred<HistoryViewPage<HistoryMessageSource>>();
      const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      view = new HistoryViewController({
        page,
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
        refreshOnResume: false,
      });
      const initial = view.refreshLatest('owner:1:d1:s1:epoch1:sub10');
      first.resolve(makeMessagePage([1]));
      await initial;

      view.invalidate();
      await vi.advanceTimersByTimeAsync(500);
      expect(page).toHaveBeenCalledTimes(2);
      const terminalFailure = Object.assign(new Error('[INTERNAL] history storage failed'), { code: 'INTERNAL' });
      second.reject(terminalFailure);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(page).toHaveBeenCalledTimes(2);
      expect(view.getSnapshot().error).toBe(terminalFailure);
    } finally {
      view?.setActive(false);
      vi.useRealTimers();
    }
  });

  it('does not retry an invalidated latest read after an unavailable error', async () => {
    vi.useFakeTimers();
    const first = deferred<HistoryViewPage<HistoryMessageSource>>();
    const second = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
    });
    try {
      const initial = view.refreshLatest('owner:1:d1:s1:epoch1:sub10');
      first.resolve(makeMessagePage([1]));
      await initial;

      view.invalidate();
      const replacement = view.refreshLatest('owner:1:d1:s1:epoch1:sub10');
      second.reject(new Error('[CHANNEL_NOT_ALLOWED] history is unavailable'));
      await replacement;
      await vi.advanceTimersByTimeAsync(5000);
      expect(page).toHaveBeenCalledTimes(2);
    } finally {
      view.setActive(false);
      vi.useRealTimers();
    }
  });

  it('keeps two-phase gap bridge single-run without duplicate reads when coalesced', async () => {
    const latest = deferred<HistoryViewPage<HistoryMessageSource>>();
    const bridge = deferred<HistoryViewPage<HistoryMessageSource>>();
    const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
      .mockResolvedValueOnce(makeMessagePage([1, 2], false, null))
      .mockImplementationOnce((before) => {
        expect(before).toBeUndefined();
        return latest.promise;
      })
      .mockImplementationOnce((before) => {
        expect(before).toBe('5');
        return bridge.promise;
      });
    const view = new HistoryViewController({
      page,
      details: vi.fn(),
      expanded: vi.fn(async () => undefined),
      refreshOnResume: false,
      publishLatestBeforeGap: true,
      maxGapPages: 4,
    });

    await view.refresh();
    view.setActive(false);
    view.setActive(true);
    const key = 'owner:1:d1:s1:epoch1:sub12';
    const recovery = view.refresh(false, key);
    const detail = view.refreshLatest(key);
    latest.resolve(makeMessagePage([5, 6], true, '5'));
    const [, receipt] = await Promise.all([recovery, detail]);
    expect(receipt).toBe(view.getSnapshot().readReceipt);
    expect(view.isBridgingGap()).toBe(true);
    expect(page).toHaveBeenCalledTimes(3);

    bridge.resolve(makeMessagePage([2, 3, 4], true, '2'));
    await vi.waitFor(() => expect(view.isBridgingGap()).toBe(false));
    expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6']);
  });

  it('discards stale generation reads across active and networkAvailable flicker', async () => {
    for (const flicker of ['active', 'network'] as const) {
      const first = deferred<HistoryViewPage<HistoryMessageSource>>();
      const second = deferred<HistoryViewPage<HistoryMessageSource>>();
      const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      const view = new HistoryViewController({
        page,
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
        refreshOnResume: false,
      });
      const key = 'owner:1:d1:s1:epoch1:sub10';

      const staleRead = view.refresh(false, key);
      if (flicker === 'active') {
        view.setActive(false);
        view.setActive(true);
      } else {
        view.setNetworkAvailable(false);
        view.setNetworkAvailable(true);
      }
      const freshRead = view.refreshLatest(key);
      first.resolve(makeMessagePage([1]));
      await staleRead;
      second.resolve(makeMessagePage([1, 2]));
      const receipt = await freshRead;
      expect(page).toHaveBeenCalledTimes(2);
      expect(receipt).toBe(view.getSnapshot().readReceipt);
      expect(view.getSnapshot()).toMatchObject({ ready: true, loading: false, stale: false, error: null });
      expect(view.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']);
    }
  });

  it('coalesces normal invalidations at 100ms while preserving 500ms retry backoff', async () => {
    vi.useFakeTimers();
    let view: HistoryViewController<HistoryMessageSource> | undefined;
    try {
      const first = deferred<HistoryViewPage<HistoryMessageSource>>();
      const second = deferred<HistoryViewPage<HistoryMessageSource>>();
      const third = deferred<HistoryViewPage<HistoryMessageSource>>();
      const page = vi.fn<(_before?: string) => Promise<HistoryViewPage<HistoryMessageSource>>>()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise)
        .mockImplementationOnce(() => third.promise);
      view = new HistoryViewController({
        page,
        details: vi.fn(),
        expanded: vi.fn(async () => undefined),
        refreshOnResume: false,
      });

      const initial = view.refreshLatest('owner:1:d1:s1:epoch1:sub10');
      first.resolve(makeMessagePage([1]));
      await initial;

      view.invalidate();
      view.invalidate();
      await vi.advanceTimersByTimeAsync(99);
      expect(page).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(page).toHaveBeenCalledTimes(2);

      second.reject(new Error('[INVOKE_TIMEOUT] replacement timed out'));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(499);
      expect(page).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(page).toHaveBeenCalledTimes(3);

      third.resolve(makeMessagePage([1, 2]));
      await vi.waitFor(() => expect(view!.getSnapshot().items.map((item) => item.key)).toEqual(['m-1', 'm-2']));
    } finally {
      view?.setActive(false);
      vi.useRealTimers();
    }
  });
});
