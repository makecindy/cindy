// @vitest-environment jsdom

import { EventEmitter } from 'node:events';
import { useEffect } from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import english from '@/i18n/locales/en/common.json';
import { buildEnvironmentHealthAlerts } from '@/features/cc-agent/sidebar/environmentHealth';
import { EnvironmentHealthStrip } from '@/features/cc-agent/sidebar/EnvironmentHealthStrip';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dataOwnerId: 'local-v1' as string | null,
  listAllPrRefs: vi.fn(),
  onPrRefsChanged: vi.fn(() => () => undefined),
  log: { warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: mocks.dataOwnerId }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => mocks.log,
}));

import { PrRefsProvider, useLocalPrAuthAlerts, usePrRefsForSession, usePrActions, usePrStatus, usePrStatuses, useTaskPrArchiveEligibility } from '../PrRefsContext';
import { __testing as dataOwnerGenerationTesting, setDataOwnerGeneration } from '../dataOwnerGeneration';
import { __testing as remotePushFenceTesting } from '@/lib/remoteDataOwnerPushFence';
import { PR_REFS_CHANGED_CHANNEL, PR_STATUS_CHANGED_CHANNEL, providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  __resetSecondaryWindowStateForTests,
  applySecondaryWindowAssignment,
} from '@/lib/secondaryWindow';
import { PR_STATUS_REFRESH_INTERVAL_MS } from '@/lib/prStatus';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import { createRemoteReadBridge } from '../../../preload/remoteReadBridge';

function RefCount() {
  return <div>{usePrRefsForSession('session-local').length}</div>;
}

describe('PrRefsProvider local owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dataOwnerId = 'local-v1';
    mocks.listAllPrRefs.mockResolvedValue([
      {
        id: 'ref-1',
        sessionId: 'session-local',
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 445,
        url: 'https://github.com/makecindy/cindy/pull/445',
        firstSeenAt: 1,
        lastSeenAt: 2,
      },
    ]);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      gitContext: {
        listAllPrRefs: mocks.listAllPrRefs,
        onPrRefsChanged: mocks.onPrRefsChanged,
        listPrRefs: vi.fn(),
        getPrStatuses: vi.fn(),
      },
    };
  });

  it('keeps open PRs in the visible three, refreshes closed PRs, and skips confirmed merges', async () => {
    const rows = [5, 4, 3, 2, 1].map((prNumber) => ({
      id: String(prNumber), sessionId: 'session-local', owner: 'example', repo: 'demo', prNumber,
      firstSeenAt: 1, lastSeenAt: prNumber, url: `https://github.com/example/demo/pull/${prNumber}`,
    }));
    let reopened = false;
    mocks.listAllPrRefs.mockResolvedValue(rows);
    const api = window.electronAPI.gitContext;
    vi.mocked(api.listPrRefs).mockResolvedValue(rows);
    vi.mocked(api.getPrStatuses).mockImplementation(async (queries) => queries.map((query) => ({
      ...query, ok: true, status: query.prNumber === 5 ? 'merged' : query.prNumber === 4 && !reopened ? 'closed' : 'open',
      branch: `branch-${query.prNumber}`, title: '', htmlUrl: '', unresolvedCount: 0,
    })));
    const hook = renderHook(() => {
      const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
      useEffect(() => registerPrConsumer('session-local'), [registerPrConsumer]);
      const numbers = usePrRefsForSession('session-local').map((ref) => ref.prNumber);
      return { numbers, fetchStatusesForSession };
    }, { wrapper: PrRefsProvider });
    await waitFor(() => expect(hook.result.current.numbers).toEqual([3, 2, 1, 5, 4]));
    const queries = vi.mocked(api.getPrStatuses).mock.calls;
    expect(queries.map(([batch]) => batch.map((query) => query.prNumber))).toEqual([[5, 4, 3, 2, 1]]);

    reopened = true;
    await act(async () => hook.result.current.fetchStatusesForSession('session-local'));
    expect(hook.result.current.numbers).toEqual([4, 3, 2, 1, 5]);
    expect(queries.map(([batch]) => batch.map((query) => query.prNumber))).toEqual([[5, 4, 3, 2, 1], [3, 2, 1, 4]]);
  });

  it('recovers from a failed refresh when a push confirms the last PR merged, without querying it again', async () => {
    const [ref] = await mocks.listAllPrRefs();
    const api = window.electronAPI.gitContext;
    vi.mocked(api.listPrRefs).mockResolvedValue([ref]);
    const open = { ...ref, ok: true as const, status: 'open' as const,
      branch: 'topic', title: '', htmlUrl: ref.url, unresolvedCount: 0 };
    const getPrStatuses = vi.mocked(api.getPrStatuses).mockResolvedValueOnce([open]).mockRejectedValueOnce(new Error('offline'));
    let push!: (status: typeof open | (Omit<typeof open, 'status'> & { status: 'merged' })) => void;
    api.onPrStatusChanged = (listener) => { push = listener; return () => {}; };
    const hook = renderHook(() => {
      const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
      useEffect(() => registerPrConsumer('session-local'), [registerPrConsumer]);
      const { eligible } = useTaskPrArchiveEligibility('session-local');
      const { refreshError, successfulStatuses } = usePrStatuses('session-local');
      return { eligible, refreshError, successfulStatuses, fetchStatusesForSession };
    }, { wrapper: PrRefsProvider });
    await waitFor(() => expect(hook.result.current.successfulStatuses.size).toBe(1));
    await act(async () => hook.result.current.fetchStatusesForSession('session-local'));
    expect(hook.result.current.refreshError).toBe(true);
    await act(async () => {
      push({ ...open, status: 'merged' });
      hook.result.current.fetchStatusesForSession('session-local');
    });
    expect(hook.result.current.eligible).toBe(true);
    expect(hook.result.current.refreshError).toBe(false);
    expect(getPrStatuses).toHaveBeenCalledTimes(2);
  });

  it('loads PR refs for the account-free local data owner', async () => {
    render(
      <PrRefsProvider>
        <RefCount />
      </PrRefsProvider>,
    );

    expect(await screen.findByText('1')).toBeTruthy();
    expect(mocks.listAllPrRefs).toHaveBeenCalledOnce();
    expect(mocks.onPrRefsChanged).toHaveBeenCalledOnce();
  });
});

function RemoteRefs() {
  const { registerPrConsumer, invalidateRemotePrRefs } = usePrActions();
  const refs = usePrRefsForSession('remote-child');
  useEffect(() => registerPrConsumer('remote-child', 'home'), [registerPrConsumer]);
  return (
    <button onClick={() => invalidateRemotePrRefs('remote-child')}>remote:{refs.length}</button>
  );
}

describe('remote task association invalidation', () => {
  afterEach(cleanup);
  it.each([false, true])(
    'invalidates without consumers before remount (in flight: %s)',
    async (inFlight) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
      let finish!: (value: unknown[]) => void;
      let reads = 0;
      const ref = {
        id: 'pr',
        sessionId: 'remote-child',
        owner: 'a',
        repo: 'b',
        prNumber: 1,
        url: 'https://github.com/a/b/pull/1',
        firstSeenAt: 1,
        lastSeenAt: 1,
      };
      mocks.listAllPrRefs.mockResolvedValue([]);
      const invoke = vi.fn(async (_device: string, channel: string) => {
        if (channel !== 'git-context:pr-refs:list') return [];
        reads += 1;
        if (reads === 1)
          return inFlight
            ? await new Promise<unknown[]>((resolve) => {
                finish = resolve;
              })
            : [];
        return [ref];
      });
      window.electronAPI = {
        gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
        deviceLink: { invoke },
      } as unknown as typeof window.electronAPI;
      function Probe({ active }: { active: boolean }) {
        const { registerPrConsumer, invalidateRemotePrRefs } = usePrActions();
        const refs = usePrRefsForSession('remote-child');
        useEffect(() => {
          if (active) return registerPrConsumer('remote-child', 'home');
        }, [active, registerPrConsumer]);
        return (
          <button onClick={() => invalidateRemotePrRefs('remote-child')}>count:{refs.length}</button>
        );
      }
      const view = (active: boolean) => (
        <PrRefsProvider>
          <Probe active={active} />
        </PrRefsProvider>
      );
      const { rerender, unmount } = render(view(true));
      try {
        await act(async () => {});
        expect(reads).toBe(1);
        rerender(view(false));
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'count:0' }));
        });
        if (inFlight)
          await act(async () => {
            finish([]);
          });
        expect(reads).toBe(1);
        await act(async () => {
          rerender(view(true));
        });
        expect(screen.getByRole('button', { name: 'count:1' })).toBeTruthy();
        expect(reads).toBe(2);
        rerender(view(false));
        await act(async () => {
          rerender(view(true));
        });
        expect(reads).toBe(2);
      } finally {
        unmount();
        now.mockRestore();
      }
    },
  );

  it('suppresses PR reads while the device circuit is open, then permits a fresh read on recovery', async () => {
    mocks.listAllPrRefs.mockResolvedValue([]);
    const invoke = vi.fn(async () => []);
    window.electronAPI = {
      gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
      deviceLink: { invoke },
    } as any;
    unresponsiveDevicesStore.apply('home', true);
    try {
      render(<PrRefsProvider><RemoteRefs /></PrRefsProvider>);
      await act(async () => {});
      fireEvent.click(screen.getByRole('button', { name: 'remote:0' }));
      expect(invoke).not.toHaveBeenCalled();
      unresponsiveDevicesStore.apply('home', false);
      fireEvent.click(screen.getByRole('button', { name: 'remote:0' }));
      await waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    } finally { unresponsiveDevicesStore.clearAll(); }
  });
  it.each([false, true])(
    'refreshes empty refs without waiting for TTL (in flight: %s)',
    async (inFlight) => {
      let finish!: (value: unknown) => void;
      let reads = 0;
      const ref = {
        id: 'pr',
        sessionId: 'remote-child',
        owner: 'a',
        repo: 'b',
        prNumber: 1,
        url: 'https://github.com/a/b/pull/1',
        firstSeenAt: 1,
        lastSeenAt: 1,
      };
      mocks.listAllPrRefs.mockResolvedValue([]);
      const invoke = vi.fn(async (_device: string, channel: string) => {
        if (channel !== 'git-context:pr-refs:list') return [];
        reads += 1;
        if (reads === 1)
          return inFlight
            ? await new Promise((resolve) => {
                finish = resolve;
              })
            : [];
        return [ref];
      });
      window.electronAPI = {
        gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
        deviceLink: { invoke },
      } as any;
      render(
        <PrRefsProvider>
          <RemoteRefs />
        </PrRefsProvider>,
      );
      await waitFor(() => expect(reads).toBe(1));
      fireEvent.click(screen.getByRole('button', { name: 'remote:0' }));
      if (inFlight) {
        fireEvent.click(screen.getByRole('button', { name: 'remote:0' }));
        expect(reads).toBe(1);
        await act(async () => finish([]));
      }
      expect(await screen.findByRole('button', { name: 'remote:1' })).toBeTruthy();
      expect(reads).toBe(2);
      expect(invoke).toHaveBeenCalledWith('home', 'git-context:pr-status', [
        { sessionId: 'remote-child', queries: [{ owner: 'a', repo: 'b', prNumber: 1 }] },
      ]);
    },
  );
});

describe('remote PR read permissions', () => {
  const pr = { owner: 'a', repo: 'b', prNumber: 1 };
  const mr = { ...pr, provider: 'gitlab' as const, host: 'gitlab.example.com', prNumber: 2 };
  const refsChannel = 'git-context:pr-refs:list';
  const prChannel = 'git-context:pr-status';
  const mrChannel = 'git-context:mr-status';

  function setup(invoke: (device: string, channel: string, args: unknown[]) => Promise<unknown>) {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const events = new EventEmitter();
    const listen = (event: string) => (fn: () => void) => {
      events.on(event, fn);
      return () => events.off(event, fn);
    };
    const gitContext = {
      listAllPrRefs: vi.fn().mockResolvedValue([]),
      listPrRefs: vi.fn().mockResolvedValue([]),
      onPrRefsChanged: listen('local'),
      getPrStatuses: vi.fn().mockResolvedValue([]),
    };
    window.electronAPI = {
      gitContext,
      deviceLink: { invoke, onPeerLinkReopened: listen('open'), onPeerLinkReset: listen('reset') },
    } as never;
    const { result, unmount } = renderHook(
      () => ({ ...usePrActions(), ...usePrStatuses('remote') }),
      { wrapper: PrRefsProvider },
    );
    onTestFinished(() => {
      unmount();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });
    return { events, gitContext, result, ...result.current };
  }

  it.each([sharedTaskHostPeer('task', 'host'), providerShareHostPeer('share', 'host')])(
    'blocks explicit and implicit scoped PR reads for %s',
    async (peer) => {
      const invoke = vi.fn().mockResolvedValue([]);
      const api = setup(invoke);
      const release = api.registerPrConsumer('guest', peer);
      const stop = api.ensurePrStatus('guest', pr, peer);
      const stopImplicit = api.ensurePrStatus('guest', mr);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        api.invalidateRemotePrRefs('guest');
        api.fetchStatusesForSession('guest');
        api.events.emit('local', { sessionId: 'guest' });
        api.events.emit('open', { deviceId: peer });
        api.events.emit('reset', { deviceId: peer, offline: false });
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(2 * PR_STATUS_REFRESH_INTERVAL_MS);
      });
      stopImplicit();
      stop();
      release();
      expect(invoke).not.toHaveBeenCalled();
      expect(api.gitContext.listPrRefs).not.toHaveBeenCalled();
      expect(api.gitContext.getPrStatuses).not.toHaveBeenCalled();
    },
  );

  it('does not carry a late denial across link recovery or block sibling sessions', async () => {
    let rejectOld!: (reason: Error) => void;
    const old = new Promise<never>((_, reject) => { rejectOld = reject; });
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
      if (args[0] === 'blocked') throw new Error('[PERMISSION_DENIED] denied');
      return [];
    }).mockImplementationOnce(() => old);
    const api = setup(invoke);
    const release = api.registerPrConsumer('late', 'home');
    api.events.emit('open', { deviceId: 'home' });
    const releaseBlocked = api.registerPrConsumer('blocked', 'home');
    await act(async () => {
      rejectOld(new Error('[PERMISSION_DENIED] old link'));
      await vi.advanceTimersByTimeAsync(0);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke.mock.calls.map(([, , args]) => args[0])).toEqual(['late', 'blocked', 'late']);
    releaseBlocked();
    release();
  });

  it('keeps earlier PR results when a later batch only contains denied MRs', async () => {
    const refs = [pr, ...Array.from({ length: 10 }, (_, index) => ({ ...mr, prNumber: index + 2 }))];
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === refsChannel) return refs;
      if (channel === mrChannel) throw new Error('[PERMISSION_DENIED] denied');
      return [{ ...pr, ok: true, status: 'open' }];
    });
    const api = setup(invoke);
    const release = api.registerPrConsumer('remote', 'home');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual([refsChannel, prChannel, mrChannel]);
    expect(api.result.current.statuses.get('github:github.com/a/b#1')?.ok).toBe(true);
    expect(api.result.current.refreshError).toBe(true);
    release();
  });

  it.each([refsChannel, prChannel, mrChannel])(
    'remembers PERMISSION_DENIED on %s across invalidation, hover, focus and timers until link recovery',
    async (denied) => {
      const invoke = vi.fn(async (_device: string, channel: string) => {
        if (channel === denied) throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
        return channel === refsChannel ? [pr, mr] : [];
      });
      const calls = (channel: string) => invoke.mock.calls.filter(([, name]) => name === channel).length;
      const api = setup(invoke);
      const release = api.registerPrConsumer('remote', 'home');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        api.events.emit('open', { deviceId: 'other' });
        api.events.emit('reset', { deviceId: 'home', offline: true });
        api.invalidateRemotePrRefs('remote');
        api.fetchStatusesForSession('remote');
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(16 * 60_000);
      });
      if (denied !== refsChannel) {
        const stop = api.ensurePrStatus('remote', denied === prChannel ? pr : mr);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        stop();
        expect(calls(denied === prChannel ? mrChannel : prChannel)).toBeGreaterThan(1);
      }
      expect(calls(denied)).toBe(1);
      for (const event of ['open', 'reset']) {
        await act(async () => {
          api.events.emit(event, { deviceId: 'home', offline: false });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(calls(denied)).toBe(event === 'open' ? 2 : 3);
      }
      release();
    },
  );
});

function statusClock() {
  let now = 1_000_000;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    advance: (ms: number) => {
      now += ms;
    },
    later: () => {
      now += PR_STATUS_REFRESH_INTERVAL_MS;
    },
    restore: () => spy.mockRestore(),
  };
}

function StatusProbe({ later }: { later?: () => void }) {
  const { statuses, successfulStatuses, fetchStatusesForSession } = usePrStatuses('remote-child');
  const { registerPrConsumer } = usePrActions();
  useEffect(() => registerPrConsumer('remote-child', 'home'), [registerPrConsumer]);
  const latest = statuses.get('github:github.com/a/b#1');
  const confirmed = successfulStatuses.get('github:github.com/a/b#1');
  return (
    <button
      onClick={() => {
        later?.();
        fetchStatusesForSession('remote-child');
      }}
    >
      {confirmed?.ok ? confirmed.status : 'unknown'}:{latest?.ok === false ? 'stale' : 'fresh'}
    </button>
  );
}

it('coalesces repeat PR reads and refreshes on the next tick after a slow read', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const clock = statusClock();
  const ref = (prNumber: number) => ({ id: `pr-${prNumber}`, sessionId: 'remote-child', owner: 'a',
    repo: 'b', prNumber, url: `https://github.com/a/b/pull/${prNumber}`, firstSeenAt: 1, lastSeenAt: prNumber });
  let refs = [ref(1)];
  const statusQueries: number[][] = [];
  let finishSecondRead!: () => void;
  const secondRead = new Promise<void>((resolve) => { finishSecondRead = resolve; });
  mocks.listAllPrRefs.mockResolvedValue([]);
  type StatusArgs = [{ queries: Array<{ prNumber: number }> }];
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke: vi.fn(async (_device: string, channel: string, args: StatusArgs) => {
      if (channel === 'git-context:pr-refs:list') return refs;
      statusQueries.push(args[0].queries.map((q) => q.prNumber));
      if (statusQueries.length === 2) await secondRead;
      return args[0].queries.map((q) => ({ ...ref(q.prNumber), ok: true, status: 'open' }));
    }) },
  } as unknown as typeof window.electronAPI;
  function Probe() {
    const { registerPrConsumer, fetchStatusesForSession, invalidateRemotePrRefs } = usePrActions();
    useEffect(() => registerPrConsumer('remote-child', 'home'), [registerPrConsumer]);
    return <div>
      <button onClick={() => fetchStatusesForSession('remote-child')}>again</button>
      <button onClick={() => invalidateRemotePrRefs('remote-child')}>refs</button>
    </div>;
  }
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const { unmount } = render(<PrRefsProvider><Probe /></PrRefsProvider>);
  try {
    await act(async () => {});
    expect(statusQueries).toEqual([[1]]);
    await act(async () => fireEvent.click(screen.getByText('again')));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(statusQueries).toEqual([[1]]);
    refs = [ref(2), ref(1)];
    await act(async () => fireEvent.click(screen.getByText('refs')));
    expect(statusQueries).toEqual([[1], [2, 1]]);
    clock.advance(10_000);
    await act(async () => finishSecondRead());
    clock.advance(PR_STATUS_REFRESH_INTERVAL_MS - 10_000);
    await act(async () => { await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS); });
    expect(statusQueries).toEqual([[1], [2, 1], [2, 1]]);
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(statusQueries).toHaveLength(3);
  } finally {
    unmount();
    focus.mockRestore();
    clock.restore();
    vi.useRealTimers();
  }
});

it('retains successful session status when a failure arrives while its consumer is unmounted', async () => {
  const clock = statusClock();
  let fail!: (value: unknown) => void;
  let statusReads = 0;
  const ref = {
    id: 'pr',
    sessionId: 'remote-child',
    owner: 'a',
    repo: 'b',
    prNumber: 1,
    url: 'https://github.com/a/b/pull/1',
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
  mocks.listAllPrRefs.mockResolvedValue([]);
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'git-context:pr-refs:list') return [ref];
    statusReads += 1;
    if (statusReads === 1) return [{ ...ref, ok: true, status: 'closed' }];
    if (statusReads === 2)
      return await new Promise((resolve) => {
        fail = resolve;
      });
    return [{ ...ref, ok: false, reason: 'fetch-failed' }];
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke },
  } as any;
  const view = (visible: boolean) => (
    <PrRefsProvider>{visible ? <StatusProbe later={clock.later} /> : null}</PrRefsProvider>
  );
  const { rerender, unmount } = render(view(true));
  onTestFinished(clock.restore);
  fireEvent.click(await screen.findByRole('button', { name: 'closed:fresh' }));
  await waitFor(() => expect(statusReads).toBe(2));
  rerender(view(false));
  await act(async () => fail([{ ...ref, ok: false, reason: 'no-token' }]));
  rerender(view(true));
  expect(await screen.findByRole('button', { name: 'closed:stale' })).toBeTruthy();
  mocks.dataOwnerId = 'another-owner';
  rerender(view(true));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'closed:stale' })).toBeNull());
  unmount();
});

it('queries the latest PRs after the previous reference status request settles', async () => {
  let finish!: (value: unknown) => void;
  let latestNumber = 1;
  const queries: number[][] = [];
  const ref = (n: number) => ({
    id: `pr-${n}`,
    sessionId: 'remote-child',
    owner: 'a',
    repo: 'b',
    prNumber: n,
    url: `https://github.com/a/b/pull/${n}`,
    firstSeenAt: 1,
    lastSeenAt: n,
  });
  mocks.listAllPrRefs.mockResolvedValue([]);
  const invoke = vi.fn(async (_device: string, channel: string, args: any[]) => {
    if (channel === 'git-context:pr-refs:list') return [ref(latestNumber)];
    queries.push(args[0].queries.map((q: any) => q.prNumber));
    if (queries.length === 1)
      return await new Promise((resolve) => {
        finish = resolve;
      });
    return [{ ...ref(latestNumber), ok: true, status: 'merged' }];
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke },
  } as any;
  function Probe() {
    const { registerPrConsumer, invalidateRemotePrRefs } = usePrActions();
    const { statuses } = usePrStatuses('remote-child');
    useEffect(() => registerPrConsumer('remote-child', 'home'), [registerPrConsumer]);
    const result = statuses.get('a/b#3');
    return (
      <button onClick={() => invalidateRemotePrRefs('remote-child')}>
        {result?.ok ? result.status : 'pending'}
      </button>
    );
  }
  const { unmount } = render(
    <PrRefsProvider>
      <Probe />
    </PrRefsProvider>,
  );
  await waitFor(() => expect(queries).toEqual([[1]]));
  for (const n of [2, 3]) {
    latestNumber = n;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'pending' })));
  }
  expect(queries).toEqual([[1]]);
  await act(async () => finish([{ ...ref(1), ok: true, status: 'open' }]));
  expect(await screen.findByRole('button', { name: 'merged' })).toBeTruthy();
  expect(queries).toEqual([[1], [3]]);
  unmount();
});

it('keeps cached PR data stale until both rejected query channels recover, then clears on owner change', async () => {
  mocks.dataOwnerId = 'query-owner';
  mocks.listAllPrRefs.mockResolvedValue([]);
  const ref = { id: 'pr', sessionId: 'remote-child', owner: 'a', repo: 'b', prNumber: 1,
    url: 'https://github.com/a/b/pull/1', firstSeenAt: 1, lastSeenAt: 1 };
  let refsFail = false;
  let statusesFail = false;
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke: vi.fn(async (_device: string, channel: string) => {
      if (channel === 'git-context:pr-refs:list') {
        if (refsFail) throw new Error('tunnel timeout');
        return [ref];
      }
      if (statusesFail) throw new Error('tunnel timeout');
      return [{ ...ref, ok: true, status: 'closed' }];
    }) },
  } as any;
  function Probe() {
    const { registerPrConsumer, invalidateRemotePrRefs } = usePrActions();
    const { successfulStatuses, refreshError, fetchStatusesForSession } = usePrStatuses('remote-child');
    const refs = usePrRefsForSession('remote-child');
    const other = usePrStatuses('other-session');
    useEffect(() => registerPrConsumer('remote-child', 'home'), [registerPrConsumer]);
    return <div>
      <span>{refs.length}:{successfulStatuses.size}:{refreshError ? 'stale' : 'fresh'}</span>
      <span>other:{String(other.refreshError)}</span>
      <button onClick={() => invalidateRemotePrRefs('remote-child')}>refs</button>
      <button onClick={() => { clock.later(); fetchStatusesForSession('remote-child'); }}>statuses</button>
    </div>;
  }
  const clock = statusClock();
  onTestFinished(clock.restore);
  const view = () => <PrRefsProvider><Probe /></PrRefsProvider>;
  const { rerender, unmount } = render(view());
  await screen.findByText('1:1:fresh');
  statusesFail = true;
  await act(async () => fireEvent.click(screen.getByText('statuses')));
  expect(screen.getByText('1:1:stale')).toBeTruthy();
  refsFail = true;
  await act(async () => fireEvent.click(screen.getByText('refs')));
  expect(screen.getByText('1:1:stale')).toBeTruthy();
  expect(screen.getByText('other:false')).toBeTruthy();
  statusesFail = false;
  await act(async () => fireEvent.click(screen.getByText('statuses')));
  expect(screen.getByText('1:1:stale')).toBeTruthy();
  refsFail = false;
  await act(async () => fireEvent.click(screen.getByText('refs')));
  expect(screen.getByText('1:1:fresh')).toBeTruthy();
  refsFail = true;
  await act(async () => fireEvent.click(screen.getByText('refs')));
  mocks.dataOwnerId = 'new-query-owner';
  rerender(view());
  expect(screen.queryByText('1:1:stale')).toBeNull();
  unmount();
});

it('marks rejected local push refresh stale and recovers through the existing focus refresh', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  mocks.dataOwnerId = 'local-refresh-owner';
  const ref = { id: 'local-pr', sessionId: 'session-local', owner: 'a', repo: 'b', prNumber: 1,
    url: 'https://github.com/a/b/pull/1', firstSeenAt: 1, lastSeenAt: 1 };
  let changed!: (data: { sessionId: string; pluginTaskPrOnly?: boolean }) => void;
  let failed = false;
  const listPrRefs = vi.fn(async () => {
    if (failed) throw new Error('IPC unavailable');
    return [ref];
  });
  window.electronAPI = { gitContext: {
    listAllPrRefs: vi.fn(async () => [ref]),
    listPrRefs,
    getPrStatuses: vi.fn(async () => [{ ...ref, ok: true, status: 'merged' }]),
    onPrRefsChanged: (callback: typeof changed) => { changed = callback; return () => {}; },
  } } as any;
  function Probe() {
    const { registerPrConsumer } = usePrActions();
    const { refreshError } = usePrStatuses('session-local');
    const refs = usePrRefsForSession('session-local');
    useEffect(() => registerPrConsumer('session-local'), [registerPrConsumer]);
    return <span>{refs.length}:{refreshError ? 'stale' : 'fresh'}</span>;
  }
  const { unmount } = render(<PrRefsProvider><Probe /></PrRefsProvider>);
  await screen.findByText('1:fresh');
  const reads = listPrRefs.mock.calls.length;
  await act(async () => changed({ sessionId: 'session-local', pluginTaskPrOnly: true }));
  expect(listPrRefs).toHaveBeenCalledTimes(reads);
  failed = true;
  await act(async () => changed({ sessionId: 'session-local' }));
  expect(screen.getByText('1:stale')).toBeTruthy();
  failed = false;
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(screen.getByText('1:fresh')).toBeTruthy();
  failed = true;
  await act(async () => changed({ sessionId: 'session-local' }));
  expect(screen.getByText('1:stale')).toBeTruthy();
  failed = false;
  await act(async () => changed({ sessionId: 'session-local' }));
  expect(screen.getByText('1:fresh')).toBeTruthy();
  unmount();
  focus.mockRestore();
});

it('invalidates confirmed PR status on not-found across remounts and later transient failures', async () => {
  mocks.dataOwnerId = 'not-found-owner';
  mocks.listAllPrRefs.mockResolvedValue([]);
  const ref = { id: 'pr', sessionId: 'remote-child', owner: 'a', repo: 'b', prNumber: 1,
    url: 'https://github.com/a/b/pull/1', firstSeenAt: 1, lastSeenAt: 1 };
  let status: any = { ...ref, ok: true, status: 'closed' };
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke: vi.fn(async (_device: string, channel: string) =>
      channel === 'git-context:pr-refs:list' ? [ref] : [status]) },
  } as any;
  const clock = statusClock();
  onTestFinished(clock.restore);
  const view = (visible: boolean) => (
    <PrRefsProvider>{visible ? <StatusProbe later={clock.later} /> : null}</PrRefsProvider>
  );
  const { rerender, unmount } = render(view(true));
  await screen.findByRole('button', { name: 'closed:fresh' });
  for (const reason of ['not-found', 'fetch-failed', 'no-token']) {
    status = { ...ref, ok: false, reason };
    await act(async () => fireEvent.click(screen.getByRole('button')));
    expect(screen.getByRole('button', { name: 'unknown:stale' })).toBeTruthy();
    rerender(view(false));
    rerender(view(true));
    await screen.findByRole('button', { name: 'unknown:stale' });
  }
  status = { ...ref, ok: true, status: 'merged' };
  await act(async () => fireEvent.click(screen.getByRole('button')));
  expect(screen.getByRole('button', { name: 'merged:fresh' })).toBeTruthy();
  unmount();
});

it('shares task-wide archive eligibility with the final preflight reader', async () => {
  const refs = [1, 2].map(prNumber => ({ id: `ref-${prNumber}`, sessionId: 'archive',
    owner: 'a', repo: 'b', prNumber, url: '', firstSeenAt: 1, lastSeenAt: 1 }));
  let secondMerged = false;
  let failed = false;
  let changed!: (data: { sessionId: string }) => void;
  let read = () => false;
  window.electronAPI = { gitContext: {
    listAllPrRefs: async () => [...refs], listPrRefs: async () => [...refs],
    onPrRefsChanged: (listener: typeof changed) => { changed = listener; return () => {}; },
    getPrStatuses: async (queries: typeof refs) => {
      if (failed) throw new Error('offline');
      return queries.map((ref) => ({ ...ref, ok: true, status: ref.prNumber === 1 || secondMerged ? 'merged' : 'open' }));
    },
  } } as unknown as typeof window.electronAPI;
  function Probe() {
    const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
    const { eligible, checkEligibility } = useTaskPrArchiveEligibility('archive');
    read = checkEligibility;
    useEffect(() => registerPrConsumer('archive'), [registerPrConsumer]);
    return <button onClick={() => fetchStatusesForSession('archive')}>{eligible ? 'complete' : 'incomplete'}</button>;
  }
  const { unmount } = render(<PrRefsProvider><Probe /></PrRefsProvider>);
  await act(async () => {});
  const preflightRead = read;
  expect(preflightRead()).toBe(false);
  secondMerged = true;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'incomplete' })));
  expect(screen.getByRole('button', { name: 'complete' })).toBeTruthy();
  expect(preflightRead()).toBe(true);
  failed = true;
  refs.push({ ...refs[0], id: 'ref-3', prNumber: 3 });
  await act(async () => changed({ sessionId: 'archive' }));
  expect(preflightRead()).toBe(false);
  expect(screen.getByRole('button', { name: 'incomplete' })).toBeTruthy();
  unmount();
});

it('fetches statuses for every associated PR beyond the displayed three', async () => {
  const refs = [1, 2, 3, 4, 5].map(prNumber => ({ id: `ref-${prNumber}`, sessionId: 'many',
    owner: 'a', repo: 'b', prNumber, url: '', firstSeenAt: 1, lastSeenAt: 1 }));
  const getPrStatuses = vi.fn(async (queries: typeof refs) =>
    queries.map(q => ({ ...q, ok: true, status: 'merged' })));
  window.electronAPI = { gitContext: {
    listAllPrRefs: async () => refs, listPrRefs: async () => refs,
    onPrRefsChanged: () => () => {}, getPrStatuses,
  } } as unknown as typeof window.electronAPI;
  function Probe() {
    const { registerPrConsumer } = usePrActions();
    const { eligible } = useTaskPrArchiveEligibility('many');
    useEffect(() => registerPrConsumer('many'), [registerPrConsumer]);
    return <div>{eligible ? 'complete' : 'incomplete'}</div>;
  }
  const { unmount } = render(<PrRefsProvider><Probe /></PrRefsProvider>);
  await act(async () => {});
  expect(screen.getByText('complete')).toBeTruthy();
  expect(getPrStatuses.mock.calls.flatMap(([queries]) => queries)).toHaveLength(5);
  unmount();
});

it('sends background PR reads to one remote computer one at a time', async () => {
  const pending: Array<{ sessionId: string; settle: (fail: boolean) => void }> = [];
  const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => {
    if (channel !== 'git-context:pr-refs:list') return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      pending.push({
        sessionId: String(args[0]),
        settle: (fail) => (fail ? reject(new Error('DEVICE_LINK_TIMEOUT')) : resolve([])),
      });
    });
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: () => () => {} },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;
  function Row({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer(sessionId, 'home'), [registerPrConsumer, sessionId]);
    return null;
  }
  const { unmount } = render(
    <PrRefsProvider>
      <Row sessionId="a" />
      <Row sessionId="b" />
      <Row sessionId="c" />
    </PrRefsProvider>,
  );
  await act(async () => {});
  expect(pending.map((p) => p.sessionId)).toEqual(['a']);
  await act(async () => pending[0].settle(true));
  expect(pending.map((p) => p.sessionId)).toEqual(['a', 'b']);
  await act(async () => pending[1].settle(false));
  expect(pending.map((p) => p.sessionId)).toEqual(['a', 'b', 'c']);
  unmount();
});

it.each(['leave', 'owner'])('discards queued remote reads after %s', async (change) => {
  mocks.dataOwnerId = 'queue-old-owner';
  const sentOwners: Array<string | null> = [];
  let finish!: (value: unknown[]) => void;
  const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => {
    sentOwners.push(mocks.dataOwnerId);
    if (channel === 'git-context:pr-refs:list' && args[0] === 'a') {
      return new Promise<unknown[]>((resolve) => {
        finish = resolve;
      });
    }
    return Promise.resolve([]);
  });
  const ref = {
    id: 'b-pr',
    sessionId: 'b',
    owner: 'a',
    repo: 'b',
    prNumber: 1,
    url: '',
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
  window.electronAPI = {
    gitContext: { listAllPrRefs: async () => [ref], onPrRefsChanged: () => () => {} },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;
  function Rows() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => {
      const offA = registerPrConsumer('a', 'home');
      const offB = registerPrConsumer('b', 'home');
      return () => {
        offA();
        offB();
      };
    }, [registerPrConsumer]);
    return null;
  }
  const view = render(
    <PrRefsProvider>
      <Rows />
    </PrRefsProvider>,
  );
  await act(async () => {});
  expect(invoke).toHaveBeenCalledTimes(1);
  if (change === 'leave') view.rerender(<PrRefsProvider>{null}</PrRefsProvider>);
  else {
    mocks.dataOwnerId = 'queue-new-owner';
    view.rerender(
      <PrRefsProvider>
        <Rows />
      </PrRefsProvider>,
    );
  }
  await act(async () => finish([]));
  expect(sentOwners.filter((owner) => owner === 'queue-old-owner')).toHaveLength(1);
  expect(invoke).toHaveBeenCalledTimes(change === 'leave' ? 1 : 2);
  if (change === 'owner') expect(invoke.mock.calls[1][1]).toBe('git-context:pr-status');
  view.unmount();
});

it('applies pushed PR status immediately to matching local sessions without affecting remote or unrelated rows', async () => {
  mocks.dataOwnerId = 'live-push-owner';
  const statusPushRef: { current: ((status: Record<string, unknown>) => void) | null } = { current: null };
  const unsubStatus = vi.fn();
  const localRef = {
    id: 'ref-local',
    sessionId: 'local-session',
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 419,
    url: 'https://github.com/makecindy/cindy/pull/419',
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
  const unrelatedRef = {
    id: 'ref-other',
    sessionId: 'other-local-session',
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 999,
    url: 'https://github.com/makecindy/cindy/pull/999',
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
  const remoteRef = { ...localRef, id: 'ref-remote', sessionId: 'remote-session' };
  const getPrStatuses = vi.fn(async (queries: Array<{ owner: string; repo: string; prNumber: number }>) =>
    queries.map((q) => ({ ...q, ok: true, status: 'open', title: 't', htmlUrl: '', branch: 'b' })),
  );
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'git-context:pr-refs:list') return [remoteRef];
    if (channel === 'git-context:pr-status') {
      return [{ owner: 'makecindy', repo: 'cindy', prNumber: 419, ok: true, status: 'draft', title: 'r', htmlUrl: '', branch: 'b' }];
    }
    return [];
  });
  window.electronAPI = {
    gitContext: {
      listAllPrRefs: async () => [localRef, unrelatedRef],
      listPrRefs: async () => [localRef],
      onPrRefsChanged: () => () => {},
      onPrStatusChanged: (cb: (status: Record<string, unknown>) => void) => {
        statusPushRef.current = cb;
        return unsubStatus;
      },
      getPrStatuses,
    },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;

  let unrelatedRenders = 0;
  function LocalProbe() {
    const { registerPrConsumer } = usePrActions();
    const status = usePrStatus('local-session', 'makecindy/cindy#419');
    const { eligible } = useTaskPrArchiveEligibility('local-session');
    useEffect(() => registerPrConsumer('local-session'), [registerPrConsumer]);
    return (
      <div data-testid="local">
        {status?.ok ? status.status : 'none'}:{eligible ? 'archive' : 'keep'}
      </div>
    );
  }
  function UnrelatedProbe() {
    unrelatedRenders += 1;
    const status = usePrStatus('other-local-session', 'makecindy/cindy#999');
    return <div data-testid="unrelated">{status?.ok ? status.status : 'none'}</div>;
  }
  function RemoteProbe() {
    const { registerPrConsumer } = usePrActions();
    const status = usePrStatus('remote-session', 'makecindy/cindy#419');
    useEffect(() => registerPrConsumer('remote-session', 'home-mac'), [registerPrConsumer]);
    return <div data-testid="remote">{status?.ok ? status.status : 'none'}</div>;
  }

  const view = render(
    <PrRefsProvider>
      <LocalProbe />
      <UnrelatedProbe />
      <RemoteProbe />
    </PrRefsProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId('local').textContent).toBe('open:keep');
    expect(screen.getByTestId('remote').textContent).toBe('draft');
  });
  const readsBeforePush = getPrStatuses.mock.calls.length;
  const rendersBeforePush = unrelatedRenders;

  await act(async () => {
    statusPushRef.current?.({
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 419,
      ok: true,
      status: 'merged',
      title: 't',
      htmlUrl: 'https://github.com/makecindy/cindy/pull/419',
      branch: 'b',
      observedAt: 2_000,
      revision: 'rev-2',
    });
  });

  expect(screen.getByTestId('local').textContent).toBe('merged:archive');
  expect(screen.getByTestId('remote').textContent).toBe('draft');
  expect(getPrStatuses).toHaveBeenCalledTimes(readsBeforePush);
  expect(unrelatedRenders).toBe(rendersBeforePush);

  mocks.dataOwnerId = null;
  view.rerender(
    <PrRefsProvider>
      <LocalProbe />
    </PrRefsProvider>,
  );
  expect(unsubStatus).toHaveBeenCalledOnce();
  const stalePush = statusPushRef.current;
  await act(async () => {
    stalePush?.({
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 419,
      ok: true,
      status: 'closed',
      title: 't',
      htmlUrl: '',
      branch: 'b',
    });
  });
  expect(screen.getByTestId('local').textContent).toBe('none:keep');
  view.unmount();
});

it('rejects stale ownerStamp pushes and prevents an in-flight multi-batch query from overwriting a newer push', async () => {
  onTestFinished(() => dataOwnerGenerationTesting.reset());
  mocks.dataOwnerId = 'owner-b';
  setDataOwnerGeneration('owner-b', 2);

  const refs = Array.from({ length: 12 }, (_, i) => ({
    id: `ref-${i + 1}`,
    sessionId: 'multi-batch',
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: i + 1,
    url: `https://github.com/makecindy/cindy/pull/${i + 1}`,
    firstSeenAt: 1,
    lastSeenAt: 1,
  }));

  const statusPushRef: {
    current: ((status: Record<string, unknown>, ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number }) => void) | null;
  } = { current: null };
  let resolveSecondBatch!: (value: Array<Record<string, unknown>>) => void;
  let fetchCount = 0;
  const getPrStatuses = vi.fn((queries: Array<{ owner: string; repo: string; prNumber: number }>) => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return Promise.resolve(
        queries.map((q) => ({ ...q, ok: true, status: 'open', title: 't', htmlUrl: '', branch: 'b', observedAt: 1_000 })),
      );
    }
    if (fetchCount === 2) {
      return new Promise<Array<Record<string, unknown>>>((resolve) => {
        resolveSecondBatch = resolve;
      });
    }
    return Promise.resolve(
      queries.map((q) => ({ ...q, ok: true, status: 'closed', title: 't', htmlUrl: '', branch: 'b', observedAt: 3_000 })),
    );
  });

  window.electronAPI = {
    gitContext: {
      listAllPrRefs: async () => refs,
      listPrRefs: async () => refs,
      onPrRefsChanged: () => () => {},
      onPrStatusChanged: (
        cb: (status: Record<string, unknown>, ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number }) => void,
      ) => {
        statusPushRef.current = cb;
        return () => {};
      },
      getPrStatuses,
    },
  } as unknown as typeof window.electronAPI;

  function Probe() {
    const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
    const pr1 = usePrStatus('multi-batch', 'makecindy/cindy#1');
    const pr12 = usePrStatus('multi-batch', 'makecindy/cindy#12');
    useEffect(() => registerPrConsumer('multi-batch'), [registerPrConsumer]);
    return (
      <div>
        <span data-testid="pr1">{pr1?.ok ? pr1.status : 'none'}</span>
        <span data-testid="pr12">{pr12?.ok ? pr12.status : 'none'}</span>
        <button onClick={() => fetchStatusesForSession('multi-batch')}>refresh</button>
      </div>
    );
  }

  const view = render(
    <PrRefsProvider>
      <Probe />
    </PrRefsProvider>,
  );

  await waitFor(() => expect(getPrStatuses).toHaveBeenCalledTimes(2));

  await act(async () => {
    statusPushRef.current?.(
      { owner: 'makecindy', repo: 'cindy', prNumber: 1, ok: true, status: 'closed', title: 'wrong-owner', htmlUrl: '', branch: 'b', observedAt: 9_999 },
      { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    );
    statusPushRef.current?.(
      { owner: 'makecindy', repo: 'cindy', prNumber: 1, ok: true, status: 'closed', title: 'old-gen', htmlUrl: '', branch: 'b', observedAt: 9_999 },
      { dataOwnerId: 'owner-b', ownerGeneration: 1 },
    );
  });
  expect(screen.getByTestId('pr1').textContent).toBe('none');

  await act(async () => {
    statusPushRef.current?.(
      { owner: 'makecindy', repo: 'cindy', prNumber: 1, ok: true, status: 'merged', title: 'fresh', htmlUrl: '', branch: 'b', observedAt: 2_000 },
      { dataOwnerId: 'owner-b', ownerGeneration: 2 },
    );
  });
  expect(screen.getByTestId('pr1').textContent).toBe('merged');

  await act(async () => {
    resolveSecondBatch(
      refs.slice(10).map((q) => ({ owner: q.owner, repo: q.repo, prNumber: q.prNumber, ok: true, status: 'open', title: 't', htmlUrl: '', branch: 'b', observedAt: 1_500 })),
    );
  });
  await waitFor(() => expect(screen.getByTestId('pr12').textContent).toBe('open'));
  expect(screen.getByTestId('pr1').textContent).toBe('merged');

  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'refresh' })));
  await waitFor(() => expect(screen.getByTestId('pr12').textContent).toBe('closed'));
  expect(screen.getByTestId('pr1').textContent).toBe('merged');
  expect(getPrStatuses.mock.calls.slice(2).flatMap(([queries]) => queries.map((query) => query.prNumber))).not.toContain(1);
  view.unmount();
});

it('only escalates expired configured GitLab credentials (including fallback no-token) and reports all expired hosts sorted', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: english } } });
  const unconfigured = {
    id: 'mr-unconfigured',
    sessionId: 'sess-gl',
    provider: 'gitlab' as const,
    host: 'git.legacy.internal',
    owner: 'team',
    repo: 'app',
    prNumber: 11,
    url: 'https://git.legacy.internal/team/app/-/merge_requests/11',
    firstSeenAt: 1,
    lastSeenAt: 2,
  };
  const expired = {
    id: 'mr-expired',
    sessionId: 'sess-gl',
    provider: 'gitlab' as const,
    host: 'gitlab.configured.internal',
    owner: 'team',
    repo: 'api',
    prNumber: 22,
    url: 'https://gitlab.configured.internal/team/api/-/merge_requests/22',
    firstSeenAt: 3,
    lastSeenAt: 4,
  };
  const duplicate = { ...expired, id: 'mr-second-link', sessionId: 'sess-gl-second' };
  const expiredFallbackError = {
    id: 'mr-expired-fallback',
    sessionId: 'sess-gl',
    provider: 'gitlab' as const,
    host: 'alpha.gitlab.internal',
    owner: 'team',
    repo: 'web',
    prNumber: 33,
    url: 'https://alpha.gitlab.internal/team/web/-/merge_requests/33',
    firstSeenAt: 5,
    lastSeenAt: 6,
  };
  onTestFinished(() => dataOwnerGenerationTesting.reset());
  mocks.dataOwnerId = 'gitlab-owner';
  setDataOwnerGeneration('gitlab-owner', 3);
  const stamp = { dataOwnerId: 'gitlab-owner', ownerGeneration: 3 };
  let push!: (status: Record<string, unknown>, ownerStamp: typeof stamp) => void;
  let includeExpired = false;
  let includeFallbackExpired = false;
  const getPrStatuses = vi.fn(async (queries: Array<{ host?: string; owner: string; repo: string; prNumber: number; provider?: 'github' | 'gitlab' }>) =>
    queries.map((q) => {
      if (q.host === expired.host && includeExpired) {
        return { ...q, ok: false as const, reason: 'glab-not-logged-in' as const, authExpired: true };
      }
      if (q.host === expiredFallbackError.host && includeFallbackExpired) {
        return { ...q, ok: false as const, reason: 'no-token' as const, authExpired: true };
      }
      return { ...q, ok: false as const, reason: 'glab-missing' as const };
    }),
  );
  window.electronAPI = {
    gitContext: {
      listAllPrRefs: vi.fn().mockResolvedValue([unconfigured, expired, expiredFallbackError, duplicate]),
      listPrRefs: vi.fn().mockResolvedValue([unconfigured, expired, expiredFallbackError]),
      onPrRefsChanged: vi.fn(() => () => undefined),
      onPrStatusChanged: (cb: typeof push) => {
        push = cb;
        return () => {};
      },
      getPrStatuses,
    },
  } as unknown as typeof window.electronAPI;

  const localIds = new Set(['sess-gl', duplicate.sessionId]);
  function Probe() {
    const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
    const auth = useLocalPrAuthAlerts(localIds);
    useEffect(() => registerPrConsumer('sess-gl'), [registerPrConsumer]);
    return (
      <div>
        <I18nextProvider i18n={i18n}>
          <EnvironmentHealthStrip
            alerts={buildEnvironmentHealthAlerts({ prAuth: auth })}
            onAction={() => {}}
            onDismiss={() => {}}
          />
        </I18nextProvider>
        <span data-testid="auth">{JSON.stringify(auth)}</span>
        <button onClick={() => {
          for (const id of localIds) fetchStatusesForSession(id);
        }}>refresh</button>
      </div>
    );
  }

  const view = render(
    <PrRefsProvider>
      <Probe />
    </PrRefsProvider>,
  );
  await waitFor(() => expect(getPrStatuses).toHaveBeenCalledTimes(1));
  expect(JSON.parse(screen.getByTestId('auth').textContent ?? '{}')).toEqual({});

  includeExpired = true;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'refresh' })));
  expect(getPrStatuses).toHaveBeenCalledWith([expect.objectContaining({ host: expired.host, prNumber: expired.prNumber })]);
  await waitFor(() =>
    expect(JSON.parse(screen.getByTestId('auth').textContent ?? '{}')).toEqual({
      gitlab: {
        reason: 'glab-not-logged-in',
        affectedPrCount: 1,
        host: 'gitlab.configured.internal',
        hosts: ['gitlab.configured.internal'],
      },
    }),
  );

  expect(screen.getByText('GitLab connection expired')).toBeTruthy();
  expect(screen.getByText('Affects status updates for 1 PR.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Configure GitLab' })).toBeTruthy();
  includeFallbackExpired = true;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'refresh' })));
  await waitFor(() =>
    expect(JSON.parse(screen.getByTestId('auth').textContent ?? '{}')).toEqual({
      gitlab: {
        reason: 'glab-not-logged-in',
        affectedPrCount: 2,
        host: 'alpha.gitlab.internal',
        hosts: ['alpha.gitlab.internal', 'gitlab.configured.internal'],
      },
    }),
  );
  expect(screen.getByText('Affects status updates for 2 PRs.')).toBeTruthy();
  const recovered = { ok: true, status: 'merged', observedAt: 4000 };
  await act(async () => push({ ...expired, ...recovered }, stamp));
  expect(JSON.parse(screen.getByTestId('auth').textContent ?? '{}')).toEqual({
    gitlab: {
      reason: 'glab-not-logged-in',
      affectedPrCount: 1,
      host: expiredFallbackError.host,
      hosts: [expiredFallbackError.host],
    },
  });
  expect(screen.getByText('Affects status updates for 1 PR.')).toBeTruthy();
  await act(async () => push({ ...expiredFallbackError, ...recovered }, stamp));
  expect(JSON.parse(screen.getByTestId('auth').textContent ?? '{}')).toEqual({});
  expect(screen.queryByTestId('inbox-environment-health')).toBeNull();
  view.unmount();
});

it('asks a Host without PR references once per link, keeps its tasks unarchivable and quiet, and still retries transient failures', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  mocks.dataOwnerId = 'host-owner';
  mocks.log.warn.mockClear();
  const ipcEvents = new EventEmitter();
  const ref = (sessionId: string) => ({ id: `pr-${sessionId}`, sessionId, owner: 'a', repo: 'b', prNumber: 1,
    url: 'https://github.com/a/b/pull/1', firstSeenAt: 1, lastSeenAt: 1 });
  const transient = {
    timeout: '[DEVICE_LINK_TIMEOUT] no result within 30000ms',
    policy: '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required',
  };
  let peer: 'host' | keyof typeof transient | 'upgraded' = 'host';
  const fail = (message: string) => new Error(`Error invoking remote method 'device-link:invoke': Error: ${message}`);
  const ipcInvoke = vi.fn(async (_method: string, request: { channel: string; args: unknown[] }) => {
    if (peer === 'host') throw fail(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${request.channel}' not allowed remotely`);
    if (peer !== 'upgraded') throw fail(transient[peer]);
    const query = request.args[0] as { sessionId: string } | string;
    return request.channel === 'git-context:pr-refs:list'
      ? [ref(query as string)]
      : [{ ...ref((query as { sessionId: string }).sessionId), ok: true, status: 'merged' }];
  });
  const bridge = createRemoteReadBridge({ invoke: ipcInvoke, on: ipcEvents.on.bind(ipcEvents) });
  window.electronAPI = {
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: () => () => {} },
    deviceLink: { invoke: bridge.invoke },
  } as unknown as typeof window.electronAPI;
  function Row({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer, invalidateRemotePrRefs } = usePrActions();
    const { refreshError } = usePrStatuses(sessionId);
    const { eligible } = useTaskPrArchiveEligibility(sessionId);
    useEffect(() => registerPrConsumer(sessionId, 'host-device'), [registerPrConsumer, sessionId]);
    return (
      <button onClick={() => invalidateRemotePrRefs(sessionId)}>
        {sessionId}:{refreshError ? 'stale' : 'fresh'}:{eligible ? 'archivable' : 'kept'}
      </button>
    );
  }
  const tree = (ids: string[]) => <PrRefsProvider>{ids.map((id) => <Row key={id} sessionId={id} />)}</PrRefsProvider>;
  const refsWarnings = () => mocks.log.warn.mock.calls.filter(([message]) => message === 'remote pr refs fetch failed');
  const refocus = () => act(async () => window.dispatchEvent(new Event('focus')));
  const { rerender, unmount } = render(tree(['a', 'b']));
  try {
    await act(async () => {});
    for (let round = 0; round < 3; round++) await refocus();
    await act(async () => fireEvent.click(screen.getByText('a:stale:kept')));
    rerender(tree(['a', 'b', 'c']));
    await refocus();
    expect(ipcInvoke).toHaveBeenCalledOnce();
    expect(refsWarnings()).toHaveLength(0);
    for (const id of ['a', 'b', 'c']) expect(screen.getByText(`${id}:stale:kept`)).toBeTruthy();

    ipcEvents.emit(DEVICE_LINK_PUSH.PEER_LINK_RESET, {}, { deviceId: 'host-device' });
    let sends = 1;
    for (const failure of ['timeout', 'policy', 'policy'] as const) {
      peer = failure;
      await refocus();
      sends += 3;
      expect(ipcInvoke).toHaveBeenCalledTimes(sends);
      expect(refsWarnings()).toHaveLength(sends - 1);
    }
    peer = 'upgraded';
    await refocus();
    expect(await screen.findByText('a:fresh:archivable')).toBeTruthy();
    expect(screen.getByText('b:fresh:archivable')).toBeTruthy();
    expect(screen.getByText('c:fresh:archivable')).toBeTruthy();
  } finally {
    unmount();
    focus.mockRestore();
  }
});

it('deduplicates fresh remote PR status reads across sibling sessions on the same device and refreshes after the interval', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const clock = statusClock();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  mocks.listAllPrRefs.mockResolvedValue([]);
  let currentStatus: 'open' | 'merged' = 'open';
  const statusCalls: Array<{ sessionId: string; prs: number[] }> = [];
  const makeRef = (sessionId: string) => ({
    id: `pr-${sessionId}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 42,
    url: 'https://github.com/makecindy/cindy/pull/42',
    firstSeenAt: 1,
    lastSeenAt: 1,
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: {
      invoke: vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        if (channel === 'git-context:pr-refs:list') return [makeRef(String(args[0]))];
        const req = args[0] as { sessionId: string; queries: Array<{ prNumber: number }> };
        statusCalls.push({ sessionId: req.sessionId, prs: req.queries.map((q) => q.prNumber) });
        return req.queries.map((q) => ({ ...makeRef(req.sessionId), ...q, ok: true, status: currentStatus }));
      }),
    },
  } as unknown as typeof window.electronAPI;
  function SessionStatus({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer } = usePrActions();
    const status = usePrStatus(sessionId, 'makecindy/cindy#42');
    useEffect(() => registerPrConsumer(sessionId, 'mac-studio'), [registerPrConsumer, sessionId]);
    return <span data-testid={`status-${sessionId}`}>{status?.ok ? status.status : 'none'}</span>;
  }
  const { unmount } = render(
    <PrRefsProvider>
      <SessionStatus sessionId="sess-a" />
      <SessionStatus sessionId="sess-b" />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {});
    expect(screen.getByTestId('status-sess-a').textContent).toBe('open');
    expect(screen.getByTestId('status-sess-b').textContent).toBe('open');
    expect(statusCalls).toEqual([{ sessionId: 'sess-a', prs: [42] }]);

    currentStatus = 'merged';
    clock.advance(PR_STATUS_REFRESH_INTERVAL_MS);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(screen.getByTestId('status-sess-a').textContent).toBe('merged');
    expect(screen.getByTestId('status-sess-b').textContent).toBe('merged');
    expect(statusCalls).toEqual([
      { sessionId: 'sess-a', prs: [42] },
      { sessionId: 'sess-a', prs: [42] },
    ]);
  } finally {
    unmount();
    focus.mockRestore();
    clock.restore();
    vi.useRealTimers();
  }
});

it('pauses periodic remote PR polling while host window is hidden and resumes when shown', async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mocks.listAllPrRefs.mockResolvedValue([]);
  let emitHidden: ((value: boolean) => void) | undefined;
  const invoke = vi.fn(async () => []);
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    onWindowHiddenChange: (cb: (value: boolean) => void) => {
      emitHidden = cb;
      return () => {
        emitHidden = undefined;
      };
    },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;

  function Probe() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer('hidden-remote-session', 'hidden-host'), [registerPrConsumer]);
    return null;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Probe />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitHidden?.(true);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitHidden?.(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('aborts queued sibling remote PR reads in the device lane once the device becomes unresponsive or disconnected', async () => {
  mocks.listAllPrRefs.mockResolvedValue([]);
  const pending: Array<{ sessionId: string; reject: (error: Error) => void }> = [];
  const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => {
    if (channel !== 'git-context:pr-refs:list') return Promise.resolve([]);
    return new Promise((_resolve, reject) => {
      pending.push({ sessionId: String(args[0]), reject });
    });
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;

  function Row({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer(sessionId, 'lane-device'), [registerPrConsumer, sessionId]);
    return null;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Row sessionId="lane-a" />
      <Row sessionId="lane-b" />
      <Row sessionId="lane-c" />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {});
    expect(pending.map((item) => item.sessionId)).toEqual(['lane-a']);

    unresponsiveDevicesStore.apply('lane-device', true);
    remoteProjectsStore.setDeviceSessions('lane-device', 'Lane Device', []);
    remoteProjectsStore.markDeviceDisconnected('lane-device');
    await act(async () => {
      pending[0].reject(new Error('[DEVICE_LINK_TIMEOUT] SYNC_FAILED'));
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    unresponsiveDevicesStore.clearAll();
    remoteProjectsStore.removeDevice('lane-device');
  }
});

it('backs off periodic remote PR refs polling per device on transient failures and resets on reconnect', async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mocks.listAllPrRefs.mockResolvedValue([]);
  let emitReopened: ((payload: { deviceId: string }) => void) | undefined;
  let shouldFail = true;
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel !== 'git-context:pr-refs:list') return [];
    if (shouldFail) throw new Error('[DEVICE_LINK_TIMEOUT] SYNC_FAILED');
    return [];
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: {
      invoke,
      onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
        emitReopened = cb;
        return () => {
          emitReopened = undefined;
        };
      },
    },
  } as unknown as typeof window.electronAPI;

  function Rows() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => {
      const off1 = registerPrConsumer('bo-1', 'bo-device');
      const off2 = registerPrConsumer('bo-2', 'bo-device');
      return () => {
        off1();
        off2();
      };
    }, [registerPrConsumer]);
    return null;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Rows />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    invoke.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(invoke).toHaveBeenCalledTimes(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 3);
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 3);
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    shouldFail = false;
    await act(async () => {
      emitReopened?.({ deviceId: 'bo-device' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('skips PR refs initialization and periodic polling in a prewarmed spare secondary window until assigned', async () => {
  vi.useFakeTimers();
  const originalUrl = window.location.href;
  window.history.replaceState(null, '', '?secondaryWindow=1&spare=1');
  __resetSecondaryWindowStateForTests();
  mocks.listAllPrRefs.mockClear();
  mocks.listAllPrRefs.mockResolvedValue([]);
  window.electronAPI = {
    gitContext: {
      listAllPrRefs: mocks.listAllPrRefs,
      onPrRefsChanged: mocks.onPrRefsChanged,
      listPrRefs: vi.fn().mockResolvedValue([]),
      getPrStatuses: vi.fn().mockResolvedValue([]),
    },
  } as unknown as typeof window.electronAPI;

  const { unmount } = render(
    <PrRefsProvider>
      <RefCount />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(mocks.listAllPrRefs).not.toHaveBeenCalled();

    await act(async () => {
      applySecondaryWindowAssignment({
        assignmentId: 1,
        sessionId: 'session-local',
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.listAllPrRefs).toHaveBeenCalledOnce();
  } finally {
    unmount();
    __resetSecondaryWindowStateForTests();
    window.history.replaceState(null, '', originalUrl);
    vi.useRealTimers();
  }
});

it('does not bypass periodic backoff on routine online presence busy ticks in PrRefsProvider', async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mocks.listAllPrRefs.mockResolvedValue([]);
  let emitPresence:
    | ((snap: { deviceId: string; online: boolean; busy?: boolean; remoteControlEnabled?: boolean }) => void)
    | undefined;
  let shouldFail = true;
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel !== 'git-context:pr-refs:list') return [];
    if (shouldFail) throw new Error('[DEVICE_LINK_TIMEOUT] SYNC_FAILED');
    return [];
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: {
      invoke,
      onPresenceChanged: (cb: NonNullable<typeof emitPresence>) => {
        emitPresence = cb;
        return () => {
          emitPresence = undefined;
        };
      },
    },
  } as unknown as typeof window.electronAPI;

  function Row() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer('busy-session', 'busy-device'), [registerPrConsumer]);
    return null;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Row />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockClear();

    await act(async () => {
      emitPresence?.({ deviceId: 'busy-device', online: true, busy: true });
      emitPresence?.({ deviceId: 'busy-device', online: true, busy: false });
      emitPresence?.({ deviceId: 'busy-device', online: true, busy: true });
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(invoke).toHaveBeenCalledTimes(0);

    shouldFail = false;
    await act(async () => {
      emitPresence?.({ deviceId: 'busy-device', online: false });
      emitPresence?.({ deviceId: 'busy-device', online: true, busy: false });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('isolates session-level NOT_FOUND failures and rotates device-level timeout probes so healthy siblings are never starved', async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mocks.listAllPrRefs.mockResolvedValue([]);
  const makeRef = (sessionId: string, prNumber: number) => ({
    id: `pr-${sessionId}-${prNumber}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
  });
  let failureMode: 'not-found' | 'timeout' = 'not-found';
  let healthyPrNumber = 0;
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:pr-refs:list') {
      const sid = String(args[0]);
      if (sid === 'bad-session') {
        throw new Error(
          failureMode === 'not-found'
            ? '[NOT_FOUND] session deleted on remote host'
            : '[INVOKE_TIMEOUT] peer did not answer in time',
        );
      }
      return healthyPrNumber > 0 ? [makeRef(sid, healthyPrNumber)] : [];
    }
    return [{ ...makeRef('good-session', healthyPrNumber), ok: true, status: 'open' }];
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;

  function Rows() {
    const { registerPrConsumer } = usePrActions();
    const goodRefs = usePrRefsForSession('good-session');
    useEffect(() => {
      const offBad = registerPrConsumer('bad-session', 'mixed-device');
      const offGood = registerPrConsumer('good-session', 'mixed-device');
      return () => {
        offBad();
        offGood();
      };
    }, [registerPrConsumer]);
    return <span data-testid="good-pr">{goodRefs[0]?.prNumber ?? 0}</span>;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Rows />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId('good-pr').textContent).toBe('0');

    healthyPrNumber = 77;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(screen.getByTestId('good-pr').textContent).toBe('77');

    failureMode = 'timeout';
    healthyPrNumber = 88;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 2);
    });
    expect(screen.getByTestId('good-pr').textContent).toBe('88');
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it.each(['timeout', 'session-error'] as const)(
  'preserves pr-status exponential backoff across %s failures even when pr-refs:list keeps succeeding',
  async (failureKind) => {
    vi.useFakeTimers();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    mocks.listAllPrRefs.mockResolvedValue([]);
    const ref = {
      id: 'pr-status-bo',
      sessionId: 'status-bo-session',
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 101,
      url: 'https://github.com/makecindy/cindy/pull/101',
      firstSeenAt: 1,
      lastSeenAt: 1,
    };
    let statusShouldFail = true;
    let refsCalls = 0;
    let statusCalls = 0;
    const invoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'git-context:pr-refs:list') {
        refsCalls += 1;
        return [ref];
      }
      if (channel === 'git-context:pr-status') {
        statusCalls += 1;
        if (statusShouldFail) {
          throw new Error(
            failureKind === 'timeout'
              ? '[DEVICE_LINK_TIMEOUT] SYNC_FAILED'
              : '[STATUS_QUERY_ERROR] github api error',
          );
        }
        return [{ ...ref, ok: true, status: 'open' }];
      }
      return [];
    });
    window.electronAPI = {
      gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
      deviceLink: { invoke },
    } as unknown as typeof window.electronAPI;

    function Row() {
      const { registerPrConsumer } = usePrActions();
      useEffect(() => registerPrConsumer('status-bo-session', 'status-bo-device'), [registerPrConsumer]);
      return null;
    }

    const { unmount } = render(
      <PrRefsProvider>
        <Row />
      </PrRefsProvider>,
    );
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(refsCalls).toBe(1);
      expect(statusCalls).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
      });
      expect(refsCalls).toBe(2);
      expect(statusCalls).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
      });
      expect(refsCalls).toBe(3);
      expect(statusCalls).toBe(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 3);
      });
      expect(refsCalls).toBe(6);
      expect(statusCalls).toBe(2);

      statusShouldFail = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
      });
      expect(refsCalls).toBe(7);
      expect(statusCalls).toBe(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
      });
      expect(refsCalls).toBe(8);
      expect(statusCalls).toBe(4);
    } finally {
      unmount();
      focus.mockRestore();
      hidden.mockRestore();
      vi.useRealTimers();
    }
  },
);

it('preserves pr-refs:list exponential backoff when cached pr-status queries continue to succeed', async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mocks.listAllPrRefs.mockResolvedValue([]);
  const ref = {
    id: 'pr-refs-bo',
    sessionId: 'refs-bo-session',
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 202,
    url: 'https://github.com/makecindy/cindy/pull/202',
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
  let refsShouldFail = false;
  let refsCalls = 0;
  let statusCalls = 0;
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'git-context:pr-refs:list') {
      refsCalls += 1;
      if (refsShouldFail) throw new Error('[NOT_FOUND] refs unavailable');
      return [ref];
    }
    if (channel === 'git-context:pr-status') {
      statusCalls += 1;
      return [{ ...ref, ok: true, status: 'open' }];
    }
    return [];
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;

  function Row() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer('refs-bo-session', 'refs-bo-device'), [registerPrConsumer]);
    return null;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Row />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(refsCalls).toBe(1);
    expect(statusCalls).toBe(1);

    refsShouldFail = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(refsCalls).toBe(2);
    expect(statusCalls).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(refsCalls).toBe(2);
    expect(statusCalls).toBe(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(refsCalls).toBe(3);
    expect(statusCalls).toBe(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 3);
    });
    expect(refsCalls).toBe(3);
    expect(statusCalls).toBe(7);
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('aborts queued remote pr-refs and pr-status lane callbacks when window hides mid-refresh and resumes when shown', async () => {
  vi.useFakeTimers();
  let isDocHidden = false;
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => isDocHidden);
  mocks.listAllPrRefs.mockResolvedValue([]);
  let emitHidden: ((value: boolean) => void) | undefined;
  const makeRef = (sessionId: string, prNumber: number) => ({
    id: `pr-${sessionId}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: 1,
  });
  let deferNextRefs = false;
  let deferNextStatus = false;
  let resolveDeferredRefs: ((value: unknown[]) => void) | null = null;
  let resolveDeferredStatus: ((value: unknown[]) => void) | null = null;
  const dispatched: Array<{ channel: string; sessionId: string }> = [];
  const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:pr-refs:list') {
      const sid = String(args[0]);
      dispatched.push({ channel, sessionId: sid });
      const result = [makeRef(sid, sid === 'vis-a' ? 11 : 22)];
      if (deferNextRefs) {
        deferNextRefs = false;
        return new Promise((resolve) => {
          resolveDeferredRefs = resolve;
        });
      }
      return Promise.resolve(result);
    }
    if (channel === 'git-context:pr-status') {
      const req = args[0] as { sessionId: string; queries: Array<{ owner: string; repo: string; prNumber: number }> };
      dispatched.push({ channel, sessionId: req.sessionId });
      const result = req.queries.map((q) => ({ ...q, ok: true, status: 'open' }));
      if (deferNextStatus) {
        deferNextStatus = false;
        return new Promise((resolve) => {
          resolveDeferredStatus = resolve;
        });
      }
      return Promise.resolve(result);
    }
    return Promise.resolve([]);
  });
  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    onWindowHiddenChange: (cb: (value: boolean) => void) => {
      emitHidden = cb;
      return () => {
        emitHidden = undefined;
      };
    },
    deviceLink: { invoke },
  } as unknown as typeof window.electronAPI;

  function Rows() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => {
      const offA = registerPrConsumer('vis-a', 'vis-device');
      const offB = registerPrConsumer('vis-b', 'vis-device');
      return () => {
        offA();
        offB();
      };
    }, [registerPrConsumer]);
    return null;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Rows />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(dispatched).toEqual([
      { channel: 'git-context:pr-refs:list', sessionId: 'vis-a' },
      { channel: 'git-context:pr-refs:list', sessionId: 'vis-b' },
      { channel: 'git-context:pr-status', sessionId: 'vis-a' },
      { channel: 'git-context:pr-status', sessionId: 'vis-b' },
    ]);
    dispatched.length = 0;

    deferNextRefs = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(dispatched).toEqual([{ channel: 'git-context:pr-refs:list', sessionId: 'vis-a' }]);

    await act(async () => {
      emitHidden?.(true);
      resolveDeferredRefs?.([makeRef('vis-a', 11)]);
      resolveDeferredRefs = null;
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(dispatched).toEqual([{ channel: 'git-context:pr-refs:list', sessionId: 'vis-a' }]);

    dispatched.length = 0;
    await act(async () => {
      emitHidden?.(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(dispatched).toEqual([
      { channel: 'git-context:pr-status', sessionId: 'vis-a' },
      { channel: 'git-context:pr-refs:list', sessionId: 'vis-b' },
      { channel: 'git-context:pr-status', sessionId: 'vis-b' },
    ]);

    dispatched.length = 0;
    deferNextStatus = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS);
    });
    expect(dispatched).toEqual([
      { channel: 'git-context:pr-refs:list', sessionId: 'vis-a' },
      { channel: 'git-context:pr-status', sessionId: 'vis-a' },
    ]);

    await act(async () => {
      isDocHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      resolveDeferredStatus?.([{ owner: 'makecindy', repo: 'cindy', prNumber: 11, ok: true, status: 'open' }]);
      resolveDeferredStatus = null;
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(dispatched).toEqual([
      { channel: 'git-context:pr-refs:list', sessionId: 'vis-a' },
      { channel: 'git-context:pr-status', sessionId: 'vis-a' },
    ]);

    dispatched.length = 0;
    await act(async () => {
      isDocHidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(dispatched).toEqual([
      { channel: 'git-context:pr-refs:list', sessionId: 'vis-b' },
      { channel: 'git-context:pr-status', sessionId: 'vis-b' },
    ]);
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('applies remote device-link PR status and refs pushes while rejecting stale or scoped pushes', async () => {
  const clock = statusClock();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  remotePushFenceTesting.reset();
  dataOwnerGenerationTesting.reset();
  mocks.dataOwnerId = 'user-1';
  setDataOwnerGeneration('user-1');
  mocks.listAllPrRefs.mockResolvedValue([]);

  let onRemotePush: ((push: { deviceId: string; channel: string; payload: unknown; ownerStamp?: unknown }, localOwnerStamp?: unknown) => void) | undefined;
  let refReads = 0;
  let resolveSlowPoll!: (value: unknown) => void;
  let blockNextStatusPoll = false;
  const makeRef = (sessionId: string, prNumber: number) => ({
    id: `pr-${sessionId}-${prNumber}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
  });
  const baseStatus = {
    ok: true as const,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 136,
    status: 'open' as const,
    title: 'PR 136',
    htmlUrl: 'https://github.com/makecindy/cindy/pull/136',
    branch: 'fix/136',
    unresolvedCount: 1,
    observedAt: 1000,
  };
  let activeRefs = [makeRef('sess-r1', 136)];

  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:pr-refs:list') {
      refReads += 1;
      return activeRefs;
    }
    if (channel === 'git-context:pr-status') {
      if (blockNextStatusPoll) {
        blockNextStatusPoll = false;
        return await new Promise((resolve) => { resolveSlowPoll = resolve; });
      }
      const req = args[0] as { queries: Array<{ prNumber: number }> };
      return req.queries.map((q) => ({ ...baseStatus, prNumber: q.prNumber }));
    }
    return [];
  });

  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: {
      invoke,
      onRemotePush: vi.fn((cb) => {
        onRemotePush = cb;
        return () => { onRemotePush = undefined; };
      }),
    },
  } as unknown as typeof window.electronAPI;

  function RemoteProbe() {
    const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
    const refs = usePrRefsForSession('sess-r1');
    const status = usePrStatus('sess-r1', 'makecindy/cindy#136');
    useEffect(() => registerPrConsumer('sess-r1', 'mac-studio'), [registerPrConsumer]);
    return (
      <button onClick={() => fetchStatusesForSession('sess-r1')}>
        refs:{refs.length}|status:{status?.ok ? status.status : 'none'}
      </button>
    );
  }

  const localStamp = { dataOwnerId: 'user-1', ownerGeneration: 1 };
  const remoteStamp = { dataOwnerId: 'user-1', ownerGeneration: 1 };
  const { unmount } = render(
    <PrRefsProvider>
      <RemoteProbe />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {});
    expect(screen.getByRole('button').textContent).toBe('refs:1|status:open');
    expect(onRemotePush).toBeDefined();

    blockNextStatusPoll = true;
    clock.later();
    await act(async () => {
      fireEvent.click(screen.getByRole('button'));
    });

    await act(async () => {
      onRemotePush?.(
        {
          deviceId: 'mac-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...baseStatus, status: 'merged', unresolvedCount: 0, observedAt: 2000 },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
    });
    expect(screen.getByRole('button').textContent).toBe('refs:1|status:merged');

    await act(async () => {
      resolveSlowPoll([{ ...baseStatus, status: 'open', observedAt: 3000 }]);
    });
    expect(screen.getByRole('button').textContent).toBe('refs:1|status:merged');

    await act(async () => {
      onRemotePush?.(
        {
          deviceId: 'mac-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...baseStatus, status: 'open', observedAt: 1500 },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
      onRemotePush?.(
        {
          deviceId: 'st:shared:member:peer',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...baseStatus, status: 'closed', observedAt: 9999 },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
    });
    expect(screen.getByRole('button').textContent).toBe('refs:1|status:merged');

    activeRefs = [makeRef('sess-r1', 136), makeRef('sess-r1', 137)];
    const readsBefore = refReads;
    await act(async () => {
      onRemotePush?.(
        {
          deviceId: 'mac-studio',
          channel: PR_REFS_CHANGED_CHANNEL,
          payload: { sessionId: 'sess-r1' },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
    });
    expect(refReads).toBe(readsBefore + 1);
    expect(screen.getByRole('button').textContent).toBe('refs:2|status:merged');
  } finally {
    unmount();
    focus.mockRestore();
    clock.restore();
    remotePushFenceTesting.reset();
    dataOwnerGenerationTesting.reset();
  }
});

it('does not let a queued lane poll with higher observedAt poison the remote device status cache for sibling sessions', async () => {
  const clock = statusClock();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  remotePushFenceTesting.reset();
  dataOwnerGenerationTesting.reset();
  mocks.dataOwnerId = 'user-1';
  setDataOwnerGeneration('user-1');
  mocks.listAllPrRefs.mockResolvedValue([]);

  let onRemotePush: ((push: { deviceId: string; channel: string; payload: unknown; ownerStamp?: unknown }, localOwnerStamp?: unknown) => void) | undefined;
  let releaseLaneBlocker!: (value: unknown) => void;
  let releaseQueuedPoll!: (value: unknown) => void;
  let blockLaneOnce = true;
  let blockQueuedPollOnce = true;
  const makeRef = (sessionId: string, prNumber: number) => ({
    id: `pr-${sessionId}-${prNumber}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
  });
  const baseStatus = {
    ok: true as const,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 136,
    status: 'open' as const,
    title: 'PR 136',
    htmlUrl: 'https://github.com/makecindy/cindy/pull/136',
    branch: 'fix/136',
    unresolvedCount: 1,
    observedAt: 1000,
  };

  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:pr-refs:list') {
      const sid = String(args[0]);
      if (sid === 'sess-blocker' && blockLaneOnce) {
        blockLaneOnce = false;
        return await new Promise((resolve) => { releaseLaneBlocker = resolve; });
      }
      return [makeRef(sid, sid === 'sess-blocker' ? 99 : 136)];
    }
    if (channel === 'git-context:pr-status') {
      const req = args[0] as { sessionId: string; queries: Array<{ prNumber: number }> };
      if (req.sessionId === 'sess-a' && blockQueuedPollOnce) {
        blockQueuedPollOnce = false;
        return await new Promise((resolve) => { releaseQueuedPoll = resolve; });
      }
      return req.queries.map((q) => ({
        ...baseStatus,
        prNumber: q.prNumber,
        status: q.prNumber === 136 ? 'merged' : 'open',
        observedAt: 2000,
      }));
    }
    return [];
  });

  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: {
      invoke,
      onRemotePush: vi.fn((cb) => {
        onRemotePush = cb;
        return () => { onRemotePush = undefined; };
      }),
    },
  } as unknown as typeof window.electronAPI;

  function SessionProbe({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
    const status = usePrStatus(sessionId, 'makecindy/cindy#136');
    useEffect(() => registerPrConsumer(sessionId, 'mac-studio'), [registerPrConsumer, sessionId]);
    return (
      <button data-testid={`probe-${sessionId}`} onClick={() => fetchStatusesForSession(sessionId)}>
        {status?.ok ? status.status : 'none'}
      </button>
    );
  }

  const localStamp = { dataOwnerId: 'user-1', ownerGeneration: 1 };
  const remoteStamp = { dataOwnerId: 'user-1', ownerGeneration: 1 };
  const tree = (showBlocker: boolean, showSibling: boolean) => (
    <PrRefsProvider>
      <SessionProbe sessionId="sess-a" />
      {showBlocker ? <SessionProbe sessionId="sess-blocker" /> : null}
      {showSibling ? <SessionProbe sessionId="sess-b" /> : null}
    </PrRefsProvider>
  );
  const { rerender, unmount } = render(tree(false, false));
  try {
    await act(async () => {});
    expect(screen.getByTestId('probe-sess-a').textContent).toBe('none');

    await act(async () => {
      releaseQueuedPoll([{ ...baseStatus, status: 'open', observedAt: 1000 }]);
    });
    expect(screen.getByTestId('probe-sess-a').textContent).toBe('open');

    rerender(tree(true, false));
    await act(async () => {});

    blockQueuedPollOnce = true;
    clock.later();
    await act(async () => {
      fireEvent.click(screen.getByTestId('probe-sess-a'));
    });

    await act(async () => {
      onRemotePush?.(
        {
          deviceId: 'mac-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...baseStatus, status: 'merged', unresolvedCount: 0, observedAt: 2000 },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
    });
    expect(screen.getByTestId('probe-sess-a').textContent).toBe('merged');

    clock.advance(PR_STATUS_REFRESH_INTERVAL_MS);
    await act(async () => {
      releaseLaneBlocker([makeRef('sess-blocker', 99)]);
    });
    await act(async () => {
      releaseQueuedPoll([{ ...baseStatus, status: 'open', observedAt: 3500 }]);
    });
    expect(screen.getByTestId('probe-sess-a').textContent).toBe('merged');

    rerender(tree(true, true));
    await act(async () => {});
    expect(screen.getByTestId('probe-sess-b').textContent).toBe('merged');
  } finally {
    unmount();
    focus.mockRestore();
    clock.restore();
    remotePushFenceTesting.reset();
    dataOwnerGenerationTesting.reset();
  }
});

it('applies a remote push whose observedAt is older than a poll-cached status and fences in-flight polls while still dropping out-of-order pushes', async () => {
  const clock = statusClock();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  remotePushFenceTesting.reset();
  dataOwnerGenerationTesting.reset();
  mocks.dataOwnerId = 'user-1';
  setDataOwnerGeneration('user-1');
  mocks.listAllPrRefs.mockResolvedValue([]);

  let onRemotePush: ((push: { deviceId: string; channel: string; payload: unknown; ownerStamp?: unknown }, localOwnerStamp?: unknown) => void) | undefined;
  let resolveSecondPoll!: (value: unknown) => void;
  let statusPollCount = 0;
  const makeRef = (sessionId: string) => ({
    id: `pr-${sessionId}-136`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 136,
    url: 'https://github.com/makecindy/cindy/pull/136',
    firstSeenAt: 1,
    lastSeenAt: 136,
  });
  const baseStatus = {
    ok: true as const,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 136,
    status: 'open' as const,
    title: 'PR 136',
    htmlUrl: 'https://github.com/makecindy/cindy/pull/136',
    branch: 'fix/136',
    unresolvedCount: 1,
    observedAt: 2000,
  };

  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'git-context:pr-refs:list') return [makeRef(String(args[0]))];
    if (channel === 'git-context:pr-status') {
      statusPollCount += 1;
      if (statusPollCount === 1) return [baseStatus];
      if (statusPollCount === 2) {
        return await new Promise((resolve) => { resolveSecondPoll = resolve; });
      }
      return [{ ...baseStatus, status: 'merged', observedAt: 1800 }];
    }
    return [];
  });

  window.electronAPI = {
    gitContext: { listAllPrRefs: mocks.listAllPrRefs, onPrRefsChanged: mocks.onPrRefsChanged },
    deviceLink: {
      invoke,
      onRemotePush: vi.fn((cb) => {
        onRemotePush = cb;
        return () => { onRemotePush = undefined; };
      }),
    },
  } as unknown as typeof window.electronAPI;

  function SessionProbe({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer, fetchStatusesForSession } = usePrActions();
    const status = usePrStatus(sessionId, 'makecindy/cindy#136');
    useEffect(() => registerPrConsumer(sessionId, 'mac-studio'), [registerPrConsumer, sessionId]);
    return (
      <button data-testid={`obs-${sessionId}`} onClick={() => fetchStatusesForSession(sessionId)}>
        {status?.ok ? status.status : 'none'}
      </button>
    );
  }

  const localStamp = { dataOwnerId: 'user-1', ownerGeneration: 1 };
  const remoteStamp = { dataOwnerId: 'user-1', ownerGeneration: 1 };
  const tree = (showSibling: boolean) => (
    <PrRefsProvider>
      <SessionProbe sessionId="sess-1" />
      {showSibling ? <SessionProbe sessionId="sess-2" /> : null}
    </PrRefsProvider>
  );
  const { rerender, unmount } = render(tree(false));
  try {
    await act(async () => {});
    expect(screen.getByTestId('obs-sess-1').textContent).toBe('open');

    clock.later();
    await act(async () => {
      fireEvent.click(screen.getByTestId('obs-sess-1'));
    });

    await act(async () => {
      onRemotePush?.(
        {
          deviceId: 'mac-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...baseStatus, status: 'merged', unresolvedCount: 0, observedAt: 1800 },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
    });
    expect(screen.getByTestId('obs-sess-1').textContent).toBe('merged');

    await act(async () => {
      resolveSecondPoll([{ ...baseStatus, status: 'open', observedAt: 2500 }]);
    });
    expect(screen.getByTestId('obs-sess-1').textContent).toBe('merged');

    await act(async () => {
      onRemotePush?.(
        {
          deviceId: 'mac-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...baseStatus, status: 'open', observedAt: 1500 },
          ownerStamp: remoteStamp,
        },
        localStamp,
      );
    });
    expect(screen.getByTestId('obs-sess-1').textContent).toBe('merged');

    rerender(tree(true));
    await act(async () => {});
    expect(screen.getByTestId('obs-sess-2').textContent).toBe('merged');
  } finally {
    unmount();
    focus.mockRestore();
    clock.restore();
    remotePushFenceTesting.reset();
    dataOwnerGenerationTesting.reset();
  }
});

it('uses one shared probe to restart backfill when all local sessions cached empty PR refs', async () => {
  vi.useFakeTimers();
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  let onRefsChanged: ((data: { sessionId: string }) => void) | undefined;
  let pushed = false;
  const makeRef = (sessionId: string) => ({
    id: `pr-${sessionId}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 77,
    url: 'https://github.com/makecindy/cindy/pull/77',
    firstSeenAt: 1,
    lastSeenAt: 1,
  });
  const listPrRefs = vi.fn(async (sid: string) => (pushed ? [makeRef(sid)] : []));
  mocks.listAllPrRefs.mockResolvedValue([]);
  window.electronAPI = {
    gitContext: {
      listAllPrRefs: mocks.listAllPrRefs,
      listPrRefs,
      getPrStatuses: vi.fn().mockResolvedValue([]),
      onPrRefsChanged: (cb: (data: { sessionId: string }) => void) => {
        onRefsChanged = cb;
        return () => {
          onRefsChanged = undefined;
        };
      },
    },
  } as unknown as typeof window.electronAPI;

  function Row({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer } = usePrActions();
    const refs = usePrRefsForSession(sessionId);
    useEffect(() => registerPrConsumer(sessionId), [registerPrConsumer, sessionId]);
    return <div data-testid={`refs-${sessionId}`}>{refs.length}</div>;
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Row sessionId="empty-local-1" />
      <Row sessionId="empty-local-2" />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPrRefs).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 4);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPrRefs).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_REFRESH_INTERVAL_MS * 3);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPrRefs).toHaveBeenCalledTimes(3);

    pushed = true;
    await act(async () => {
      onRefsChanged?.({ sessionId: 'empty-local-2' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listPrRefs).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId('refs-empty-local-1').textContent).toBe('0');
    expect(screen.getByTestId('refs-empty-local-2').textContent).toBe('1');
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it('clears stale refreshError on bulk recovery, preserves mid-load pushes, and pauses bulk retries while hidden', async () => {
  vi.useFakeTimers();
  let isDocHidden = false;
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => isDocHidden);
  let onRefsChanged: ((data: { sessionId: string }) => void) | undefined;
  let emitHidden: ((value: boolean) => void) | undefined;

  const makeRef = (sessionId: string, prNumber: number) => ({
    id: `pr-${sessionId}-${prNumber}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: prNumber,
  });

  const overloadErr = Object.assign(new Error('db worker RPC queue overloaded: 2048 pending'), {
    code: 'DB_TRANSPORT_NOT_SENT',
  });

  let bulkAttempt = 0;
  let resolveBulk!: (rows: unknown[]) => void;
  const listAllPrRefs = vi.fn(() => {
    bulkAttempt += 1;
    if (bulkAttempt <= 2) return Promise.reject(overloadErr);
    return new Promise<unknown[]>((resolve) => {
      resolveBulk = resolve;
    });
  });

  let listRefsFail = true;
  const listPrRefs = vi.fn(async (sid: string) => {
    if (listRefsFail) throw overloadErr;
    return [makeRef(sid, sid === 'dirty-s' ? 999 : 50)];
  });

  window.electronAPI = {
    gitContext: {
      listAllPrRefs,
      listPrRefs,
      getPrStatuses: vi.fn().mockResolvedValue([]),
      onPrRefsChanged: (cb: (data: { sessionId: string }) => void) => {
        onRefsChanged = cb;
        return () => {
          onRefsChanged = undefined;
        };
      },
    },
    onWindowHiddenChange: (cb: (value: boolean) => void) => {
      emitHidden = cb;
      return () => {
        emitHidden = undefined;
      };
    },
  } as unknown as typeof window.electronAPI;

  function Row({ sessionId }: { sessionId: string }) {
    const { registerPrConsumer } = usePrActions();
    const refs = usePrRefsForSession(sessionId);
    const { refreshError } = usePrStatuses(sessionId);
    useEffect(() => registerPrConsumer(sessionId), [registerPrConsumer, sessionId]);
    return (
      <div data-testid={`row-${sessionId}`}>
        {refs.map((r) => r.prNumber).join(',')}|{refreshError ? 'err' : 'ok'}
      </div>
    );
  }

  const { unmount } = render(
    <PrRefsProvider>
      <Row sessionId="covered-s" />
      <Row sessionId="dirty-s" />
      <Row sessionId="other-s" />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listAllPrRefs).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('row-covered-s').textContent).toBe('|err');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(listAllPrRefs).toHaveBeenCalledTimes(2);

    await act(async () => {
      isDocHidden = true;
      emitHidden?.(true);
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(listAllPrRefs).toHaveBeenCalledTimes(2);

    listRefsFail = false;
    await act(async () => {
      isDocHidden = false;
      emitHidden?.(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listAllPrRefs).toHaveBeenCalledTimes(3);

    await act(async () => {
      onRefsChanged?.({ sessionId: 'dirty-s' });
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      resolveBulk([makeRef('covered-s', 10), makeRef('dirty-s', 11)]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId('row-covered-s').textContent).toBe('10|ok');
    expect(screen.getByTestId('row-dirty-s').textContent).toBe('999|ok');
    expect(screen.getByTestId('row-other-s').textContent).toBe('50|ok');
  } finally {
    unmount();
    focus.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

const localReconnectRef = {
  id: 'local-ref',
  sessionId: 'session-local',
  owner: 'makecindy',
  repo: 'cindy',
  prNumber: 77,
  url: 'https://github.com/makecindy/cindy/pull/77',
  firstSeenAt: 1,
  lastSeenAt: 1,
};

it('replays a local push read interrupted by GitHub reconnect and discards its old result', async () => {
  let onRefsChanged: ((data: { sessionId: string }) => void) | undefined;
  let onConnected: (() => void) | undefined;
  let resolveOldRead!: (refs: (typeof localReconnectRef)[]) => void;
  const listPrRefs = vi.fn()
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOldRead = resolve; }))
    .mockResolvedValueOnce([]);
  window.electronAPI = {
    gitContext: {
      listAllPrRefs: async () => [localReconnectRef],
      listPrRefs,
      onPrRefsChanged: (cb: typeof onRefsChanged) => {
        onRefsChanged = cb;
        return () => undefined;
      },
      onGithubConnected: (cb: typeof onConnected) => {
        onConnected = cb;
        return () => undefined;
      },
    },
  } as unknown as typeof window.electronAPI;

  render(<PrRefsProvider><RefCount /></PrRefsProvider>);
  expect(await screen.findByText('1')).toBeTruthy();
  await act(async () => {
    onRefsChanged?.({ sessionId: localReconnectRef.sessionId });
    expect(listPrRefs).toHaveBeenCalledOnce();
    onConnected?.();
  });
  expect(listPrRefs.mock.calls).toEqual([['session-local'], ['session-local']]);
  expect(screen.getByText('0')).toBeTruthy();
  await act(async () => { resolveOldRead([localReconnectRef]); });
  expect(screen.getByText('0')).toBeTruthy();
});

it('reloads nonempty local refs evicted by a bulk retry when a consumer registers', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let onRefsChanged: ((data: { sessionId: string }) => void) | undefined;
  const listAllPrRefs = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce([]);
  const listPrRefs = vi.fn().mockResolvedValue([localReconnectRef]);
  window.electronAPI = {
    gitContext: {
      listAllPrRefs,
      listPrRefs,
      getPrStatuses: vi.fn().mockResolvedValue([]),
      onPrRefsChanged: (cb: typeof onRefsChanged) => {
        onRefsChanged = cb;
        return () => undefined;
      },
    },
  } as unknown as typeof window.electronAPI;

  function RegisterConsumer() {
    const { registerPrConsumer } = usePrActions();
    useEffect(() => registerPrConsumer(localReconnectRef.sessionId), [registerPrConsumer]);
    return null;
  }

  const tree = (register: boolean) => (
    <PrRefsProvider>
      <RefCount />
      {register && <RegisterConsumer />}
    </PrRefsProvider>
  );
  const { rerender } = render(tree(false));
  await act(async () => {});
  await act(async () => { onRefsChanged?.({ sessionId: localReconnectRef.sessionId }); });
  expect(screen.getByText('1')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(listAllPrRefs).toHaveBeenCalledTimes(2);
  expect(screen.getByText('0')).toBeTruthy();

  rerender(tree(true));
  await act(async () => {});
  expect(listPrRefs.mock.calls).toEqual([['session-local'], ['session-local']]);
  expect(screen.getByText('1')).toBeTruthy();
});

it('caps burst onPrRefsChanged local pushes at 8 concurrent reads and drains all queued sessions', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  let onRefsChanged: ((data: { sessionId: string }) => void) | undefined;
  const resolvers: Array<{ sid: string; resolve: (refs: unknown[]) => void }> = [];
  let maxConcurrent = 0;
  let active = 0;

  const listPrRefs = vi.fn((sid: string) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    return new Promise<unknown[]>((resolve) => {
      resolvers.push({
        sid,
        resolve: (refs) => {
          active -= 1;
          resolve(refs);
        },
      });
    });
  });

  mocks.listAllPrRefs.mockResolvedValue([]);
  window.electronAPI = {
    gitContext: {
      listAllPrRefs: mocks.listAllPrRefs,
      listPrRefs,
      getPrStatuses: vi.fn().mockResolvedValue([]),
      onPrRefsChanged: (cb: (data: { sessionId: string }) => void) => {
        onRefsChanged = cb;
        return () => {
          onRefsChanged = undefined;
        };
      },
    },
  } as unknown as typeof window.electronAPI;

  const { unmount } = render(
    <PrRefsProvider>
      <div />
    </PrRefsProvider>,
  );
  try {
    await act(async () => {});
    await act(async () => {
      for (let i = 0; i < 12; i += 1) {
        onRefsChanged?.({ sessionId: `push-${i}` });
      }
    });
    expect(resolvers).toHaveLength(8);
    expect(maxConcurrent).toBe(8);

    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      await act(async () => {
        next.resolve([]);
        await Promise.resolve();
      });
    }
    expect(listPrRefs).toHaveBeenCalledTimes(12);
    expect(maxConcurrent).toBe(8);
  } finally {
    unmount();
    focus.mockRestore();
  }
});
