import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionPrRef } from '@/lib/gitContext.types';
import { PR_STATUS_REFRESH_INTERVAL_MS } from '@/lib/prStatus';
import {
  LOCAL_OVERLOAD_BACKOFF_BASE_MS,
  LOCAL_OVERLOAD_BACKOFF_MAX_MS,
  computeExponentialBackoffMs,
  createLocalPrRefsScheduler,
  isDbWorkerQueueOverloadedError,
} from '../localPrRefsScheduler';

function makeRef(sessionId: string, prNumber = 1): SessionPrRef {
  return {
    id: `pr-${sessionId}-${prNumber}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
  };
}

function makeOverloadError(message = 'db worker RPC queue overloaded: 2048 pending') {
  const err = new Error(message) as Error & { code?: string };
  err.code = 'DB_TRANSPORT_NOT_SENT';
  return err;
}

describe('isDbWorkerQueueOverloadedError', () => {
  it('detects DB worker queue overload errors and excludes transport-closed errors', () => {
    expect(isDbWorkerQueueOverloadedError(makeOverloadError())).toBe(true);
    expect(
      isDbWorkerQueueOverloadedError(
        new Error("Error invoking remote method 'git-context:pr-refs:list': Error: db worker RPC queue overloaded"),
      ),
    ).toBe(true);
    expect(isDbWorkerQueueOverloadedError({ code: 'DB_TRANSPORT_NOT_SENT' })).toBe(true);

    const closed = new Error('db worker transport is closed') as Error & { code?: string };
    closed.code = 'DB_TRANSPORT_NOT_SENT';
    expect(isDbWorkerQueueOverloadedError(closed)).toBe(false);
    expect(isDbWorkerQueueOverloadedError(new Error('IPC unavailable'))).toBe(false);
  });

  it('caps exponential backoff cleanly', () => {
    expect(computeExponentialBackoffMs(1, 2_000, 60_000)).toBe(2_000);
    expect(computeExponentialBackoffMs(2, 2_000, 60_000)).toBe(4_000);
    expect(computeExponentialBackoffMs(5, 2_000, 60_000)).toBe(32_000);
    expect(computeExponentialBackoffMs(6, 2_000, 60_000)).toBe(60_000);
    expect(computeExponentialBackoffMs(12, 2_000, 60_000)).toBe(60_000);
  });
});

describe('createLocalPrRefsScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces push bursts under the concurrency cap and replays a push that arrives mid-flight', async () => {
    const deferred = new Map<string, Array<{ resolve: (refs: SessionPrRef[]) => void }>>();
    const started: string[] = [];
    const results = new Map<string, SessionPrRef[]>();
    const scheduler = createLocalPrRefsScheduler({
      maxConcurrency: 2,
      getOwnerGen: () => 0,
      isActive: () => true,
      isWindowHidden: () => false,
      isWindowFocused: () => true,
      isScoped: () => false,
      hasLocalConsumer: () => false,
      hasCachedRefs: (sid) => (results.get(sid)?.length ?? 0) > 0,
      hasRefreshError: () => false,
      listPrRefs: (sid) => {
        started.push(sid);
        return new Promise<SessionPrRef[]>((resolve) => {
          const list = deferred.get(sid) ?? [];
          list.push({ resolve });
          deferred.set(sid, list);
        });
      },
      onSuccess: (sid, refs) => {
        results.set(sid, refs);
      },
      onError: () => undefined,
    });

    scheduler.enqueuePush('s1');
    scheduler.enqueuePush('s2');
    scheduler.enqueuePush('s3');
    scheduler.enqueuePush('s3');
    scheduler.enqueuePush('s4');
    expect(started).toEqual(['s1', 's2']);

    scheduler.enqueuePush('s1');
    expect(started).toEqual(['s1', 's2']);

    deferred.get('s1')?.shift()?.resolve([makeRef('s1', 1)]);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(['s1', 's2', 's3']);

    deferred.get('s2')?.shift()?.resolve([makeRef('s2', 1)]);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(['s1', 's2', 's3', 's4']);

    deferred.get('s3')?.shift()?.resolve([makeRef('s3', 1)]);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(['s1', 's2', 's3', 's4', 's1']);

    deferred.get('s1')?.shift()?.resolve([makeRef('s1', 2)]);
    deferred.get('s4')?.shift()?.resolve([makeRef('s4', 1)]);
    await Promise.resolve();
    await Promise.resolve();
    expect(results.get('s1')?.map((r) => r.prNumber)).toEqual([2]);
  });

  it('uses an epoch-guarded single probe on DB overload so stale pre-overload completions cannot bypass backoff', async () => {
    vi.useFakeTimers();
    let now = 10_000;
    const consumers = new Set(['s1', 's2', 's3', 's4']);
    const failed = new Set<string>();
    const pendingCalls: Array<{
      sid: string;
      resolve: (refs: SessionPrRef[]) => void;
      reject: (err: unknown) => void;
    }> = [];

    const scheduler = createLocalPrRefsScheduler({
      maxConcurrency: 2,
      now: () => now,
      getOwnerGen: () => 0,
      isActive: () => true,
      isWindowHidden: () => false,
      isWindowFocused: () => true,
      isScoped: () => false,
      hasLocalConsumer: (sid) => consumers.has(sid),
      hasCachedRefs: () => false,
      hasRefreshError: (sid) => failed.has(sid),
      listPrRefs: (sid) =>
        new Promise<SessionPrRef[]>((resolve, reject) => {
          pendingCalls.push({ sid, resolve, reject });
        }),
      onSuccess: (sid) => {
        failed.delete(sid);
      },
      onError: (sid) => {
        failed.add(sid);
      },
    });

    scheduler.enqueueSession('s1');
    scheduler.enqueueSession('s2');
    scheduler.enqueueSession('s3');
    scheduler.enqueueSession('s4');
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2']);

    pendingCalls[0].reject(makeOverloadError());
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2']);

    pendingCalls[1].resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2']);

    now += LOCAL_OVERLOAD_BACKOFF_BASE_MS;
    await vi.advanceTimersByTimeAsync(LOCAL_OVERLOAD_BACKOFF_BASE_MS);
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2', 's3']);

    pendingCalls[2].reject(makeOverloadError());
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2', 's3']);

    now += LOCAL_OVERLOAD_BACKOFF_BASE_MS;
    await vi.advanceTimersByTimeAsync(LOCAL_OVERLOAD_BACKOFF_BASE_MS);
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2', 's3']);

    now += LOCAL_OVERLOAD_BACKOFF_BASE_MS;
    await vi.advanceTimersByTimeAsync(LOCAL_OVERLOAD_BACKOFF_BASE_MS);
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2', 's3', 's4']);

    pendingCalls[3].resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCalls.map((c) => c.sid)).toEqual(['s1', 's2', 's3', 's4', 's1', 's3']);

    scheduler.dispose();
  });

  it('pauses overload timers while hidden and resumes on show without losing queued reads', async () => {
    vi.useFakeTimers();
    let now = 5_000;
    let hidden = false;
    const consumers = new Set(['h1', 'h2']);
    const failed = new Set<string>();
    let failOverload = true;
    const called: string[] = [];

    const scheduler = createLocalPrRefsScheduler({
      maxConcurrency: 2,
      now: () => now,
      getOwnerGen: () => 0,
      isActive: () => true,
      isWindowHidden: () => hidden,
      isWindowFocused: () => !hidden,
      isScoped: () => false,
      hasLocalConsumer: (sid) => consumers.has(sid),
      hasCachedRefs: () => false,
      hasRefreshError: (sid) => failed.has(sid),
      listPrRefs: async (sid) => {
        called.push(sid);
        if (failOverload) throw makeOverloadError();
        return [];
      },
      onSuccess: (sid) => {
        failed.delete(sid);
      },
      onError: (sid) => {
        failed.add(sid);
      },
    });

    scheduler.enqueueSession('h1');
    scheduler.enqueueSession('h2');
    await Promise.resolve();
    await Promise.resolve();
    expect(called).toEqual(['h1', 'h2']);

    hidden = true;
    scheduler.onWindowHidden();
    now += LOCAL_OVERLOAD_BACKOFF_MAX_MS * 2;
    await vi.advanceTimersByTimeAsync(LOCAL_OVERLOAD_BACKOFF_MAX_MS * 2);
    expect(called).toEqual(['h1', 'h2']);

    failOverload = false;
    hidden = false;
    scheduler.onWindowShown();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(called).toEqual(['h1', 'h2', 'h1', 'h2']);

    scheduler.dispose();
  });

  it('backs off periodic retries on non-overload errors while allowing explicit non-periodic recovery', async () => {
    let now = 1_000;
    let shouldFail = true;
    const failed = new Set<string>();
    const called: string[] = [];

    const scheduler = createLocalPrRefsScheduler({
      now: () => now,
      getOwnerGen: () => 0,
      isActive: () => true,
      isWindowHidden: () => false,
      isWindowFocused: () => true,
      isScoped: () => false,
      hasLocalConsumer: () => true,
      hasCachedRefs: () => false,
      hasRefreshError: (sid) => failed.has(sid),
      listPrRefs: async (sid) => {
        called.push(sid);
        if (shouldFail) throw new Error('sqlite busy');
        return [];
      },
      onSuccess: (sid) => {
        failed.delete(sid);
      },
      onError: (sid) => {
        failed.add(sid);
      },
    });

    scheduler.enqueueSession('err-1', false);
    await Promise.resolve();
    await Promise.resolve();
    expect(called).toEqual(['err-1']);

    now += PR_STATUS_REFRESH_INTERVAL_MS;
    scheduler.enqueueSession('err-1', true);
    await Promise.resolve();
    expect(called).toEqual(['err-1']);

    now += PR_STATUS_REFRESH_INTERVAL_MS;
    scheduler.enqueueSession('err-1', true);
    await Promise.resolve();
    await Promise.resolve();
    expect(called).toEqual(['err-1', 'err-1']);

    shouldFail = false;
    scheduler.enqueueSession('err-1', false);
    await Promise.resolve();
    await Promise.resolve();
    expect(called).toEqual(['err-1', 'err-1', 'err-1']);
    expect(failed.has('err-1')).toBe(false);
  });

  it('preserves pending push tasks and active overload backoff across reconnect resets', async () => {
    vi.useFakeTimers();
    let now = 20_000;
    const called: string[] = [];
    const scheduler = createLocalPrRefsScheduler({
      now: () => now,
      getOwnerGen: () => 0,
      isActive: () => true,
      isWindowHidden: () => false,
      isWindowFocused: () => true,
      isScoped: () => false,
      hasLocalConsumer: () => true,
      hasCachedRefs: () => false,
      hasRefreshError: () => false,
      listPrRefs: async (sid) => {
        called.push(sid);
        return [];
      },
      onSuccess: () => undefined,
      onError: () => undefined,
    });

    scheduler.recordBulkOverload();
    scheduler.enqueueSession('consumer-1');
    scheduler.enqueuePush('push-1');
    scheduler.resetForReconnect();
    expect(called).toEqual([]);

    now += LOCAL_OVERLOAD_BACKOFF_BASE_MS;
    await vi.advanceTimersByTimeAsync(LOCAL_OVERLOAD_BACKOFF_BASE_MS);
    expect(called).toEqual(['push-1']);

    scheduler.dispose();
  });

  it('only resets overload on bulk recovery when overload epoch matches', async () => {
    vi.useFakeTimers();
    const now = 30_000;
    const called: string[] = [];
    const scheduler = createLocalPrRefsScheduler({
      now: () => now,
      getOwnerGen: () => 0,
      isActive: () => true,
      isWindowHidden: () => false,
      isWindowFocused: () => true,
      isScoped: () => false,
      hasLocalConsumer: () => true,
      hasCachedRefs: () => false,
      hasRefreshError: () => false,
      listPrRefs: async (sid) => {
        called.push(sid);
        return [];
      },
      onSuccess: () => undefined,
      onError: () => undefined,
    });

    const staleEpoch = scheduler.getOverloadEpoch();
    scheduler.recordBulkOverload();
    scheduler.enqueueSession('s1');
    scheduler.onBulkRecovered(staleEpoch);
    scheduler.drain();
    expect(called).toEqual([]);

    const currentEpoch = scheduler.getOverloadEpoch();
    scheduler.onBulkRecovered(currentEpoch);
    scheduler.drain();
    await Promise.resolve();
    expect(called).toEqual(['s1']);

    scheduler.dispose();
  });
});
