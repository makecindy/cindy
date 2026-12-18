import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { installSleepAware, type SleepAwareMode } from '../../sleepAware.js';
import { executePreRunHook } from '../pre-run-hook.js';
import { killProcessTree } from '../proc-util';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn,
}));
vi.mock('../proc-util', async importOriginal => {
  const actual = await importOriginal<typeof import('../proc-util')>();
  return {
    ...actual,
    killProcessTree: vi.fn((_pid: number, child: EventEmitter) => child.emit('close', null)),
    ownProcess: (child: Parameters<typeof actual.ownProcess>[0]) => {
      const owner = actual.ownProcess(child);
      const terminate = owner.terminate.bind(owner);
      owner.terminate = (killWaitMs: number) => {
        killProcessTree(child.pid, child);
        return terminate(killWaitMs);
      };
      return owner;
    },
  };
});

function startHook(platform: NodeJS.Platform, mode?: SleepAwareMode) {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const events = new EventEmitter();
  const dispose = installSleepAware({
    platform, mode, now: Date.now, getSystemIdleTime: () => Infinity, log: vi.fn(),
    subscribe(event, listener) {
      events.on(event, listener);
      return () => { events.off(event, listener); };
    },
    startSampling: () => () => {},
  });
  const child = new EventEmitter();
  spawn.mockReturnValue(child);
  const result = executePreRunHook({
    command: 'cindy-node-script "fixture.cjs"',
    timeoutMs: 10_000,
    stdinPayload: { event: 'schedule-pre-run', scheduleId: 'schedule', scheduleName: 'test', runId: 'run', firedAt: Date.now() },
  });
  expect(spawn).toHaveBeenCalledOnce();
  return { events, result, dispose };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  { platform: 'darwin', mode: 'shadow', suspend: false },
  { platform: 'darwin', mode: 'off', suspend: true },
  { platform: 'linux', mode: 'enforce', suspend: true },
] as const)('uses the original timeout with $platform/$mode, suspend=$suspend', async ({ platform, mode, suspend }) => {
  const { events, result, dispose } = startHook(platform, mode);
  try {
    if (suspend) events.emit('suspend');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(killProcessTree).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(killProcessTree).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ status: 'timed_out', durationMs: 10_000, error: 'pre-run hook timed out after 10000ms' });
  } finally { dispose(); }
});

it.each(['resume', 'unlock-screen'] as const)('preserves the remaining timeout across sleep until %s', async wake => {
  const { events, result, dispose } = startHook('darwin', 'shadow');
  try {
    await vi.advanceTimersByTimeAsync(3_000);
    events.emit('suspend');
    await vi.advanceTimersByTimeAsync(360_000);
    expect(killProcessTree).not.toHaveBeenCalled();
    events.emit(wake);
    await vi.advanceTimersByTimeAsync(6_999);
    expect(killProcessTree).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(killProcessTree).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ status: 'timed_out', durationMs: 370_000, error: 'pre-run hook timed out after 10000ms' });
  } finally { dispose(); }
});
