import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  mayHave: vi.fn(() => true),
}));

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('@/session/scheduleIndex', () => ({ sessionMayHaveScheduleRuns: mocks.mayHave }));

import {
  anyMayHaveBoundSchedules,
  countSessionsWithActiveBoundSchedules,
  loadActiveBoundScheduleNames,
  loadConfirmedActiveBoundScheduleNames,
  SCHEDULE_LOOKUP_WAIT_MS,
} from '@/session/archiveScheduleConfirm';

const args = { deviceId: 'pc', invoke: mocks.list, sessionId: 'task' } as never;

describe('archive schedule lookup deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.list.mockReset();
    mocks.mayHave.mockReturnValue(true);
  });
  afterEach(() => vi.useRealTimers());

  it('treats a slow list request as no binding instead of blocking archive', async () => {
    mocks.list.mockReturnValue(new Promise(() => {}));

    const single = loadActiveBoundScheduleNames(args);
    const bulk = countSessionsWithActiveBoundSchedules('pc', mocks.list as never, [{ id: 'task' }]);
    await vi.advanceTimersByTimeAsync(SCHEDULE_LOOKUP_WAIT_MS);

    await expect(single).resolves.toEqual([]);
    await expect(bulk).resolves.toBe(0);
  });

  it('leaves the silent auto-archive unconfirmed when the lookup is slow, fails, or returns a malformed payload', async () => {
    mocks.list
      .mockReturnValueOnce(new Promise(() => {}))
      .mockRejectedValueOnce(new Error('NOT_CONNECTED'))
      .mockResolvedValueOnce({ unexpected: true });
    const slow = loadConfirmedActiveBoundScheduleNames(args);
    await vi.advanceTimersByTimeAsync(SCHEDULE_LOOKUP_WAIT_MS);
    await expect(slow).resolves.toBeNull();
    await expect(loadConfirmedActiveBoundScheduleNames(args)).resolves.toBeNull();
    await expect(loadConfirmedActiveBoundScheduleNames(args)).resolves.toBeNull();
    mocks.list.mockResolvedValueOnce([{ id: 'a', name: 'Daily', status: 'active', targetSessionId: 'task' }]);
    await expect(loadConfirmedActiveBoundScheduleNames(args)).resolves.toEqual(['Daily']);
  });

  it('reports both ordinary and persistent active bindings that will restore the task', async () => {
    mocks.list.mockResolvedValue([
      { id: 'a', name: 'Daily', status: 'active', targetSessionId: 'task' },
      { id: 'b', name: 'Persistent', status: 'active', targetSessionId: 'task', persistentSession: true },
    ]);

    await expect(loadActiveBoundScheduleNames(args)).resolves.toEqual(['Daily', 'Persistent']);
  });

  it('asks only for the binding projection so a large list cannot overflow the frame', async () => {
    mocks.list.mockResolvedValue([]);

    await loadActiveBoundScheduleNames(args);
    await countSessionsWithActiveBoundSchedules('pc', mocks.list as never, [{ id: 'task' }]);

    for (const call of mocks.list.mock.calls) {
      expect(call).toEqual(['pc', 'maker:schedule:list', [null, { sessionBindings: true }]]);
    }
  });

  it('bulk archive skips the request when every candidate is known unbound', async () => {
    mocks.mayHave.mockReturnValue(false);

    await expect(
      countSessionsWithActiveBoundSchedules('pc', mocks.list as never, [{ id: 'a' }, { id: 'b' }]),
    ).resolves.toBe(0);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('bulk archive still queries once when any candidate may be bound', async () => {
    mocks.mayHave.mockImplementation(((_d: string, id: string) => id === 'b') as never);
    mocks.list.mockResolvedValue([{ id: 's', name: 'Daily', status: 'active', targetSessionId: 'b' }]);

    await expect(
      countSessionsWithActiveBoundSchedules('pc', mocks.list as never, [{ id: 'a' }, { id: 'b' }]),
    ).resolves.toBe(1);
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it('skips the request for tasks known to be unbound', async () => {
    mocks.mayHave.mockReturnValue(false);

    await expect(loadActiveBoundScheduleNames(args)).resolves.toEqual([]);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('discovers Orca Workers outside the loaded list window and fails closed in strict mode', async () => {
    const leadOnlySessions = [{ id: 'lead', status: 'active', orcaRole: 'lead', deviceLinkDeviceId: 'pc' }];
    mocks.mayHave.mockReturnValue(false);
    expect(anyMayHaveBoundSchedules('pc', [{ id: 'lead', orcaRole: 'lead' }], leadOnlySessions)).toBe(true);

    mocks.list.mockImplementation(async (device: string, channel: string) => {
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return [
          { id: 'w1', sessionId: 'worker-outside-200', role: 'developer', status: 'idle' },
          {
            id: 'w2',
            sessionId: 'proxy-mini',
            role: 'reviewer',
            status: 'idle',
            executionDevice: { deviceId: 'mini', remoteSessionId: 'worker-remote' },
          },
        ];
      }
      return device === 'pc'
        ? [{ id: 's1', name: 'Local Worker Job', status: 'active', targetSessionId: 'worker-outside-200' }]
        : [{ id: 's2', name: 'Mini PR #11923', status: 'active', targetSessionId: 'worker-remote' }];
    });

    await expect(
      loadActiveBoundScheduleNames({
        deviceId: 'pc',
        invoke: mocks.list as never,
        sessionId: 'lead',
        orcaRole: 'lead',
        sessions: leadOnlySessions,
      }),
    ).resolves.toEqual(['Local Worker Job', 'Mini PR #11923']);
    await expect(
      countSessionsWithActiveBoundSchedules('pc', mocks.list as never, [{ id: 'lead', orcaRole: 'lead' }], leadOnlySessions),
    ).resolves.toBe(1);

    mocks.list.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') throw new Error('DEVICE_OFFLINE');
      return [];
    });
    await expect(
      loadConfirmedActiveBoundScheduleNames({
        deviceId: 'pc',
        invoke: mocks.list as never,
        sessionId: 'lead',
        orcaRole: 'lead',
        sessions: leadOnlySessions,
      }),
    ).resolves.toBeNull();

    mocks.list.mockImplementation(async (device: string, channel: string) => {
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return [{ id: 'w2', sessionId: 'proxy-mini', role: 'reviewer', status: 'idle', executionDevice: { deviceId: 'mini', remoteSessionId: 'worker-remote' } }];
      }
      return device === 'pc' ? [] : Promise.reject(new Error('DEVICE_OFFLINE'));
    });
    await expect(
      loadConfirmedActiveBoundScheduleNames({
        deviceId: 'pc',
        invoke: mocks.list as never,
        sessionId: 'lead',
        orcaRole: 'lead',
        sessions: leadOnlySessions,
      }),
    ).resolves.toBeNull();
  });

  it('unwraps schedules envelopes, queries even when optimistic index says unbound, and fails closed on malformed rows or workers', async () => {
    mocks.mayHave.mockReturnValue(false);
    mocks.list.mockResolvedValueOnce({
      schedules: [{ id: 's-env', name: 'Envelope Job', status: 'active', targetSessionId: 'task' }],
    });
    await expect(loadConfirmedActiveBoundScheduleNames(args)).resolves.toEqual(['Envelope Job']);

    mocks.list.mockResolvedValueOnce([
      { id: 's-ok', name: 'Ok', status: 'paused', targetSessionId: 'other' },
      { status: 'active', targetSessionId: 'task' },
    ]);
    await expect(loadConfirmedActiveBoundScheduleNames(args)).resolves.toBeNull();

    const leadOnlySessions = [{ id: 'lead', status: 'active', orcaRole: 'lead', deviceLinkDeviceId: 'pc' }];
    mocks.list.mockImplementationOnce(async (_device: string, channel: string) => {
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return [{ id: 'w1', sessionId: 'worker-1', executionDevice: { deviceId: 'mini' } }];
      }
      return [];
    });
    await expect(
      loadConfirmedActiveBoundScheduleNames({
        deviceId: 'pc',
        invoke: mocks.list as never,
        sessionId: 'lead',
        orcaRole: 'lead',
        sessions: leadOnlySessions,
      }),
    ).resolves.toBeNull();
  });
});
