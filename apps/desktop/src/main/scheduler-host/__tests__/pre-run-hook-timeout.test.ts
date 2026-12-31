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

it('deduplicates tree termination across timeout and abort and clears force-settle timer once closed', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const events = new EventEmitter();
  const dispose = installSleepAware({
    platform: 'win32', mode: 'off', now: Date.now, getSystemIdleTime: () => Infinity, log: vi.fn(),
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
  let onKillSettled: ((confirmed: boolean) => void) | undefined;
  let empty = false;
  const terminate = vi.fn((settled: (confirmed: boolean) => void) => {
    onKillSettled = settled;
  });
  spawnScoped.mockReturnValue({ child, scopeEmpty: () => empty, terminate });
  const controller = new AbortController();
  const result = executePreRunHook({
    command: 'cindy-node-script "fixture.cjs"',
    timeoutMs: 1_000,
    signal: controller.signal,
    stdinPayload: { event: 'schedule-pre-run', scheduleId: 'schedule', scheduleName: 'test', runId: 'run', firedAt: Date.now() },
  });
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminate).toHaveBeenCalledOnce();

    controller.abort();
    expect(terminate).toHaveBeenCalledOnce();

    empty = true;
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    onKillSettled?.(true);
    await expect(result).resolves.toMatchObject({ status: 'aborted', aborted: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    empty = true;
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    onKillSettled?.(true);
    dispose();
  }
});

it('clears an armed force-settle timer when child closes before the grace deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const events = new EventEmitter();
  const dispose = installSleepAware({
    platform: 'win32', mode: 'off', now: Date.now, getSystemIdleTime: () => Infinity, log: vi.fn(),
    subscribe(event, listener) {
      events.on(event, listener);
      return () => { events.off(event, listener); };
    },
    startSampling: () => () => {},
  });
  const child = Object.assign(new EventEmitter(), {
    pid: 4322,
    stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  let empty = false;
  const terminate = vi.fn((settled: (confirmed: boolean) => void) => {
    settled(false);
  });
  spawnScoped.mockReturnValue({ child, scopeEmpty: () => empty, terminate });
  const result = executePreRunHook({
    command: 'cindy-node-script "fixture.cjs"',
    timeoutMs: 1_000,
    stdinPayload: { event: 'schedule-pre-run', scheduleId: 'schedule', scheduleName: 'test', runId: 'run', firedAt: Date.now() },
  });
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);

    empty = true;
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    await expect(result).resolves.toMatchObject({ status: 'timed_out', timedOut: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    empty = true;
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    dispose();
  }
});
