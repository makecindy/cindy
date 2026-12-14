import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { installSleepAware, type SleepAwareMode } from '../../sleepAware.js';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon, executePreRunHook } from '../pre-run-hook.js';

const spawnScoped = vi.hoisted(() => vi.fn());
vi.mock('../posix-scoped-process.js', () => ({ spawnPosixScopedProcess: spawnScoped }));
vi.mock('../windows-background-process.js', () => ({ spawnWindowsJobProcess: spawnScoped }));

configurePreRunWindowsJobAddon(path.resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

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
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  const terminate = vi.fn((settled: (confirmed: boolean) => void) => {
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    settled(true);
  });
  spawnScoped.mockReturnValue({ child, scopeEmpty: () => true, terminate });
  const result = executePreRunHook({
    command: 'cindy-node-script "fixture.cjs"',
    timeoutMs: 10_000,
    stdinPayload: { event: 'schedule-pre-run', scheduleId: 'schedule', scheduleName: 'test', runId: 'run', firedAt: Date.now() },
  });
  expect(spawnScoped).toHaveBeenCalledOnce();
  return { events, result, dispose, terminate };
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
  const { events, result, dispose, terminate } = startHook(platform, mode);
  try {
    if (suspend) events.emit('suspend');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(terminate).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ status: 'timed_out', durationMs: 10_000, error: 'pre-run hook timed out after 10000ms' });
  } finally { dispose(); }
});

it.each(['resume', 'unlock-screen'] as const)('preserves the remaining timeout across sleep until %s', async wake => {
  const { events, result, dispose, terminate } = startHook('darwin', 'shadow');
  try {
    await vi.advanceTimersByTimeAsync(3_000);
    events.emit('suspend');
    await vi.advanceTimersByTimeAsync(360_000);
    expect(terminate).not.toHaveBeenCalled();
    events.emit(wake);
    await vi.advanceTimersByTimeAsync(6_999);
    expect(terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(terminate).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ status: 'timed_out', durationMs: 370_000, error: 'pre-run hook timed out after 10000ms' });
  } finally { dispose(); }
});
