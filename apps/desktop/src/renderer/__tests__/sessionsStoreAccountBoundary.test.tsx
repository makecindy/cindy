// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Session } from '@/lib/ccAgent.types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SpendPayload = {
  sessionId: string;
  totalMoney?: Session['totalMoney'];
  totalCostUsd?: number;
};
type OwnerStamp = { dataOwnerId: string | null; ownerGeneration: number };

const stickyOrigin = vi.hoisted(() => ({
  deviceBySession: new Map<string, string>(),
}));

vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: (sessionId: string | null | undefined): string | undefined =>
    sessionId ? stickyOrigin.deviceBySession.get(sessionId) : undefined,
}));

const mocks = vi.hoisted(() => {
  let spendListener: ((payload: SpendPayload, ownerStamp?: OwnerStamp) => void) | undefined;
  let sessionPatchListener:
    | ((payload: { sessionId: string; patch: Partial<Session> }, ownerStamp?: OwnerStamp) => void)
    | undefined;
  let sessionCreatedListener:
    | ((
        payload: { sessionId: string; includeArchived?: boolean; session?: { status?: string } },
        ownerStamp?: OwnerStamp,
      ) => void)
    | undefined;
  let scheduleEventListener:
    | ((event: unknown, ownerStamp?: OwnerStamp) => void)
    | undefined;
  const onUsageSessionSpendChanged = vi.fn(
    (listener: (payload: SpendPayload, ownerStamp?: OwnerStamp) => void) => {
      spendListener = listener;
      return vi.fn();
    },
  );
  const onSessionPatched = vi.fn(
    (
      listener: (payload: { sessionId: string; patch: Partial<Session> }, ownerStamp?: OwnerStamp) => void,
    ) => {
      sessionPatchListener = listener;
      return vi.fn();
    },
  );
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onUsageSessionSpendChanged,
      localDb: {
        sessionsPush: {
          onPatched: onSessionPatched,
          onCreated: vi.fn((listener: typeof sessionCreatedListener) => {
            sessionCreatedListener = listener;
            return vi.fn();
          }),
        },
      },
      maker: {
        schedule: {
          onEvent: vi.fn((listener: typeof scheduleEventListener) => {
            scheduleEventListener = listener;
            return vi.fn();
          }),
        },
      },
    },
  });
  return {
    list: vi.fn(),
    emitSessionCreated(
      sessionId: string,
      ownerStamp?: OwnerStamp,
      extra?: { includeArchived?: boolean; session?: { status?: string } },
    ): void {
      sessionCreatedListener?.({ sessionId, ...extra }, ownerStamp);
    },
    emitScheduleEvent(event: unknown, ownerStamp?: OwnerStamp): void {
      scheduleEventListener?.(event, ownerStamp);
    },
    emitSessionSpend(payload: SpendPayload, ownerStamp?: OwnerStamp): void {
      spendListener?.(payload, ownerStamp);
    },
    emitSessionPatch(
      payload: { sessionId: string; patch: Partial<Session> },
      ownerStamp?: OwnerStamp,
    ): void {
      sessionPatchListener?.(payload, ownerStamp);
    },
  };
});

vi.mock('@/lib/sessionService', () => ({
  list: mocks.list,
  create: vi.fn(),
}));

import { useCCSessions, useCCSessionsSummary } from '@/hooks/useCCSessions';
import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createWorkerDraft } from '@/features/cc-agent/workerFormDraft';
import { readWorkerTeamDraftMemory, useWorkerTeamDraftMemory, workerTeamDraftScope } from '@/features/cc-agent/workerTeamDraftMemory';
import { sessionsStore } from '@/lib/sessionsStore';
import { emitRefresh } from '@/lib/sessionsBus';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

function session(id: string, partial: Partial<Session> = {}): Session {
  return { id, ...partial } as Session;
}

function ageInFlightReads(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 2_001);
}

describe('sessionsStore account boundaries', () => {
  it.each(['archived', 'deleted'] as const)('clears only the matching Lead draft when its task is %s', (status) => {
    setDataOwnerGeneration('team-draft-owner', 81);
    const owner = getDataOwnerGeneration();
    const scope = workerTeamDraftScope(owner, 'lead')!;
    const otherScope = workerTeamDraftScope(owner, 'other')!;
    const lead = renderHook(() => useWorkerTeamDraftMemory(scope));
    const other = renderHook(() => useWorkerTeamDraftMemory(otherScope));
    const draft = {
      members: [{ id: 'worker', values: { ...createWorkerDraft(false), initialTask: 'Unsent task' } }],
      customRoles: [],
      pinnedDevices: [],
    };
    act(() => {
      lead.result.current[1](() => ({ draft }));
      other.result.current[1](() => ({ draft }));
      mocks.emitSessionPatch({ sessionId: 'lead', patch: { status } }, { dataOwnerId: owner.dataOwnerId, ownerGeneration: 80 });
    });
    expect(readWorkerTeamDraftMemory(scope).draft).toBe(draft);
    act(() => {
      mocks.emitSessionPatch({ sessionId: 'lead', patch: { status } }, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
    });
    expect(readWorkerTeamDraftMemory(scope)).toEqual({});
    expect(readWorkerTeamDraftMemory(otherScope).draft).toBe(draft);
    act(() => setDataOwnerGeneration(null));
  });

  it('keeps the visible Host task list and fences a recovery that disconnected again', async () => {
    const a = session('a', { status: 'active' });
    mocks.list.mockResolvedValueOnce([a]);
    await sessionsStore.ensureByFilter('active');
    const pending = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(pending.promise);
    let connected = true;
    const refresh = sessionsStore.forceRefreshAll(() => connected);
    expect(sessionsStore.getByFilter('active')).toEqual([a]);
    connected = false;
    pending.resolve([session('stale')]);
    await refresh;
    expect(sessionsStore.getByFilter('active')).toEqual([a]);
    mocks.list.mockResolvedValueOnce([a, session('b', { status: 'active' })]);
    await sessionsStore.forceRefreshAll(() => true);
    expect(sessionsStore.getByFilter('active')?.map(s => s.id)).toEqual(['a', 'b']);
  });

  beforeEach(() => {
    mocks.list.mockReset();
    stickyOrigin.deviceBySession.clear();
    sessionsStore.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    sessionsStore.reset();
    dataOwnerTesting.reset();
  });

  it.each(['bus', 'created push'])('keeps cached tasks visible while a %s refresh is pending', async (source) => {
    setDataOwnerGeneration('owner-a', 1);
    const worker = session('worker', { status: 'active' });
    mocks.list.mockResolvedValueOnce([worker]);
    await sessionsStore.ensureByFilter('active');
    const freshRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(freshRead.promise);
    if (source === 'bus') emitRefresh();
    else mocks.emitSessionCreated('worker', { dataOwnerId: 'owner-a', ownerGeneration: 1 });
    expect(mocks.list).toHaveBeenLastCalledWith(1000, 'active', { fresh: true });
    expect(sessionsStore.findById('worker')).toEqual(worker);
    expect(sessionsStore.getByFilter('active')).toEqual([worker]);
    const created = session('new', { status: 'active' });
    await act(async () => { freshRead.resolve([created, worker]); });
    expect(sessionsStore.getByFilter('active')?.map(({ id }) => id)).toEqual(['new', 'worker']);
  });

  it('drops a pending notification refresh after the data owner changes', async () => {
    setDataOwnerGeneration('owner-a', 1);
    mocks.list.mockResolvedValueOnce([session('a', { status: 'active' })]);
    await sessionsStore.ensureByFilter('active');
    const freshRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(freshRead.promise);
    emitRefresh();
    setDataOwnerGeneration('owner-b', 2);
    await act(async () => { freshRead.resolve([session('a-only', { status: 'active' })]); });
    expect(sessionsStore.findById('a-only')).toBeNull();
  });

  it.each(['resolve', 'reject'] as const)('ignores an old owner read that completes with %s while the new account loads', async (completion) => {
    setDataOwnerGeneration('owner-a', 1);
    const oldRead = deferred<Session[]>();
    const newRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    const view = renderHook(() => [useCCSessions(), useCCSessionsSummary()] as const);
    act(() => {
      setDataOwnerGeneration('owner-b', 2);
      sessionsStore.reset();
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    await act(async () => {
      if (completion === 'resolve') oldRead.resolve([session('a-only')]);
      else oldRead.reject(new Error('[PRECONDITION_FAILED] Session owner changed'));
    });
    expect(view.result.current.map(({ isLoading, error }) => ({ isLoading, error })))
      .toEqual([{ isLoading: true, error: null }, { isLoading: true, error: null }]);
    const currentError = new Error('current owner read failed');
    await act(async () => { newRead.reject(currentError); });
    expect(view.result.current.map(({ isLoading, error }) => ({ isLoading, error })))
      .toEqual([{ isLoading: false, error: currentError }, { isLoading: false, error: currentError }]);
  });

  it.each([
    { source: 'bus', preloaded: false },
    { source: 'bus', preloaded: true },
    { source: 'created push', preloaded: false },
    { source: 'created push', preloaded: true },
  ])('keeps new tasks from $source during a pending read (preloaded=$preloaded)', async ({ source, preloaded }) => {
    setDataOwnerGeneration('owner-a', 1);
    const a = session('a', { status: 'active' });
    const b = session('b', { status: 'active' });
    if (preloaded) {
      mocks.list.mockResolvedValueOnce([a]);
      await sessionsStore.ensureByFilter('active');
    }
    const oldRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(oldRead.promise).mockResolvedValue([a, b]);
    const view = renderHook(() => useCCSessions());
    const announce = () => {
      if (source === 'bus') emitRefresh();
      else mocks.emitSessionCreated('b', { dataOwnerId: 'owner-a', ownerGeneration: 1 });
    };
    if (preloaded) act(announce);
    await act(async () => { announce(); });
    await act(async () => { oldRead.resolve([a]); });
    expect(view.result.current.sessions.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(view.result.current.isLoading).toBe(false);
    expect(view.result.current.error).toBeNull();
    expect(mocks.list).toHaveBeenLastCalledWith(1000, 'active', { fresh: true });
    expect(sessionsStore.getByFilter('archived')).toBeNull();
  });

  it.each([true, false])('reports a replacement failure without waiting for the superseded read (oldFirst=%s)', async (oldFirst) => {
    const oldRead = deferred<Session[]>();
    const freshRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise);
    const view = renderHook(() => useCCSessions());
    ageInFlightReads();
    act(() => emitRefresh());
    const refresh = sessionsStore.ensureByFilter('active').catch((error: unknown) => error);
    if (oldFirst) await act(async () => { oldRead.resolve([session('old')]); });
    expect(view.result.current.isLoading).toBe(true);

    const failure = new Error('replacement failed');
    await act(async () => {
      freshRead.reject(failure);
      await refresh;
    });
    expect(view.result.current.isLoading).toBe(false);
    expect(view.result.current.error).toBe(failure);
    expect(view.result.current.sessions).toEqual([]);
    if (!oldFirst) {
      await act(async () => { oldRead.resolve([session('old')]); });
      expect(view.result.current.error).toBe(failure);
      expect(view.result.current.isLoading).toBe(false);
    }
  });

  it.each([true, false])('ignores a superseded initial read failure around replacement success (oldFirst=%s)', async (oldFirst) => {
    const oldRead = deferred<Session[]>();
    const freshRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise);
    const view = renderHook(() => useCCSessions());
    ageInFlightReads();
    act(() => emitRefresh());
    const refresh = sessionsStore.ensureByFilter('active');
    if (oldFirst) {
      await act(async () => { oldRead.reject(new Error('superseded failure')); });
      expect(view.result.current.error).toBeNull();
      expect(view.result.current.isLoading).toBe(true);
    }
    await act(async () => {
      freshRead.resolve([session('new')]);
      await refresh;
    });
    if (!oldFirst) await act(async () => { oldRead.reject(new Error('superseded failure')); });
    expect(view.result.current.sessions.map(({ id }) => id)).toEqual(['new']);
    expect(view.result.current.isLoading).toBe(false);
    expect(view.result.current.error).toBeNull();
  });

  it('keeps initial subscribers on the latest request across consecutive replacements', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const oldRead = deferred<Session[]>();
    const middleRead = deferred<Session[]>();
    const latestRead = deferred<Session[]>();
    mocks.list.mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(middleRead.promise).mockReturnValueOnce(latestRead.promise);
    const view = renderHook(() => [useCCSessions(), useCCSessions()]);
    ageInFlightReads();
    act(() => emitRefresh());
    const firstRefresh = sessionsStore.ensureByFilter('active').catch((error: unknown) => error);
    ageInFlightReads();
    act(() => mocks.emitSessionCreated('new', { dataOwnerId: 'owner-a', ownerGeneration: 1 }));
    const lastRefresh = sessionsStore.ensureByFilter('active').catch((error: unknown) => error);
    const failure = new Error('latest read failed');
    await act(async () => {
      latestRead.reject(failure);
      expect(await firstRefresh).toBe(failure);
      expect(await lastRefresh).toBe(failure);
    });
    for (const hook of view.result.current) {
      expect(hook.error).toBe(failure);
      expect(hook.isLoading).toBe(false);
    }
    await act(async () => {
      oldRead.resolve([session('old')]);
      middleRead.reject(new Error('middle failure'));
    });
    for (const hook of view.result.current) {
      expect(hook.error).toBe(failure);
      expect(hook.sessions).toEqual([]);
    }
    expect(mocks.list).toHaveBeenCalledTimes(3);
  });

  it('coalesces a burst of change notifications into one trailing read per bucket', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const a = session('a', { status: 'active' });
    const z = session('z', { status: 'archived' });
    mocks.list.mockResolvedValueOnce([a]).mockResolvedValueOnce([z]);
    await sessionsStore.ensureByFilter('active');
    await sessionsStore.ensureByFilter('archived');
    mocks.list.mockReset();
    const activeRead = deferred<Session[]>();
    const archivedRead = deferred<Session[]>();
    mocks.list.mockImplementation((_limit, filter) =>
      filter === 'active' ? activeRead.promise : archivedRead.promise);
    emitRefresh();
    expect(mocks.list.mock.calls.map((call) => call[1])).toEqual(['active', 'archived']);
    for (let index = 0; index < 5; index += 1) {
      if (index % 2) emitRefresh();
      else mocks.emitSessionCreated(`n${index}`, { dataOwnerId: 'owner-a', ownerGeneration: 1 });
    }
    expect(mocks.list).toHaveBeenCalledTimes(2);

    const b = session('b', { status: 'active' });
    mocks.list.mockImplementation(async (_limit, filter) => filter === 'active' ? [b, a] : [z]);
    await act(async () => {
      activeRead.resolve([a]);
      archivedRead.resolve([z]);
    });
    await waitFor(() => expect(sessionsStore.getByFilter('active')?.map(({ id }) => id)).toEqual(['b', 'a']));
    expect(mocks.list.mock.calls.map((call) => call[1]).sort()).toEqual(['active', 'active', 'archived', 'archived']);
    expect(mocks.list).toHaveBeenLastCalledWith(1000, expect.any(String), { fresh: true });
    expect(sessionsStore.getByFilter('all')).toBeNull();
  });

  it('refreshes cached and pending filters once each without loading untouched filters', async () => {
    const a = session('a', { status: 'active' });
    const z = session('z', { status: 'archived' });
    mocks.list.mockResolvedValueOnce([a]).mockResolvedValueOnce([z]);
    await sessionsStore.ensureByFilter('active');
    await sessionsStore.ensureByFilter('archived');
    const oldRead = deferred<Session[]>();
    mocks.list.mockReset();
    mocks.list.mockReturnValueOnce(oldRead.promise);
    const loading = sessionsStore.ensureByFilter('active', { fresh: true });
    const b = session('b', { status: 'active' });
    mocks.list.mockImplementation(async (_limit, filter) => filter === 'active' ? [a, b] : [z]);
    await sessionsStore.forceRefreshAll();
    oldRead.resolve([a]);
    await loading;
    expect(sessionsStore.getByFilter('active')?.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(sessionsStore.getByFilter('archived')?.map(({ id }) => id)).toEqual(['z']);
    expect(mocks.list.mock.calls.map((call) => call[1])).toEqual(['active', 'active', 'archived']);
    expect(sessionsStore.getByFilter('all')).toBeNull();
  });

  it('rejects an old hook patch callback after the data owner changes', async () => {
    const pinnedAt = '2026-08-27T01:00:00.000Z';
    setDataOwnerGeneration('owner-a', 1);
    mocks.list.mockResolvedValueOnce([
      session('same-id', { pinnedAt, summary: 'owner-a summary' }),
    ]);
    const view = renderHook(() => useCCSessions());
    await waitFor(() => expect(view.result.current.sessions).toHaveLength(1));
    const oldPatchLocal = view.result.current.patchLocal;

    const newRequest = deferred<Session[]>();
    mocks.list.mockImplementationOnce(() => newRequest.promise);
    setDataOwnerGeneration('owner-b', 2);
    act(() => sessionsStore.reset());
    expect(mocks.list).toHaveBeenCalledTimes(2);

    act(() => {
      oldPatchLocal('same-id', { pinnedAt: null, summary: null });
    });
    newRequest.resolve([
      session('same-id', { pinnedAt, summary: 'owner-b summary' }),
    ]);
    await waitFor(() => {
      expect(view.result.current.sessions).toEqual([
        expect.objectContaining({
          id: 'same-id',
          pinnedAt,
          summary: 'owner-b summary',
        }),
      ]);
    });
  });

  it('ignores a stale owner-stamped local sessions push', async () => {
    setDataOwnerGeneration('owner-b', 2);
    const pinnedAt = '2026-08-27T01:00:00.000Z';
    mocks.list.mockResolvedValueOnce([
      session('same-id', { pinnedAt, summary: 'owner-b summary' }),
    ]);
    await sessionsStore.ensureByFilter('active');

    act(() => {
      mocks.emitSessionPatch(
        { sessionId: 'same-id', patch: { pinnedAt: null, summary: null } },
        { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      );
    });
    expect(sessionsStore.findById('same-id')).toEqual(
      expect.objectContaining({ pinnedAt, summary: 'owner-b summary' }),
    );

    act(() => {
      mocks.emitSessionPatch(
        { sessionId: 'same-id', patch: { pinnedAt: null, summary: null } },
        { dataOwnerId: 'owner-b', ownerGeneration: 2 },
      );
    });
    expect(sessionsStore.findById('same-id')).toEqual(
      expect.objectContaining({ pinnedAt: null, summary: null }),
    );
  });

  it('rejects a remote device-link patchLocal while a same-id local refresh is in flight', async () => {
    const sessionId = 'same-id';
    const pinnedAt = '2026-08-27T01:00:00.000Z';
    stickyOrigin.deviceBySession.set(sessionId, 'device-a');
    setDataOwnerGeneration('owner-b', 2);
    const pinned = session(sessionId, { pinnedAt, summary: 'local summary' });
    mocks.list.mockResolvedValueOnce([pinned]);
    await sessionsStore.ensureByFilter('active');
    const view = renderHook(() => useCCSessions());

    const staleRequest = deferred<Session[]>();
    mocks.list.mockImplementationOnce(() => staleRequest.promise);
    const staleLoad = sessionsStore.forceRefresh('active');
    act(() => {
      view.result.current.patchLocal(sessionId, { pinnedAt: null, summary: null });
    });
    await act(async () => {
      staleRequest.resolve([pinned]);
      await staleLoad;
    });
    expect(sessionsStore.findById(sessionId)).toEqual(
      expect.objectContaining({ pinnedAt, summary: 'local summary' }),
    );

    stickyOrigin.deviceBySession.delete(sessionId);
    act(() => {
      view.result.current.patchLocal(sessionId, { pinnedAt: null, summary: null });
    });
    expect(sessionsStore.findById(sessionId)).toEqual(
      expect.objectContaining({ pinnedAt: null, summary: null }),
    );
  });

  it('does not let a request started before reset repopulate the cache', async () => {
    const oldRequest = deferred<Session[]>();
    const newRequest = deferred<Session[]>();
    mocks.list
      .mockImplementationOnce(() => oldRequest.promise)
      .mockImplementationOnce(() => newRequest.promise);

    const oldLoad = sessionsStore.ensureByFilter('active');
    sessionsStore.reset();
    const newLoad = sessionsStore.ensureByFilter('active');

    newRequest.resolve([session('new-account')]);
    await newLoad;
    oldRequest.resolve([session('old-account')]);
    await oldLoad;

    expect(sessionsStore.getByFilter('active')?.map(({ id }) => id)).toEqual(['new-account']);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('clears an already mounted hook snapshot and reloads after reset', async () => {
    mocks.list.mockResolvedValueOnce([session('old-account')]);
    await sessionsStore.ensureByFilter('active');

    const newRequest = deferred<Session[]>();
    mocks.list.mockImplementationOnce(() => newRequest.promise);
    const view = renderHook(() => useCCSessions());
    expect(view.result.current.sessions.map(({ id }) => id)).toEqual(['old-account']);

    act(() => sessionsStore.reset());
    expect(view.result.current.sessions).toEqual([]);
    expect(view.result.current.isLoading).toBe(true);

    newRequest.resolve([session('new-account')]);
    await waitFor(() => {
      expect(view.result.current.sessions.map(({ id }) => id)).toEqual(['new-account']);
    });
    expect(view.result.current.isLoading).toBe(false);
  });

  it.each(['active', 'all'] as const)(
    'clears a failed %s load after another caller recovers the bucket',
    async (filter) => {
      mocks.list.mockRejectedValueOnce(new Error('temporary load failure'));
      const view = renderHook(() => useCCSessions({ includeArchived: filter }));
      await waitFor(() =>
        expect(view.result.current.error?.message).toBe('temporary load failure'),
      );
      expect(view.result.current.isLoading).toBe(false);
      expect(view.result.current.sessions).toEqual([]);

      mocks.list.mockResolvedValueOnce([session('recovered')]);
      await act(async () => {
        await sessionsStore.forceRefresh(filter);
      });
      expect(view.result.current.sessions.map(({ id }) => id)).toEqual(['recovered']);
      expect(view.result.current.error).toBeNull();

      mocks.list.mockResolvedValueOnce([]);
      await act(async () => {
        await sessionsStore.forceRefresh(filter);
      });
      expect(view.result.current.sessions).toEqual([]);
      expect(view.result.current.error).toBeNull();
    },
  );

  it('removes a deleted session from every loaded filter without refetching', async () => {
    mocks.list
      .mockResolvedValueOnce([session('deleted'), session('keep-active')])
      .mockResolvedValueOnce([session('deleted'), session('keep-all')]);
    await sessionsStore.ensureByFilter('active');
    await sessionsStore.ensureByFilter('all');
    mocks.list.mockReset();

    act(() => sessionsStore.patchLocal('deleted', { status: 'deleted' }));

    expect(sessionsStore.getByFilter('active')?.map(({ id }) => id)).toEqual(['keep-active']);
    expect(sessionsStore.getByFilter('all')?.map(({ id }) => id)).toEqual(['keep-all']);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('does not let a request started before delete restore the deleted session', async () => {
    const staleRequest = deferred<Session[]>();
    mocks.list.mockImplementationOnce(() => staleRequest.promise);

    const staleLoad = sessionsStore.ensureByFilter('all');
    act(() => sessionsStore.patchLocal('deleted', { status: 'deleted' }));

    expect(mocks.list).toHaveBeenCalledTimes(1);
    staleRequest.resolve([session('deleted'), session('keep')]);
    await staleLoad;

    expect(sessionsStore.getByFilter('all')?.map(({ id }) => id)).toEqual(['keep']);
  });

  it('clears pin metadata overrides when a removed session id is reused', async () => {
    const pinnedAt = '2026-08-27T01:00:00.000Z';
    const pinned = session('reused-id', { pinnedAt, summary: 'old summary' });
    mocks.list.mockResolvedValueOnce([pinned]);
    await sessionsStore.ensureByFilter('active');

    const staleRequest = deferred<Session[]>();
    mocks.list.mockImplementationOnce(() => staleRequest.promise);
    const staleLoad = sessionsStore.forceRefresh('active');
    sessionsStore.patchLocal('reused-id', { pinnedAt: null, summary: null });
    sessionsStore.removeLocal('reused-id');

    staleRequest.resolve([pinned]);
    await staleLoad;
    expect(sessionsStore.findById('reused-id')).toEqual(
      expect.objectContaining({ pinnedAt, summary: 'old summary' }),
    );
  });

  it('patches only the matching cached session when persisted spend changes', async () => {
    mocks.list.mockResolvedValueOnce([
      session('target', { totalCostUsd: 1 }),
      session('other', { totalCostUsd: 3 }),
    ]);
    await sessionsStore.ensureByFilter('active');
    mocks.list.mockClear();
    const subscriber = vi.fn();
    const unsubscribe = sessionsStore.subscribe(subscriber);

    act(() => {
      mocks.emitSessionSpend({ sessionId: 'target', totalCostUsd: 2 });
    });

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ id: 'target', totalCostUsd: 2 }),
      expect.objectContaining({ id: 'other', totalCostUsd: 3 }),
    ]);
    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(mocks.list).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('ignores a delayed spend push stamped for the previous owner', async () => {
    setDataOwnerGeneration('owner-b', 2);
    mocks.list.mockResolvedValueOnce([session('same-id', { totalCostUsd: 1 })]);
    await sessionsStore.ensureByFilter('active');

    act(() => {
      mocks.emitSessionSpend(
        { sessionId: 'same-id', totalCostUsd: 9 },
        { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      );
    });

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ id: 'same-id', totalCostUsd: 1 }),
    ]);

    act(() => {
      mocks.emitSessionSpend(
        { sessionId: 'same-id', totalCostUsd: 2 },
        { dataOwnerId: 'owner-b', ownerGeneration: 2 },
      );
    });

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ id: 'same-id', totalCostUsd: 2 }),
    ]);
  });

  it('patches structured CNY spend without fabricating a USD projection', async () => {
    mocks.list.mockResolvedValueOnce([session('target', { totalCostUsd: 1 })]);
    await sessionsStore.ensureByFilter('active');

    act(() => {
      mocks.emitSessionSpend({
        sessionId: 'target',
        totalMoney: {
          amount: 3,
          currency: 'CNY',
          approximate: false,
          kind: 'actual-cost',
        },
      });
    });

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({
        id: 'target',
        totalCostUsd: 1,
        totalMoney: {
          amount: 3,
          currency: 'CNY',
          approximate: false,
          kind: 'actual-cost',
        },
      }),
    ]);
  });

  it('preserves spend received while a stale session list response is in flight', async () => {
    const staleRequest = deferred<Session[]>();
    mocks.list.mockImplementationOnce(() => staleRequest.promise);

    const load = sessionsStore.ensureByFilter('active');
    act(() => {
      mocks.emitSessionSpend({ sessionId: 'target', totalCostUsd: 2 });
    });
    staleRequest.resolve([
      session('target', { totalCostUsd: 1 }),
      session('other', { totalCostUsd: 3 }),
    ]);
    await load;

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ id: 'target', totalCostUsd: 2 }),
      expect.objectContaining({ id: 'other', totalCostUsd: 3 }),
    ]);
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it('clears remembered spend overrides at the account boundary', async () => {
    act(() => {
      mocks.emitSessionSpend({ sessionId: 'same-id', totalCostUsd: 2 });
    });
    sessionsStore.reset();
    mocks.list.mockResolvedValueOnce([session('same-id', { totalCostUsd: 1 })]);

    await sessionsStore.ensureByFilter('active');

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ id: 'same-id', totalCostUsd: 1 }),
    ]);
  });

  it('does not replay an old spend event over a newer list request', async () => {
    mocks.list.mockResolvedValueOnce([session('target', { totalCostUsd: 1 })]);
    await sessionsStore.ensureByFilter('active');
    act(() => {
      mocks.emitSessionSpend({ sessionId: 'target', totalCostUsd: 2 });
    });
    mocks.list.mockResolvedValueOnce([session('target', { totalCostUsd: 3 })]);

    await sessionsStore.forceRefresh('active');

    expect(sessionsStore.getByFilter('active')).toEqual([
      expect.objectContaining({ id: 'target', totalCostUsd: 3 }),
    ]);
  });

  it('skips refetching the archived bucket on session creation and schedule bind while preserving full refresh', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const activeRow = session('active-1', { status: 'active' });
    const archivedRow = session('archived-1', { status: 'archived' });
    mocks.list.mockImplementation(async (_limit: number, filter: string) => {
      if (filter === 'archived') return [archivedRow];
      if (filter === 'all') return [activeRow, archivedRow];
      return [activeRow];
    });
    await sessionsStore.ensureByFilter('active');
    await sessionsStore.ensureByFilter('all');
    await sessionsStore.ensureByFilter('archived');
    mocks.list.mockClear();

    const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    mocks.emitSessionCreated('new-1', ownerStamp);
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    expect(mocks.list.mock.calls.map(([, filter]) => filter).sort()).toEqual(['active', 'all']);

    mocks.list.mockClear();
    mocks.emitScheduleEvent({ type: 'session-bound', scheduleId: 'sch-1', sessionId: 'new-1' }, ownerStamp);
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    expect(mocks.list.mock.calls.map(([, filter]) => filter).sort()).toEqual(['active', 'all']);

    mocks.list.mockClear();
    emitRefresh();
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3));
    expect(mocks.list.mock.calls.map(([, filter]) => filter).sort()).toEqual(['active', 'all', 'archived']);
  });

  it('refreshes the archived bucket when an archived background task is revealed or created with archived status', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const activeRow = session('active-1', { status: 'active' });
    const archivedRow = session('archived-1', { status: 'archived' });
    const revealedArchivedRow = session('archived-bg', { status: 'archived', hiddenAt: null });
    let revealed = false;
    mocks.list.mockImplementation(async (_limit: number, filter: string) => {
      const archivedRows = revealed ? [revealedArchivedRow, archivedRow] : [archivedRow];
      if (filter === 'archived') return archivedRows;
      if (filter === 'all') return [activeRow, ...archivedRows];
      return [activeRow];
    });
    await sessionsStore.ensureByFilter('active');
    await sessionsStore.ensureByFilter('all');
    await sessionsStore.ensureByFilter('archived');
    mocks.list.mockClear();

    const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    revealed = true;
    mocks.emitSessionPatch(
      { sessionId: 'archived-bg', patch: { hiddenAt: null, updatedAt: '2026-12-01T00:01:00.000Z' } },
      ownerStamp,
    );
    mocks.emitSessionCreated('archived-bg', ownerStamp, { includeArchived: true });
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3));
    expect(mocks.list.mock.calls.map(([, filter]) => filter).sort()).toEqual(['active', 'all', 'archived']);
    expect(sessionsStore.getByFilter('archived')?.map((row) => row.id)).toEqual([
      'archived-bg',
      'archived-1',
    ]);

    mocks.list.mockClear();
    mocks.emitSessionCreated('archived-host', ownerStamp, { session: { status: 'archived' } });
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3));
    expect(mocks.list.mock.calls.map(([, filter]) => filter).sort()).toEqual(['active', 'all', 'archived']);
  });
});
