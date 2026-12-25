import { describe, expect, it, vi } from 'vitest';
import type { FireContext, Schedule } from '@cindy/maker-scheduler';
import { screenScheduleRun } from '../scheduleControlPointGate';

const schedule = { id: 's1', name: 'Daily', prompt: 'go', preRunPlugin: { pluginId: 'p', onFailure: 'block' } } as unknown as Schedule;
const ctx = { runId: 'r1', firedAt: 1, signal: new AbortController().signal } as unknown as FireContext;
const stop = (action: 'skip' | 'block') => async () =>
  ({ action, ghostId: 'p', ghostName: 'Gate', reason: 'off hours', failure: false }) as const;

describe('screenScheduleRun', () => {
  it('meters an explicit stop on a scheduled run, excluding fallback and resume', async () => {
    const notify = vi.fn(async () => {});
    const applied = vi.fn();
    const timed = { ...ctx, timed: true };
    await screenScheduleRun(stop('skip'), schedule, timed, notify, applied);
    await screenScheduleRun(async () => ({ ...(await stop('skip')()), failure: true }),
      schedule, timed, notify, applied);
    await screenScheduleRun(stop('skip'), schedule, { ...timed, resumeSessionId: 'existing-task' }, notify, applied);
    expect(applied).toHaveBeenCalledExactlyOnceWith('p', 'automatic');
  });
  it('sends the failure notification once before stopping the run', async () => {
    const notify = vi.fn(async () => {});
    await expect(screenScheduleRun(stop('block'), schedule, ctx, notify)).rejects.toThrow('off hours');
    expect(notify).toHaveBeenCalledExactlyOnceWith('Stopped by plugin "Gate": off hours');
  });

  it('does not notify a skip, which keeps its reason in the run record', async () => {
    const notify = vi.fn(async () => {});
    await expect(screenScheduleRun(stop('skip'), schedule, ctx, notify)).resolves
      .toMatchObject({ skipped: true, resultText: 'Stopped by plugin "Gate": off hours', preRunCheckSucceeded: true });
    expect(notify).not.toHaveBeenCalled();
  });

  it('scopes a plugin skip to the plugin when a script hook still has to run', async () => {
    const notify = vi.fn(async () => {});
    const onPreRunHookCompleted = vi.fn<NonNullable<FireContext['onPreRunHookCompleted']>>();
    const withHook = { ...schedule, preRunHook: { command: 'check' } };

    const result = await screenScheduleRun(stop('skip'), withHook, { ...ctx, onPreRunHookCompleted }, notify);

    expect(result).toEqual({
      sessionId: '', skipped: true, resultText: 'Stopped by plugin "Gate": off hours', preRunCheckSucceeded: true,
    });
    expect(onPreRunHookCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'skipped',
      decision: 'skip',
      checkSource: 'plugin',
      checkSucceeded: true,
    }));
    expect(notify).not.toHaveBeenCalled();
  });

  it('records structured pre-run hook outcomes for plugin block, clean skip, fallback skip, and allow', async () => {
    const notify = vi.fn(async () => {});
    const onPreRunHookCompleted = vi.fn(async () => {});
    const trackedCtx = { ...ctx, onPreRunHookCompleted } as unknown as FireContext;

    await expect(screenScheduleRun(stop('block'), schedule, trackedCtx, notify)).rejects.toThrow('off hours');
    expect(onPreRunHookCompleted).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      decision: 'block',
      checkSource: 'plugin',
      stderr: '',
      error: 'Stopped by plugin "Gate": off hours',
    }));

    const cleanSkip = await screenScheduleRun(stop('skip'), schedule, trackedCtx, notify);
    expect(cleanSkip).toMatchObject({ skipped: true, preRunCheckSucceeded: true });
    expect(onPreRunHookCompleted).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'skipped',
      decision: 'skip',
      checkSucceeded: true,
    }));

    onPreRunHookCompleted.mockClear();
    const fallbackSkip = await screenScheduleRun(
      async () => ({ ...(await stop('skip')()), failure: true }),
      schedule,
      trackedCtx,
      notify,
    );
    expect(fallbackSkip).toMatchObject({ skipped: true });
    expect(fallbackSkip).not.toHaveProperty('preRunCheckSucceeded');
    expect(onPreRunHookCompleted).not.toHaveBeenCalled();

    onPreRunHookCompleted.mockClear();
    await expect(screenScheduleRun(
      async () => ({ action: 'allow' }),
      schedule,
      trackedCtx,
      notify,
    )).resolves.toBeNull();
    expect(onPreRunHookCompleted).not.toHaveBeenCalled();
  });
});
