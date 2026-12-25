// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {},
  });
  return {
    list: vi.fn(),
  };
});

vi.mock('@/lib/sessionService', () => ({
  list: mocks.list,
  create: vi.fn(),
}));

import { useCCSessions, useCCSessionsAllStatuses } from '@/hooks/useCCSessions';
import { emitRefresh } from '@/lib/sessionsBus';
import {
  areSessionsStructurallyEqual,
  reconcileSessionListIdentity,
} from '@/lib/reconcileSessionIdentity';
import { __sessionsStoreTesting, sessionsStore } from '@/lib/sessionsStore';

function session(id: string, partial: Partial<Session> = {}): Session {
  return {
    id,
    title: `title-${id}`,
    status: 'active',
    updatedAt: '2026-12-20T00:00:00.000Z',
    totalCostUsd: 0,
    _count: { messages: 1 },
    ...partial,
  } as Session;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

describe('sessionsStore refresh churn, retention, and identity reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockReset();
    sessionsStore.reset();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    sessionsStore.reset();
    dataOwnerTesting.reset();
  });

  it('throttles rapid post-completion change notifications into one trailing cooldown refresh', async () => {
    vi.useFakeTimers();
    const initial = session('s1');
    const updated1 = session('s1', { title: 'after-leading' });
    const updated2 = session('s1', { title: 'after-cooldown' });
    mocks.list.mockResolvedValueOnce([initial]);
    await sessionsStore.ensureByFilter('active');
    mocks.list.mockReset();

    mocks.list.mockResolvedValueOnce([updated1]);
    emitRefresh();
    expect(mocks.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });
    expect(sessionsStore.getByFilter('active')?.[0]?.title).toBe('after-leading');

    mocks.list.mockResolvedValueOnce([updated2]);
    emitRefresh();
    emitRefresh();
    emitRefresh();
    expect(mocks.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(__sessionsStoreTesting.getCooldownMs() - 1);
    });
    expect(mocks.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(sessionsStore.getByFilter('active')?.[0]?.title).toBe('after-cooldown');
  });

  it('cancels a pending cooldown timer when forceRefresh is requested explicitly', async () => {
    vi.useFakeTimers();
    mocks.list.mockResolvedValueOnce([session('s1')]);
    await sessionsStore.ensureByFilter('active');
    mocks.list.mockReset();

    mocks.list.mockResolvedValueOnce([session('s1', { title: 'first' })]);
    emitRefresh();
    await act(async () => {
      await Promise.resolve();
    });

    emitRefresh();
    expect(mocks.list).toHaveBeenCalledTimes(1);

    mocks.list.mockResolvedValueOnce([session('s1', { title: 'forced' })]);
    await sessionsStore.forceRefresh('active');
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(sessionsStore.getByFilter('active')?.[0]?.title).toBe('forced');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(__sessionsStoreTesting.getCooldownMs() + 50);
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('evicts unobserved hook buckets on change notification instead of refetching them forever', async () => {
    mocks.list.mockImplementation(async (_limit, filter) => [
      session(`row-${filter}`, { status: filter === 'archived' ? 'archived' : 'active' }),
    ]);

    const activeView = renderHook(() => useCCSessions({ includeArchived: 'active' }));
    const allView = renderHook(() => useCCSessions({ includeArchived: 'all' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(sessionsStore.getByFilter('active')).toHaveLength(1);
    expect(sessionsStore.getByFilter('all')).toHaveLength(1);

    allView.unmount();
    expect(sessionsStore.getByFilter('all')).toHaveLength(1);

    mocks.list.mockClear();
    emitRefresh();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.list.mock.calls.map((call) => call[1])).toEqual(['active']);
    expect(sessionsStore.getByFilter('all')).toBeNull();
    activeView.unmount();
  });

  it('short-circuits no-op patchLocal calls without allocating a new list or notifying listeners', async () => {
    const row = session('s1', {
      title: 'Steady',
      totalCostUsd: 1.5,
      totalMoney: { amount: 1.5, currency: 'USD', approximate: false, kind: 'actual-cost' },
      _count: { messages: 4 },
    });
    mocks.list.mockResolvedValueOnce([row]);
    await sessionsStore.ensureByFilter('active');

    const before = sessionsStore.getByFilter('active');
    const notified = vi.fn();
    const unsub = sessionsStore.subscribe(notified);
    try {
      sessionsStore.patchLocal('s1', {
        title: 'Steady',
        totalCostUsd: 1.5,
        totalMoney: { amount: 1.5, currency: 'USD', approximate: false, kind: 'actual-cost' },
        _count: { messages: 4 },
      });
      expect(sessionsStore.getByFilter('active')).toBe(before);
      expect(notified).not.toHaveBeenCalled();

      sessionsStore.patchLocal('s1', { _count: { messages: 5 } });
      expect(sessionsStore.getByFilter('active')).not.toBe(before);
      expect(sessionsStore.getByFilter('active')?.[0]?._count?.messages).toBe(5);
      expect(notified).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });

  it('prunes settled overrides after fetch completion and caps status overrides', async () => {
    mocks.list.mockResolvedValueOnce([session('s1')]);
    await sessionsStore.ensureByFilter('active');

    sessionsStore.patchLocal('s1', { title: 'Idle Title', totalCostUsd: 2 });
    expect(__sessionsStoreTesting.getOverrideCounts()).toEqual({
      status: 0,
      title: 0,
      spend: 0,
      pinSummary: 0,
    });

    const inflightRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(inflightRead.promise);
    const refresh = sessionsStore.forceRefresh('active');
    sessionsStore.patchLocal('s1', {
      title: 'Race Title',
      totalCostUsd: 3,
      pinnedAt: '2026-12-20T01:00:00.000Z',
    });
    expect(__sessionsStoreTesting.getOverrideCounts()).toEqual({
      status: 0,
      title: 1,
      spend: 1,
      pinSummary: 1,
    });
    inflightRead.resolve([session('s1')]);
    await refresh;
    expect(sessionsStore.getByFilter('active')?.[0]).toEqual(
      expect.objectContaining({
        title: 'Race Title',
        totalCostUsd: 3,
        pinnedAt: '2026-12-20T01:00:00.000Z',
      }),
    );
    expect(__sessionsStoreTesting.getOverrideCounts()).toEqual({
      status: 0,
      title: 0,
      spend: 0,
      pinSummary: 0,
    });

    for (let i = 0; i < 300; i += 1) {
      sessionsStore.patchLocal(`cap-${i}`, {
        status: 'archived',
        updatedAt: '2026-12-20T02:00:00.000Z',
      });
    }
    expect(__sessionsStoreTesting.getOverrideCounts().status).toBeLessThanOrEqual(256);

    mocks.list.mockResolvedValueOnce([
      session('cap-299', { status: 'archived', updatedAt: '2026-12-20T02:00:00.000Z' }),
    ]);
    await sessionsStore.forceRefresh('archived');
    expect(__sessionsStoreTesting.getOverrideCounts().status).toBeLessThanOrEqual(255);
  });

  it('reconciles structural equality accurately across nested objects, extra keys, and reorderings', () => {
    const a = session('s1', { extraDirs: ['/x', '/y'], _count: { messages: 2 } });
    const aCopy = session('s1', { extraDirs: ['/x', '/y'], _count: { messages: 2 } });
    const aExtraKey = { ...aCopy, extra: 1 } as unknown as Session;
    const b = session('s2', { title: 'B' });

    expect(areSessionsStructurallyEqual(a, aCopy)).toBe(true);
    expect(areSessionsStructurallyEqual(a, aExtraKey)).toBe(false);
    expect(areSessionsStructurallyEqual(aExtraKey, a)).toBe(false);

    const prev = [a, b];
    const reordered = reconcileSessionListIdentity(prev, [
      session('s2', { title: 'B' }),
      aCopy,
    ]);
    expect(reordered.changed).toBe(true);
    expect(reordered.sessions[0]).toBe(b);
    expect(reordered.sessions[1]).toBe(a);
  });

  it('shares the memoized merged array across useCCSessionsAllStatuses subscribers sorted descending', async () => {
    const olderActive = session('a1', { status: 'active', updatedAt: '2026-12-20T01:00:00.000Z' });
    const newerArchived = session('z1', { status: 'archived', updatedAt: '2026-12-20T03:00:00.000Z' });
    const newestActive = session('a2', { status: 'active', updatedAt: '2026-12-20T05:00:00.000Z' });
    mocks.list.mockImplementation(async (_limit, filter) =>
      filter === 'active' ? [newestActive, olderActive] : [newerArchived],
    );

    const view = renderHook(() => ({
      first: useCCSessionsAllStatuses(),
      second: useCCSessionsAllStatuses(),
    }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(view.result.current.first).toBe(view.result.current.second);
    expect(view.result.current.first.map((row) => row.id)).toEqual(['a2', 'z1', 'a1']);
  });
});
