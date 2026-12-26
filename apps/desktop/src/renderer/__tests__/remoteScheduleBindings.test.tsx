// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { ScheduleBinding } from '@/features/scheduler/lib/scheduleBindingIndex';

const { navigate, ensure, localSchedules, localIndex } = vi.hoisted(() => ({
  navigate: vi.fn(),
  localIndex: { value: new Map<string, unknown>() },
  ensure: vi.fn(async () => []),
  localSchedules: [
    {
      id: 'local',
      name: 'Local',
      targetSessionId: 'task',
      status: 'active',
      cronExpr: '* * * * *',
      manual: false,
      preRunHook: { command: "node gate.mjs 'https://github.com/o/r/pull/7'" },
    },
  ],
}));
vi.mock('@/features/scheduler/lib/schedulesStore', () => ({
  useSchedulesSnapshot: () => localSchedules,
  schedulesStore: { ensure },
}));
vi.mock('@/features/cc-agent/hooks/useAutomationScheduleSessionIndex', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  usePublishedAutomationScheduleSessionIndex: () => localIndex.value,
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { name?: string; frequency?: string; defaultValue?: string }) =>
      values?.name ?? values?.frequency ?? values?.defaultValue ?? key,
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: {
    Root: ({ children }: { children: ReactNode }) => children,
    Trigger: ({ children }: { children: ReactNode }) => children,
    Content: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import { useActiveFollowUpSessions, useSessionBoundSchedules } from '@/features/scheduler/lib/scheduleSessionBinding';
import { useInboxAutoRuns } from '@/features/scheduler/lib/inboxAutoRuns';
import { ScheduleBindingBadge } from '@/features/cc-agent/sidebar/ScheduleBindingBadge';
import {
  remoteProjectsStore,
  useRemoteScheduleIndex,
  useRemoteUnreadScheduleRows,
  useRemoteFailedScheduleRows,
  useRemoteSessionScheduleInfo,
} from '@/features/device-link/remoteProjectsStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { parseScheduleBindings } from '@/features/scheduler/lib/scheduleBindingIndex';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';

const binding = (overrides: Partial<ScheduleBinding> = {}): ScheduleBinding => ({
  id: 'remote',
  name: 'Remote',
  targetSessionId: 'task',
  status: 'active',
  cronExpr: '* * * * *',
  manual: false,
  ...overrides,
});
const invoke = vi.fn();
const seed = (device: string) => remoteProjectsStore.setDeviceSessions(device, device, []);
function Badge({ deviceId }: { deviceId?: string }) {
  const schedules = useSessionBoundSchedules('task', deviceId);
  return <ScheduleBindingBadge schedules={schedules} deviceLinkDeviceId={deviceId} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  invoke.mockReset();
  remoteProjectsStore.clear();
  localIndex.value = new Map();
  window.electronAPI = { deviceLink: { invoke } } as unknown as typeof window.electronAPI;
});
afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
});

describe('remote schedule binding badges', () => {
  it('keeps same-ID local and two remote tasks separate; reads remote metadata once per device', async () => {
    seed('A');
    seed('B');
    const bindings = [binding()];
    invoke.mockImplementation(async (_device: string, channel: string) =>
      channel === 'maker:schedule:list' ? bindings : { runs: [] },
    );
    const { rerender } = render(
      <>
        <Badge deviceId="A" />
        <Badge deviceId="A" />
        <Badge deviceId="A" />
      </>,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(ensure).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => {
      await refreshRemoteDeviceSessions('A', undefined, { scope: 'schedule' });
    });
    expect(screen.getAllByRole('button')).toHaveLength(3);
    expect(
      invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list'),
    ).toHaveLength(1);
    expect(remoteProjectsStore.getSessionScheduleBindings('B', 'task')).toEqual([]);
    window.location.hash = '#/cc-agent/session/task';
    fireEvent.click(screen.getAllByRole('button')[0]);
    expect(navigate).toHaveBeenCalledWith('/cc-agent/scheduled?device=A&focus=remote');
    navigate.mockClear();
    rerender(<Badge deviceId="B" />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<Badge />);
    fireEvent.click(screen.getByRole('button'));
    expect(navigate).toHaveBeenCalledWith('/cc-agent/scheduled?focus=local');
    expect(ensure).toHaveBeenCalledOnce();
  });

  it('updates pause/resume and removes deleted, expired or detached bindings without a run', async () => {
    seed('A');
    let bindings = [binding(), binding({ id: 'second', name: 'Second', status: 'paused' })];
    invoke.mockImplementation(async (_device: string, channel: string) =>
      channel === 'maker:schedule:list' ? bindings : { runs: [] },
    );
    const { container } = render(<Badge deviceId="A" />);
    const refresh = () =>
      act(async () => {
        await refreshRemoteDeviceSessions('A', undefined, { scope: 'schedule' });
      });
    await refresh();
    expect(screen.getByText(/^Second/)).toBeTruthy();
    expect(container.querySelector('[data-automation-paused-indicator]')).toBeNull();
    bindings = [binding({ status: 'paused' })];
    await refresh();
    expect(container.querySelector('[data-automation-paused-indicator]')).not.toBeNull();
    bindings = [binding()];
    await refresh();
    expect(container.querySelector('[data-automation-paused-indicator]')).toBeNull();
    for (const next of [
      [],
      [binding({ status: 'expired' })],
      [binding({ targetSessionId: undefined })],
    ]) {
      bindings = next;
      await refresh();
      expect(screen.queryByRole('img')).toBeNull();
    }
  });

  it('retains stable snapshots on failures and clears only the removed device', async () => {
    seed('A');
    seed('B');
    remoteProjectsStore.setDeviceScheduleBindings('A', [binding()]);
    remoteProjectsStore.setDeviceScheduleBindings('B', [binding({ name: 'B' })]);
    const before = remoteProjectsStore.getSessionScheduleBindings('A', 'task');
    remoteProjectsStore.setDeviceScheduleBindings('A', [binding()]);
    expect(remoteProjectsStore.getSessionScheduleBindings('A', 'task')).toBe(before);
    invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') throw new Error('CHANNEL_NOT_ALLOWED');
      return { runs: [] };
    });
    await refreshRemoteDeviceSessions('A', undefined, { scope: 'schedule' });
    expect(remoteProjectsStore.getSessionScheduleBindings('A', 'task')).toBe(before);
    remoteProjectsStore.setDeviceSessions('A', 'A', [{ id: 'task', status: 'active' } as Session]);
    expect(remoteProjectsStore.getSessionScheduleBindings('A', 'task')).toBe(before);
    remoteProjectsStore.removeDevice('A');
    expect(remoteProjectsStore.getSessionScheduleBindings('A', 'task')).toEqual([]);
    expect(remoteProjectsStore.getSessionScheduleBindings('B', 'task')[0].name).toBe('B');
  });

  it.each(['markDeviceDisconnected', 'removeDevice', 'clear'] as const)(
    'discards late binding responses after %s',
    async (action) => {
      seed('A');
      let resolve!: (value: unknown) => void;
      const pending = new Promise((done) => {
        resolve = done;
      });
      invoke.mockImplementation(async (_device: string, channel: string) =>
        channel === 'maker:schedule:list' ? pending : { runs: [] },
      );
      const refresh = refreshRemoteDeviceSessions('A', undefined, { scope: 'schedule' });
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith('A', 'maker:schedule:list', [
          null,
          { summaryOnly: true },
        ]),
      );
      if (action === 'clear') remoteProjectsStore.clear();
      else remoteProjectsStore[action]('A');
      resolve([binding()]);
      expect(await refresh).toBe('superseded');
      expect(remoteProjectsStore.getSessionScheduleBindings('A', 'task')).toEqual([]);
    },
  );

  it('gives the inbox local and remote next-run times and follows skipped checks', () => {
    seed('A');
    const nextFireAt = Date.now() + 300_000;
    remoteProjectsStore.setDeviceScheduleBindings('A', parseScheduleBindings([
      { ...binding(), nextFireAt },
      { ...binding(), id: 'manual', manual: true, nextFireAt },
      { ...binding(), id: 'paused', status: 'paused', nextFireAt },
    ]));
    const { result } = renderHook(() => useInboxAutoRuns());
    const remote = () => result.current({ id: 'task', deviceLinkDeviceId: 'A' });
    expect(remote()?.map((run) => run.nextFireAt)).toEqual([nextFireAt]);
    expect(result.current({ id: 'task' })).toHaveLength(1);
    expect(result.current({ id: 'other', deviceLinkDeviceId: 'A' })).toEqual([]);
    act(() => { remoteProjectsStore.patchDeviceScheduleTiming('A', { scheduleId: 'remote', nextFireAt: nextFireAt + 60_000 }); });
    expect(remote()?.map((run) => run.nextFireAt)).toEqual([nextFireAt + 60_000]);
    act(() => { remoteProjectsStore.patchDeviceScheduleTiming('A', { scheduleId: 'remote', nextFireAt }); });
    expect(remote()?.map((run) => run.nextFireAt)).toEqual([nextFireAt + 60_000]);
    act(() => {
      const read = remoteProjectsStore.beginDeviceScheduleIndexRead('A');
      read.commit(new Map([['task', {
        scheduleId: 'remote', scheduleName: 'Remote', unreadRunIds: [], hasUnreadRun: false,
        unreadFailedRunIds: [], hasFailedRun: true, hasUnreadFailedRun: false,
      }]]));
      read.release();
    });
    expect(remote()).toBeUndefined();
  });

  it('does not hold a local task whose automation failure was read but is still unrecovered', () => {
    const { result, rerender } = renderHook(() => useInboxAutoRuns());
    expect(result.current({ id: 'task' })).toHaveLength(1);
    localIndex.value = new Map([['task', {
      scheduleId: 'local', scheduleName: 'Local', unreadRunIds: [], hasUnreadRun: false,
      unreadFailedRunIds: [], hasFailedRun: true, hasUnreadFailedRun: false,
    }]]);
    rerender();
    expect(result.current({ id: 'task' })).toBeUndefined();
  });

  it('projects only display fields and rejects malformed responses', () => {
    expect(parseScheduleBindings([{ ...binding(), prompt: 'private execution prompt' }])).toEqual([
      binding(),
    ]);
    expect(() => parseScheduleBindings({})).toThrow();
    expect(() => parseScheduleBindings([{ ...binding(), cronExpr: null }])).toThrow();
    for (const invalid of [0, -1, Infinity, NaN, '600000']) {
      expect(() => parseScheduleBindings([{ ...binding(), intervalMs: invalid }])).toThrow();
    }
    expect(() => parseScheduleBindings([{ ...binding(), recurring: 'false' }])).toThrow();
  });

  it('keeps the persistent-session flag only when true, so archive confirmation can skip it', () => {
    expect(parseScheduleBindings([{ ...binding(), persistentSession: true }])).toEqual([
      { ...binding(), persistentSession: true },
    ]);
    expect(parseScheduleBindings([{ ...binding(), persistentSession: false }])).toEqual([binding()]);
  });

  it('preserves known schedule source values and omits absent or unknown sources', () => {
    expect(
      parseScheduleBindings([
        { ...binding(), id: 'u', source: 'user' },
        { ...binding(), id: 'p', source: 'project' },
        { ...binding(), id: 'b', source: 'bot' },
        { ...binding(), id: 'legacy' },
        { ...binding(), id: 'future', source: 'future-kind' },
      ]),
    ).toEqual([
      { ...binding(), id: 'u', source: 'user' },
      { ...binding(), id: 'p', source: 'project' },
      { ...binding(), id: 'b', source: 'bot' },
      { ...binding(), id: 'legacy' },
      { ...binding(), id: 'future' },
    ]);
  });

  it.each([
    [{ intervalMs: 600_000 }, 'Every 10 minutes'],
    [{ intervalMs: 1_680_000 }, 'Every 28 minutes'],
    [{ intervalMs: 90_000 }, 'Every 1.5 minutes'],
    [{ intervalMs: 7_200_000 }, 'Every 2 hours'],
    [{ recurring: false, intervalMs: 600_000 }, 'scheduler.cell.subtitleOnce'],
    [{ manual: true, recurring: false, intervalMs: 600_000 }, 'scheduler.detail.manualTrigger'],
    [{}, 'Every 5 minutes'],
  ])('uses authoritative timing for local and remote badges: %j', (timing, expected) => {
    const schedule = binding({ cronExpr: '*/5 * * * *', ...timing });
    const { rerender } = render(<ScheduleBindingBadge schedules={[schedule]} />);
    expect(screen.getByText(expected)).toBeTruthy();
    seed('A');
    remoteProjectsStore.setDeviceScheduleBindings('A', parseScheduleBindings([schedule]));
    rerender(<Badge deviceId="A" />);
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it('reads bindings even when the older peer lacks the run index, and propagates revoked access', async () => {
    seed('A');
    invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [binding()];
      throw new Error('CHANNEL_NOT_ALLOWED');
    });
    await refreshRemoteDeviceSessions('A', undefined, { scope: 'schedule', maxAttempts: 1 });
    expect(remoteProjectsStore.getSessionScheduleBindings('A', 'task')).toEqual([binding()]);
    invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') throw new Error('DEVICE_LINK_ACCESS_REVOKED');
      return { runs: [] };
    });
    expect(await refreshRemoteDeviceSessions('A', undefined, { scope: 'schedule' })).toBe(
      'revoked',
    );
  });
});

it('updates follow-up grouping when bindings pause, resume, retarget or disappear', () => {
  seed('A');
  seed('B');
  const sessions = [
    { id: 'task' },
    { id: 'task', deviceLinkDeviceId: 'A' },
    { id: 'task', deviceLinkDeviceId: 'B' },
  ];
  function Following() {
    const active = useActiveFollowUpSessions(sessions);
    return <div data-testid="following">{sessions.filter((s) => active.has(s)).map((s) => s.deviceLinkDeviceId ?? 'local').join(',')}</div>;
  }
  render(<Following />);
  expect(screen.getByTestId('following').textContent).toBe('local');
  act(() => remoteProjectsStore.setDeviceScheduleBindings('A', parseScheduleBindings([binding()])));
  expect(screen.getByTestId('following').textContent).toBe('local,A');
  expect(parseScheduleBindings([{ ...binding(), followsPr: 'yes' }])).toEqual([binding()]);
  act(() => remoteProjectsStore.setDeviceScheduleBindings('A', [binding(), binding({ id: 'paused', status: 'paused' })]));
  expect(screen.getByTestId('following').textContent).toBe('local,A');
  act(() => remoteProjectsStore.setDeviceScheduleBindings('A', [binding({ status: 'paused' })]));
  expect(screen.getByTestId('following').textContent).toBe('local');
  act(() => remoteProjectsStore.setDeviceScheduleBindings('A', [binding()]));
  expect(screen.getByTestId('following').textContent).toBe('local,A');
  act(() => remoteProjectsStore.setDeviceScheduleBindings('A', [binding({ targetSessionId: 'other' })]));
  expect(screen.getByTestId('following').textContent).toBe('local');
  act(() => remoteProjectsStore.setDeviceScheduleBindings('B', [binding()]));
  expect(screen.getByTestId('following').textContent).toBe('local,B');
  act(() => remoteProjectsStore.removeDevice('B'));
  expect(screen.getByTestId('following').textContent).toBe('local');
});

it('marks an Orca Lead as following when its active local or remote Worker has an active automation', () => {
  setCurrentAuthDeviceId('self-mac');
  try {
    const leadA = { id: 'lead-a', status: 'active', orcaRole: 'lead', deviceLinkDeviceId: 'A' } as Session;
    const leadLocal = { id: 'lead-local', status: 'active', orcaRole: 'lead' } as Session;
    const workerOnA = {
      id: 'worker-a',
      status: 'active',
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-a',
      deviceLinkDeviceId: 'A',
    } as Session;
    const remoteWorkerOnB = {
      id: 'worker-b',
      status: 'active',
      deviceLinkDeviceId: 'B',
      orcaRemoteLead: {
        leadDeviceId: 'self-mac',
        leadDeviceName: 'Self',
        leadSessionId: 'lead-local',
        leadTitle: 'Local Lead',
        workerLabel: 'relay',
      },
    } as Session;
    remoteProjectsStore.setDeviceSessions('A', 'A', [leadA, workerOnA]);
    remoteProjectsStore.setDeviceSessions('B', 'B', [remoteWorkerOnB]);
    const sessions = [leadA, leadLocal];
    function Following() {
      const active = useActiveFollowUpSessions(sessions);
      return <div data-testid="orca-following">{sessions.filter((s) => active.has(s)).map((s) => s.id).join(',')}</div>;
    }
    render(<Following />);
    expect(screen.getByTestId('orca-following').textContent).toBe('');
    act(() => remoteProjectsStore.setDeviceScheduleBindings('A', [binding({ id: 's-a', targetSessionId: 'worker-a' })]));
    expect(screen.getByTestId('orca-following').textContent).toBe('lead-a');
    act(() => remoteProjectsStore.setDeviceScheduleBindings('B', [binding({ id: 's-b', targetSessionId: 'worker-b' })]));
    expect(screen.getByTestId('orca-following').textContent).toBe('lead-a,lead-local');
    act(() => remoteProjectsStore.setDeviceScheduleBindings('A', [binding({ id: 's-a', targetSessionId: 'worker-a', status: 'paused' })]));
    expect(screen.getByTestId('orca-following').textContent).toBe('lead-local');
  } finally {
    cleanup();
    setCurrentAuthDeviceId(null);
  }
});

it('leaves the schedule index untouched on session updates and drops the right rows on device removal', () => {
  const rows = [{ id: 'task', status: 'active', title: 'before' } as Session];
  const schedule = (device: string) => ({
    scheduleId: device, scheduleName: device, hasUnreadRun: true, unreadRunIds: [device],
    hasUnreadFailedRun: true, unreadFailedRunIds: [device], latestUnreadFailedRunId: device,
  });
  const indexes = ['A', 'B'].map(device => {
    remoteProjectsStore.setDeviceSessions(device, device, rows);
    const index = new Map([['task', schedule(device)]]);
    const read = remoteProjectsStore.beginDeviceScheduleIndexRead(device);
    read.commit(index);
    read.release();
    return index;
  });
  function Snapshot() {
    const merged = useRemoteScheduleIndex();
    const unread = useRemoteUnreadScheduleRows();
    const failed = useRemoteFailedScheduleRows();
    return <div data-testid="remote-index">{merged.get('task')?.scheduleId ?? 'empty'}-{unread.size}-{failed.size}</div>;
  }
  render(<Snapshot />);
  expect(screen.getByTestId('remote-index').textContent).toBe('B-2-2');
  const scans = indexes.map(index => vi.spyOn(index, Symbol.iterator));
  try {
    act(() => {
      remoteProjectsStore.applyPatch('A', 'task', { title: 'patched' });
      remoteProjectsStore.setDeviceSessions('B', 'B', [{ ...rows[0], title: 'snapshot' }]);
    });
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions().map(row => row.title)).toEqual(['patched', 'snapshot']);
    for (const scan of scans) expect(scan).not.toHaveBeenCalled();
  } finally {
    for (const scan of scans) scan.mockRestore();
  }
  act(() => remoteProjectsStore.removeDevice('B'));
  expect(screen.getByTestId('remote-index').textContent).toBe('A-1-1');
  act(() => remoteProjectsStore.clear());
  expect(screen.getByTestId('remote-index').textContent).toBe('empty-0-0');
});

it('updates schedule timing and read state without rescanning other devices or replacing a shadowed row', () => {
  setDataOwnerGeneration('schedule-test', 1);
  const store = remoteProjectsStore;
  const schedule = (id: string) => ({
    scheduleId: id, scheduleName: id, nextFireAt: 10,
    hasUnreadRun: true, unreadRunIds: [id], hasUnreadFailedRun: true, unreadFailedRunIds: [id],
  });
  const a = new Map([['shared', schedule('a')], ['other', schedule('other')]]);
  const b = new Map([['shared', schedule('b')]]);
  for (const [device, index] of [['A', a], ['B', b]] as const) {
    seed(device);
    const read = store.beginDeviceScheduleIndexRead(device);
    read.commit(index);
    read.release();
  }
  const renders = vi.fn();
  function Merged() {
    const rows = useRemoteScheduleIndex();
    renders();
    return <span>{Array.from(rows.values(), row => row.scheduleId + '-' + row.nextFireAt).join(',')}</span>;
  }
  function Badges() {
    const unread = useRemoteUnreadScheduleRows();
    const failed = useRemoteFailedScheduleRows();
    return <span>{[...unread].join(',')} / {[...failed].join(',')}</span>;
  }
  render(<><Merged /><Badges /></>);
  const initial = renders.mock.calls.length;
  const scan = vi.spyOn(b, Symbol.iterator);
  try {
    act(() => {
      store.patchDeviceScheduleTiming('A', { scheduleId: 'a', nextFireAt: 20 });
      store.markScheduleRunsReadOptimistically('A', ['a'], { pendingReplay: true });
    });
    expect(store.getSessionScheduleInfo('shared', 'A')).toMatchObject({ nextFireAt: 20, hasUnreadRun: false });
    expect(screen.getByText('b-10,other-10')).toBeTruthy();
    expect(screen.getByText('A:other,B:shared / A:other,B:shared')).toBeTruthy();
    act(() => store.revertScheduleRunRead('A', 'a'));
    expect(screen.getByText('A:shared,A:other,B:shared / A:shared,A:other,B:shared')).toBeTruthy();
    expect(renders).toHaveBeenCalledTimes(initial);
    const refreshed = store.beginDeviceScheduleIndexRead('A');
    act(() => { refreshed.commit(new Map([['other', schedule('other')], ['shared', schedule('a')]])); });
    refreshed.release();
    expect(screen.getByText('other-10,b-10')).toBeTruthy();
    expect(scan).not.toHaveBeenCalled();
  } finally {
    scan.mockRestore();
  }
  act(() => store.removeDevice('B'));
  expect(screen.getByText('other-10,a-10')).toBeTruthy();
});

it('keeps useRemoteSessionScheduleInfo snapshot referentially stable after optimistic schedule run reads', () => {
  setDataOwnerGeneration('acct-sched-stable', 1);
  seed('A');
  const read = remoteProjectsStore.beginDeviceScheduleIndexRead('A');
  read.commit(new Map([
    ['sched-sess', {
      scheduleId: 'sched-1',
      scheduleName: 'Daily',
      unreadRunIds: ['run-1', 'run-2'],
      hasUnreadRun: true,
      unreadFailedRunIds: ['run-1'],
      hasUnreadFailedRun: true,
      latestUnreadFailedRunId: 'run-1',
    }],
  ]));
  read.release();

  let renders = 0;
  function Probe() {
    renders += 1;
    const info = useRemoteSessionScheduleInfo('sched-sess', 'A');
    return <div data-testid="sched-unread">{info?.unreadRunIds.join(',') ?? 'none'}</div>;
  }

  try {
    render(<Probe />);
    expect(screen.getByTestId('sched-unread').textContent).toBe('run-1,run-2');

    act(() => {
      remoteProjectsStore.markScheduleRunsReadOptimistically('A', ['run-1'], { pendingReplay: true });
    });

    expect(screen.getByTestId('sched-unread').textContent).toBe('run-2');
    const first = remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'A');
    const second = remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'A');
    expect(Object.is(first, second)).toBe(true);
    expect(first?.hasUnreadFailedRun).toBe(false);
    expect(renders).toBeLessThan(10);

    const rendersBeforeRefresh = renders;
    act(() => {
      remoteProjectsStore.setDeviceSessions('A', 'A', [{ id: 'other-sess', status: 'active' } as Session]);
    });
    expect(Object.is(first, remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'A'))).toBe(true);
    expect(renders).toBe(rendersBeforeRefresh);

    act(() => {
      remoteProjectsStore.revertScheduleRunRead('A', 'run-1');
    });
    expect(screen.getByTestId('sched-unread').textContent).toBe('run-1,run-2');
    const reverted = remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'A');
    expect(Object.is(reverted, remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'A'))).toBe(true);
  } finally {
    remoteProjectsStore.resetScheduleRunReadQueueForTests();
  }
});
