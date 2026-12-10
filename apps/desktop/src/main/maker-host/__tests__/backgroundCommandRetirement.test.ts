import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackgroundCommandRetirement } from '../background-command-retirement.js';
import { buildService, createTestLogDir, removeTestLogDir } from './backgroundCommandsTestHarness.js';

function createService(initialCount: number) {
  let count = initialCount;
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  return {
    ownedCount: () => count,
    dispose: vi.fn(async () => {}),
    flushTerminationReports: vi.fn(async () => {}),
    whenReleased: () => count ? released : Promise.resolve(),
    release() {
      count = 0;
      release();
    },
  };
}

afterEach(() => vi.useRealTimers());

it('retains old account and runtime services until their scopes drain, and also terminates them on host exit', async () => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const retirement = createBackgroundCommandRetirement(logger);
  const oldAccount = createService(1);
  const oldRuntime = createService(1);
  const releasedRuntime = createService(1);
  const current = createService(1);

  retirement.retire(oldAccount);
  retirement.retire(oldRuntime);
  retirement.retire(releasedRuntime);
  releasedRuntime.release();
  await Promise.resolve();
  expect(releasedRuntime.dispose).toHaveBeenCalledTimes(1);

  let finished = false;
  const shutdown = retirement.shutdown(current).then(() => { finished = true; });
  await vi.waitFor(() => {
    expect(oldAccount.dispose).toHaveBeenCalledTimes(2);
    expect(oldRuntime.dispose).toHaveBeenCalledTimes(2);
    expect(current.dispose).toHaveBeenCalledTimes(1);
  });
  expect(releasedRuntime.dispose).toHaveBeenCalledTimes(1);
  expect(oldAccount.flushTerminationReports).not.toHaveBeenCalled();
  expect(oldRuntime.flushTerminationReports).not.toHaveBeenCalled();
  expect(current.flushTerminationReports).toHaveBeenCalledTimes(1);
  expect(finished).toBe(false);
  current.release();
  oldAccount.release();
  await Promise.resolve();
  expect(finished).toBe(false);
  oldRuntime.release();
  await shutdown;
  expect(finished).toBe(true);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('bounds shutdown and reports scopes that are still not confirmed empty', async () => {
  vi.useFakeTimers();
  const logger = { warn: vi.fn() };
  const retirement = createBackgroundCommandRetirement(logger, { flushMs: 10, drainMs: 20 });
  const old = createService(2);
  const current = createService(1);
  current.flushTerminationReports.mockImplementation(() => new Promise<void>(() => {}));
  retirement.retire(old);
  const shutdown = retirement.shutdown(current);
  await vi.advanceTimersByTimeAsync(30);
  await shutdown;
  expect(old.dispose).toHaveBeenCalledTimes(2);
  expect(current.dispose).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    '[background-command] host shutdown with unconfirmed command ownership release', { running: 3 },
  );
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

it.skipIf(process.platform !== 'win32')('really releases descendants after root exit across account reset, runtime reset and host shutdown', async () => {
  const dirs = await Promise.all([createTestLogDir(), createTestLogDir(), createTestLogDir()]);
  const services = dirs.map(dir => buildService(vi.fn(), dir));
  const logger = { info: vi.fn(), warn: vi.fn() };
  const retirement = createBackgroundCommandRetirement(logger);
  const descendants: number[] = [];
  try {
    for (const [index, service] of services.entries()) {
      const dir = dirs[index];
      const script = path.join(dir, 'start.cjs');
      await writeFile(script, [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', detached: true });",
        "child.unref();",
        "console.log('descendant=' + child.pid);",
      ].join('\n'), 'utf8');
      const started = await service.start({
        sessionId: 'retirement-' + index,
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
        cwd: dir,
      });
      expect(started.ok).toBe(true);
      if (!started.ok || !started.pid) throw new Error('no managed root');
      let childPid = 0;
      await vi.waitFor(async () => {
        const log = await readFile(started.logPath, 'utf8');
        const match = log.match(/descendant=(\d+)/);
        expect(match).not.toBeNull();
        childPid = Number(match![1]);
        expect(isAlive(started.pid!)).toBe(false);
        expect(isAlive(childPid)).toBe(true);
      }, { timeout: 5_000 });
      descendants.push(childPid);
      expect(service.ownedCount()).toBe(1);
    }

    // Retiring an account and then a runtime can overlap; the quit hook must
    // also terminate the current service and wait for every scope to be empty.
    retirement.retire(services[0]);
    retirement.retire(services[1]);
    await retirement.shutdown(services[2]);

    expect(services.map(service => service.ownedCount())).toEqual([0, 0, 0]);
    expect(descendants.map(isAlive)).toEqual([false, false, false]);
    expect(logger.warn).not.toHaveBeenCalled();
  } finally {
    await Promise.allSettled(services.map(service => service.dispose()));
    await Promise.all(dirs.map(removeTestLogDir));
  }
}, 20_000);