import { afterEach, expect, it, vi } from 'vitest';
import type { FireContext, Schedule, ScheduleRunner } from '@cindy/maker-scheduler';
import { withPluginAutomationHost } from '../pluginAutomationHostGuard.js';

const schedule = { id: 'contacts', primaryHostKey: 'public/cindy-contacts' } as Schedule;
const context = () => ({ runId: 'test', firedAt: Date.now(), signal: new AbortController().signal } as FireContext);
afterEach(() => vi.useRealTimers());

it('skips a follower, an offline host and remote execution before the first Agent call', async () => {
  const fire = vi.fn(async () => ({ sessionId: 'synthetic' }));
  const grants = vi.fn().mockResolvedValueOnce({ granted: false }).mockRejectedValueOnce(new Error('offline'));
  const guard = withPluginAutomationHost({ fire }, () => ({ run: grants }));
  for (const task of [schedule, schedule, { ...schedule, agentDeviceId: 'other' }, { ...schedule, modelAgentDeviceId: 'other' }]) {
    expect(await guard.fire(task, context())).toMatchObject({ skipped: true });
  }
  expect(await withPluginAutomationHost({ fire }).fire(schedule, context())).toMatchObject({ skipped: true });
  expect(fire).not.toHaveBeenCalled();
  expect(grants).toHaveBeenCalledTimes(2);
  await guard.fire({ ...schedule, primaryHostKey: undefined }, context());
  expect(fire).toHaveBeenCalledTimes(1);
});

it('runs an explicitly local model on the authorized host despite a legacy remote default', async () => {
  const task = { ...schedule, agentDeviceId: 'studio', modelAgentDeviceId: '' };
  const fire = vi.fn(async () => ({ sessionId: 'local-task' }));
  const account = vi.fn().mockResolvedValueOnce({ granted: true, validForMs: 120_000 })
    .mockResolvedValueOnce({ released: true });
  const guard = withPluginAutomationHost({ fire }, () => ({ run: account, deviceId: 'test-computer' }));
  const onPreRunHookCompleted = vi.fn();
  expect(await guard.fire(task, { ...context(), onPreRunHookCompleted })).toEqual({ sessionId: 'local-task' });
  expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    automationHost: { reason: 'HOST_VERIFIED', attemptedDeviceId: 'test-computer', hostOnly: true },
  }));
  expect(fire).toHaveBeenCalledOnce();
  expect(account.mock.calls.map(call => call[0])).toEqual(['acquire', 'release']);
});

it('records distinguishable host skips without dispatching work', async () => {
  const fire = vi.fn(async () => ({ sessionId: 'synthetic' }));
  const read = vi.fn()
    .mockResolvedValueOnce({ selected: false, isPrimary: false, deviceName: null })
    .mockResolvedValueOnce({ selected: true, isPrimary: false, deviceName: 'Studio' });
  const onPreRunHookCompleted = vi.fn(async () => ({}));
  const guard = withPluginAutomationHost({ fire }, () => ({
    deviceId: 'test-computer', read, run: async () => ({ granted: false }),
  }));
  for (const reason of ['HOST_NOT_SELECTED', 'HOST_MISMATCH']) {
    expect(await guard.fire(schedule, { ...context(), onPreRunHookCompleted })).toMatchObject({ skipped: true });
    expect(onPreRunHookCompleted).toHaveBeenLastCalledWith(expect.objectContaining({
      automationHost: expect.objectContaining({ reason, attemptedDeviceId: 'test-computer' }),
    }));
  }
  expect(fire).not.toHaveBeenCalled();
});

it('keeps an interrupted continuation reclaimable when its host is offline or has changed', async () => {
  const fire = vi.fn(async () => ({ sessionId: 'original-task' }));
  const account = vi.fn().mockResolvedValueOnce({ granted: false }).mockRejectedValueOnce(new Error('offline'));
  const guard = withPluginAutomationHost({ fire }, () => ({ run: account }));
  const ctx = { ...context(), resumeSessionId: 'original-task' };
  await expect(guard.fire(schedule, ctx)).rejects.toThrow('selected primary computer');
  await expect(guard.fire(schedule, ctx)).rejects.toThrow('could not be confirmed');
  expect(fire).not.toHaveBeenCalled();
  expect(account).toHaveBeenCalledTimes(2);
});

it('renews the original claim and cancels the running Agent if the account loses it', async () => {
  vi.useFakeTimers();
  const grants = vi.fn().mockResolvedValueOnce({ granted: true, validForMs: 120_000 })
    .mockResolvedValueOnce({ granted: false }).mockResolvedValueOnce({ released: true });
  let active!: FireContext;
  const fire: ScheduleRunner['fire'] = async (_schedule, ctx) => {
    active = ctx;
    await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
    return { sessionId: 'synthetic' };
  };
  const pending = withPluginAutomationHost({ fire }, () => ({ run: grants })).fire(schedule, context());
  await vi.advanceTimersByTimeAsync(0);
  expect(active.canDispatch?.()).toBe(true);
  await vi.advanceTimersByTimeAsync(39_000);
  await pending;
  expect(active.canDispatch?.()).toBe(false);
  expect(() => active.assertFireContext?.()).toThrow();
  expect(grants.mock.calls.map(c => c[0])).toEqual(['acquire', 'renew', 'release']);
  expect(new Set(grants.mock.calls.map(c => c[1])).size).toBe(1);
});

it('rechecks owner scope after acquiring a lease and releases it if the task changed', async () => {
  const grants = vi.fn().mockResolvedValue({ granted: true, validForMs: 120_000 });
  const fire = vi.fn(async () => ({ sessionId: 'synthetic' }));
  const ctx = context();
  ctx.canDispatch = () => false;
  expect(await withPluginAutomationHost({ fire }, () => ({ run: grants })).fire(schedule, ctx)).toMatchObject({ skipped: true });
  expect(fire).not.toHaveBeenCalled();
  expect(grants.mock.calls.map(c => c[0])).toEqual(['acquire', 'release']);
});

it('gates the resident executor behind the same host check as fire', async () => {
  const fired = vi.fn(async () => ({ sessionId: 'synthetic' }));
  const started = vi.fn(async () => {});
  const released = vi.fn(async () => {});
  const runner = { fire: fired, ensureResidentExecutor: started, releaseResidentExecutor: released };
  const signal = new AbortController().signal;
  const input = (overrides: Partial<Schedule>) => ({
    schedule: { ...schedule, ...overrides } as Schedule,
    config: {} as never,
    signal,
  });
  const selection = (isPrimary: boolean) => async () => ({ selected: true, isPrimary, deviceName: isPrimary ? 'This Mac' : 'Studio' });

  const offline = withPluginAutomationHost(runner);
  await offline.ensureResidentExecutor!(input({ primaryHostKey: 'public/cindy-house' }));
  expect(started).not.toHaveBeenCalled();
  expect(released).toHaveBeenCalledOnce();

  const remote = withPluginAutomationHost(runner, () => ({ run: async () => ({ granted: true, validForMs: 60_000 }) }));
  await remote.ensureResidentExecutor!(input({ modelAgentDeviceId: 'studio' }));
  expect(started).not.toHaveBeenCalled();

  const follower = withPluginAutomationHost(runner, () => ({ run: async () => ({ granted: true, validForMs: 60_000 }), read: selection(false) }));
  await follower.ensureResidentExecutor!(input({}));
  expect(started).not.toHaveBeenCalled();

  const unreachable = withPluginAutomationHost(runner, () => ({
    run: async () => ({ granted: true, validForMs: 60_000 }),
    read: async () => { throw new Error('offline'); },
  }));
  await unreachable.ensureResidentExecutor!(input({ primaryHostKey: 'public/cindy-house' }));
  expect(started).toHaveBeenCalledTimes(1);

  const primary = withPluginAutomationHost(runner, () => ({ run: async () => ({ granted: true, validForMs: 60_000 }), read: selection(true) }));
  await primary.ensureResidentExecutor!(input({}));
  await primary.ensureResidentExecutor!(input({ primaryHostKey: undefined }));
  expect(started).toHaveBeenCalledTimes(3);
  expect(released).toHaveBeenCalledTimes(3);
});

it('stops a local resident executor when the host lease is denied', async () => {
  const fired = vi.fn(async () => ({ sessionId: 'synthetic' }));
  const released = vi.fn(async () => {});
  const guard = withPluginAutomationHost({ fire: fired, releaseResidentExecutor: released }, () => ({
    run: async () => ({ granted: false }),
    read: async () => ({ selected: true, isPrimary: false, deviceName: 'Studio' }),
  }));

  expect(await guard.fire({ ...schedule, lifecycle: 'resident' }, context())).toMatchObject({ skipped: true });
  expect(released).toHaveBeenCalledOnce();

  expect(await guard.fire({ ...schedule, lifecycle: 'oneshot' }, context())).toMatchObject({ skipped: true });
  expect(released).toHaveBeenCalledOnce();
  expect(fired).not.toHaveBeenCalled();
});
