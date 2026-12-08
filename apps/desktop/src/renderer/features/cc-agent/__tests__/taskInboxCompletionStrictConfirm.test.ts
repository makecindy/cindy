import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { COLD_SCHEDULE_LOAD_WAIT_MS } from '@/features/scheduler/lib/archiveScheduleWarning';
import { __resetBindingMemoForTest } from '@/features/scheduler/lib/scheduleBindingIndex';
import {
  __resetStoreForTest,
  handleAuthStateChange,
  handleSchedulerEvent,
  schedulesStore,
} from '@/features/scheduler/lib/schedulesStore';
import { shouldKeepCompletedTaskActive } from '../lib/taskInboxCompletion';

function activeBinding(targetSessionId: string, name = 'Nightly Check'): Schedule {
  return {
    id: `sched-${targetSessionId}`,
    name,
    status: 'active',
    targetSessionId,
    cronExpr: '0 9 * * *',
    manual: false,
    source: 'user',
  } as unknown as Schedule;
}

describe('shouldKeepCompletedTaskActive unmocked local confirmation', () => {
  let listMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    __resetStoreForTest();
    __resetBindingMemoForTest();
    setCurrentAuthDeviceId(null);
    listMock = vi.fn(async () => []);
    vi.stubGlobal('window', {
      electronAPI: {
        maker: {
          schedule: {
            list: listMock,
            onEvent: () => () => undefined,
          },
        },
        deviceLink: { invoke: vi.fn(async () => []) },
        localDb: { orcaWorkflows: { listWorkersByLead: vi.fn(async () => []) } },
        onAuthStateChange: () => () => undefined,
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('never trusts a stale cached negative and confirms active bindings with the local host', async () => {
    listMock.mockResolvedValueOnce([]);
    await schedulesStore.ensure();
    expect(schedulesStore.getSnapshot()).toEqual([]);
    expect(schedulesStore.getError()).toBeNull();
    expect(schedulesStore.pendingRefresh()).toBeNull();

    listMock.mockResolvedValueOnce([activeBinding('task-1')]);

    await expect(shouldKeepCompletedTaskActive('task-1')).resolves.toBe(true);
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('allows archiving only after the local host confirms no active bindings', async () => {
    listMock.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await schedulesStore.ensure();

    await expect(shouldKeepCompletedTaskActive('task-1')).resolves.toBe(false);
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('fails closed when local host confirmation rejects, returns malformed data, or times out even with cached negative', async () => {
    listMock.mockResolvedValueOnce([]);
    await schedulesStore.ensure();
    expect(schedulesStore.getSnapshot()).toEqual([]);

    listMock.mockRejectedValueOnce(new Error('scheduler unavailable'));
    await expect(shouldKeepCompletedTaskActive('task-1')).resolves.toBe(true);

    listMock.mockResolvedValueOnce(null);
    await expect(shouldKeepCompletedTaskActive('task-1')).resolves.toBe(true);

    vi.useFakeTimers();
    listMock.mockReturnValueOnce(new Promise(() => {}));
    const pending = shouldKeepCompletedTaskActive('task-1');
    await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);
    await expect(pending).resolves.toBe(true);
  });

  it('waits for a fresh follow-up read when an older fetch is already in flight and a changed event arrives', async () => {
    let resolveStale!: (value: Schedule[]) => void;
    let resolveFresh!: (value: Schedule[]) => void;
    listMock
      .mockReturnValueOnce(new Promise<Schedule[]>((resolve) => { resolveStale = resolve; }))
      .mockReturnValueOnce(new Promise<Schedule[]>((resolve) => { resolveFresh = resolve; }));

    const staleFetch = schedulesStore.ensure();
    handleSchedulerEvent({ type: 'changed', scheduleId: 'sched-task-1' });
    const keepActivePromise = shouldKeepCompletedTaskActive('task-1');

    resolveStale([]);
    await staleFetch;
    await Promise.resolve();

    expect(listMock).toHaveBeenCalledTimes(2);
    resolveFresh([activeBinding('task-1')]);
    await expect(keepActivePromise).resolves.toBe(true);
  });

  it('fails closed when auth logs out while strict local confirmation is in flight', async () => {
    let resolveAccountA!: (value: Schedule[]) => void;
    listMock.mockReturnValueOnce(new Promise<Schedule[]>((resolve) => { resolveAccountA = resolve; }));

    const keepActivePromise = shouldKeepCompletedTaskActive('task-1');
    await vi.waitFor(() => expect(listMock).toHaveBeenCalledTimes(1));
    handleAuthStateChange({ isAuthenticated: false });
    resolveAccountA([]);

    await expect(keepActivePromise).resolves.toBe(true);
  });
});
