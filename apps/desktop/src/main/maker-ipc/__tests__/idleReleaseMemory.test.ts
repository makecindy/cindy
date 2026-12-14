import fsp from 'node:fs/promises';
import os from 'node:os';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createClaudeIdleReleaseWatcher, type IdleClaudeSession } from '../claudeIdleReleaseWatcher';
import { createHostMemorySampler } from '../../remote-agent/host/idleReclaimPolicy';

const readMemory = vi.hoisted(() => {
  vi.useFakeTimers({ now: 0 });
  return vi.fn<() => Promise<number>>();
});

vi.mock('node:child_process', () => ({
  execFile(command: string, ...args: unknown[]) {
    const done = args.at(-1) as (error: Error | null, result?: { stdout: string }) => void;
    if (command === '/usr/sbin/sysctl') return done(null, { stdout: '1' });
    void readMemory().then(pages => done(null, {
      stdout: `page size of 16384 bytes\nPages free: ${pages}.\nPages inactive: 0.`,
    }), done);
  },
}));

function setup(platform = 'linux') {
  vi.setSystemTime(Date.now() + 120_000);
  vi.stubGlobal('process', { ...process, platform });
  vi.spyOn(os, 'totalmem').mockReturnValue(8 * 1024 ** 3);
  vi.spyOn(fsp, 'readFile').mockImplementation(async () => `MemAvailable: ${await readMemory() * 16} kB`);
  readMemory.mockReset().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(32_768), 10)));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => vi.useRealTimers());

function local(agentKind: 'codex' | 'acp') {
  let generation = 0;
  const session: IdleClaudeSession = {
    id: agentKind, agentKind, remoteHostId: null, agentDeviceId: null, sdkSessionId: 'history',
    getStatus: () => 'active', getTurnGeneration: () => generation, canResumeAfterClose: () => true,
    isTurnRunning: () => false, listBackgroundTasks: () => [], countPendingWakeContinuations: () => 0,
    manageAsyncUserQuestions: () => ({ questions: [] }), onEvent: () => () => {},
    closeIfIdle: async () => true, close: async () => {},
  };
  const close = vi.fn(async () => true);
  const lock = vi.fn();
  const pendingInput = vi.fn(async () => false);
  const watcher = createClaudeIdleReleaseWatcher({
    agentKind, listSessions: () => [session], getSession: () => session, readMinutes: () => 30,
    isOrdinaryTask: async () => true, hasPendingInput: pendingInput, isHostBusy: () => false,
    withLock: async (_, run) => { lock(); return run(); },
    now: () => Date.now(), close, released: vi.fn(), warn: vi.fn(),
  });
  return { ...watcher, close, lock, pendingInput, session, nextTurn: () => generation++ };
}

it.each(['darwin', 'linux'].flatMap(platform => [59_999, 60_000, 60_001].map(age => ({ platform, age }))))(
  'shares one $platform read per sweep and releases both engines with a previous sample aged $age ms',
  async ({ platform, age }) => {
    setup(platform);
    const engines = [local('codex'), local('acp')];
    for (let sweep = 0; sweep <= 5; sweep++) {
      if (sweep) await vi.advanceTimersByTimeAsync(age);
      const scans = engines.map(engine => engine.scanNow());
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all(scans);
      expect(readMemory).toHaveBeenCalledTimes(sweep + 1);
      for (const engine of engines) expect(engine.close).toHaveBeenCalledTimes(sweep === 5 ? 1 : 0);
    }
  },
);

it.each([32_768, 200_000])('keeps the pressure state between thresholds after %i free pages', async pages => {
  setup();
  const engine = local('codex');
  await Promise.all([engine.scanNow(), vi.advanceTimersByTimeAsync(10)]);
  await vi.advanceTimersByTimeAsync(120_000);
  readMemory.mockResolvedValueOnce(pages);
  await engine.scanNow();
  expect(engine.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(180_000);
  readMemory.mockResolvedValueOnce(65_536);
  await engine.scanNow();
  expect(engine.close).toHaveBeenCalledTimes(pages === 32_768 ? 1 : 0);
});

it.each(['turn', 'identity'])('rechecks %s and stop after a shared refresh outside the session lock', async change => {
  setup();
  const a = local('codex');
  const b = local('acp');
  await Promise.all([a.scanNow(), b.scanNow(), vi.advanceTimersByTimeAsync(10)]);
  await vi.advanceTimersByTimeAsync(300_000);
  const scans = [a.scanNow(), b.scanNow()];
  expect(a.lock).toHaveBeenCalledOnce();
  if (change === 'turn') a.nextTurn();
  else Object.assign(a.session, { sdkSessionId: 'replacement' });
  b.stop();
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all(scans);
  expect(a.close).not.toHaveBeenCalled();
  expect(b.close).not.toHaveBeenCalled();
  expect(b.lock).toHaveBeenCalledOnce();
});

it.each([59_999, 60_000, 60_001])('rechecks sample age after a %i ms input lookup', async age => {
  setup();
  const engine = local('codex');
  await Promise.all([engine.scanNow(), vi.advanceTimersByTimeAsync(10)]);
  await vi.advanceTimersByTimeAsync(300_000);
  const input = Promise.withResolvers<boolean>();
  engine.pendingInput.mockReturnValueOnce(input.promise);
  const scan = engine.scanNow();
  await vi.advanceTimersByTimeAsync(10);
  expect(engine.pendingInput).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(age);
  input.resolve(false);
  await scan;
  expect(engine.close).toHaveBeenCalledTimes(age <= 60_000 ? 1 : 0);
});

it('rejects expired pressure on recovery and bounds stalled reads without losing the ordinary timeout', async () => {
  setup('darwin');
  const engine = local('codex');
  await Promise.all([engine.scanNow(), vi.advanceTimersByTimeAsync(10)]);
  await vi.advanceTimersByTimeAsync(300_000);
  readMemory.mockResolvedValueOnce(200_000);
  await engine.scanNow();
  await vi.advanceTimersByTimeAsync(60_001);
  readMemory.mockRejectedValueOnce(new Error('unavailable'));
  await engine.scanNow();
  const late = Promise.withResolvers<number>();
  readMemory.mockReturnValueOnce(late.promise);
  await vi.advanceTimersByTimeAsync(60_001);
  const scan = engine.scanNow();
  await vi.advanceTimersByTimeAsync(2_000);
  await scan;
  late.resolve(32_768);
  await vi.advanceTimersByTimeAsync(1);
  await engine.scanNow();
  expect(engine.close).not.toHaveBeenCalled();
  expect(readMemory).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  readMemory.mockReturnValueOnce(new Promise(() => {}));
  await engine.scanNow();
  expect(engine.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2_000);
});

it.each(['invalidate', 'dispose'] as const)('isolates waiters from reads completed after %s', async action => {
  const pending = Promise.withResolvers<{ totalBytes: number; availableBytes: number }>();
  const snapshot = { totalBytes: 100, availableBytes: 5 };
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(snapshot);
  const sampler = createHostMemorySampler(read, {
    now: Date.now, sampleIntervalMs: 15_000, maxAgeMs: 60_000, timeoutMs: 2_000,
  });
  expect(sampler.sample(Date.now())).toBeNull();
  const first = sampler.waitForPending();
  sampler[action]();
  expect(sampler.sample(Date.now())).toBeNull();
  if (action === 'invalidate') expect(await sampler.waitForPending()).toEqual(snapshot);
  pending.resolve({ totalBytes: 100, availableBytes: 90 });
  expect(await first).toBeNull();
  expect(sampler.sample(Date.now())).toEqual(action === 'invalidate' ? snapshot : null);
  expect(read).toHaveBeenCalledTimes(action === 'invalidate' ? 2 : 1);
});
