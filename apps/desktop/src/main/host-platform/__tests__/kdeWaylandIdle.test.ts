import { execFile, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linuxDesktopIdentity } from '../../linuxPasswordStore.js';
import { createComputerIdleReader } from '../kdeWaylandIdle.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn(),
}));

vi.mock('../../linuxPasswordStore.js', () => ({
  linuxDesktopIdentity: vi.fn(() => 'KDE'),
}));

interface PendingExecCall {
  executable: string;
  args: readonly string[];
  options: Record<string, unknown>;
  kill: ReturnType<typeof vi.fn>;
  resolve: (error: NodeJS.ErrnoException | null, stdout?: string) => void;
}

interface StubWorkerState {
  creates: number;
  starts: number;
  samples: number;
  closes: number;
  value: number;
  lastSocket?: string;
}

const originalPlatform = process.platform;
const load = createRequire(import.meta.url);

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

describe('kdeWaylandIdle async Plasma ScreenSaver probe', () => {
  let tempDir: string;
  let workerPath: string;
  let workerState: StubWorkerState;
  let pendingCalls: PendingExecCall[];
  let nowMs: number;
  let locked: boolean;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'kde-wayland-idle-test-'));
    workerPath = path.join(tempDir, 'monitor.cjs');
    writeFileSync(
      workerPath,
      [
        'const state = { creates: 0, starts: 0, samples: 0, closes: 0, value: 12, lastSocket: undefined };',
        'module.exports = {',
        '  state,',
        '  createMonitor(socket) {',
        '    state.creates += 1;',
        '    state.lastSocket = socket;',
        '    return {',
        '      start() { state.starts += 1; },',
        '      sample() { state.samples += 1; return state.value; },',
        '      close() { state.closes += 1; },',
        '    };',
        '  },',
        '};',
      ].join('\n'),
    );
    workerState = (load(workerPath) as { state: StubWorkerState }).state;
    pendingCalls = [];
    nowMs = 10_000;
    locked = false;

    setPlatform('linux');
    vi.mocked(linuxDesktopIdentity).mockReturnValue('KDE');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    vi.stubEnv('XDG_RUNTIME_DIR', tempDir);
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('WAYLAND_SOCKET', '');

    vi.mocked(execFile).mockImplementation(((
      executable: string,
      args: readonly string[],
      options: Record<string, unknown>,
      callback: (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void,
    ) => {
      const kill = vi.fn();
      pendingCalls.push({
        executable,
        args,
        options,
        kill,
        resolve: (error, stdout = '') => callback(error, stdout, ''),
      });
      return { kill } as unknown as ChildProcess;
    }) as unknown as typeof execFile);
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.unstubAllEnvs();
    vi.mocked(execFile).mockReset();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('stays non-blocking and fail-closed until async gdbus resolves, then reuses TTL cache', async () => {
    const reader = createComputerIdleReader(
      () => 99,
      () => locked,
      () => workerPath,
      { plasmaCacheTtlMs: 1_000, now: () => nowMs },
    );

    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls).toHaveLength(1);
    expect(pendingCalls[0].executable).toBe('/usr/bin/gdbus');
    expect(pendingCalls[0].options).toMatchObject({
      encoding: 'utf8',
      timeout: 250,
      killSignal: 'SIGKILL',
      maxBuffer: 1024,
    });

    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls).toHaveLength(1);

    pendingCalls[0].resolve(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    expect(pendingCalls).toHaveLength(2);
    expect(pendingCalls[1].executable).toBe('/run/current-system/sw/bin/gdbus');

    pendingCalls[1].resolve(null, '(false,)\n');
    await Promise.resolve();

    expect(reader.sample()).toBe(12);
    nowMs += 500;
    expect(reader.sample()).toBe(12);
    expect(pendingCalls).toHaveLength(2);
    expect(workerState.samples).toBe(2);

    nowMs += 500;
    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls).toHaveLength(3);
    expect(workerState.closes).toBe(0);

    reader.close();
  });

  it('skips probing in ensureFresh while cache is fresh and awaits refresh once expired', async () => {
    const reader = createComputerIdleReader(
      () => 99,
      () => locked,
      () => workerPath,
      { plasmaCacheTtlMs: 1_000, now: () => nowMs },
    );

    const initial = reader.ensureFresh();
    expect(initial).toBeInstanceOf(Promise);
    expect(pendingCalls).toHaveLength(1);
    pendingCalls[0].resolve(null, '(false,)');
    await expect(initial).resolves.toBe(true);
    expect(reader.sample()).toBe(12);

    nowMs += 999;
    expect(reader.ensureFresh()).toBeUndefined();
    expect(pendingCalls).toHaveLength(1);

    nowMs += 2;
    const refreshed = reader.ensureFresh();
    expect(refreshed).toBeInstanceOf(Promise);
    expect(pendingCalls).toHaveLength(2);
    pendingCalls[1].resolve(null, '(false,)');
    await expect(refreshed).resolves.toBe(true);
    expect(reader.sample()).toBe(12);

    nowMs += 1_001;
    const lockedRefresh = reader.ensureFresh();
    expect(lockedRefresh).toBeInstanceOf(Promise);
    pendingCalls[2].resolve(null, '(true,)');
    await expect(lockedRefresh).resolves.toBe(false);
    expect(workerState.closes).toBe(1);
    expect(Number.isNaN(reader.sample())).toBe(true);

    reader.close();
  });

  it('deduplicates concurrent refresh and sample calls with single-flight probing', async () => {
    const reader = createComputerIdleReader(
      () => 99,
      () => locked,
      () => workerPath,
      { plasmaCacheTtlMs: 1_000, now: () => nowMs },
    );

    const first = reader.refresh();
    const second = reader.refresh();
    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls).toHaveLength(1);

    pendingCalls[0].resolve(null, '(false,)');
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(reader.sample()).toBe(12);

    reader.close();
  });

  it('fails closed and closes monitor on lock, timeout, non-ENOENT error, or ambiguous output', async () => {
    const reader = createComputerIdleReader(
      () => 99,
      () => locked,
      () => workerPath,
      { plasmaCacheTtlMs: 1_000, now: () => nowMs },
    );

    const warmup = reader.refresh();
    pendingCalls[0].resolve(null, '(false,)');
    await expect(warmup).resolves.toBe(true);
    expect(reader.sample()).toBe(12);
    expect(workerState.creates).toBe(1);
    expect(workerState.closes).toBe(0);

    const lockedProbe = reader.refresh();
    pendingCalls[1].resolve(null, '(true,)');
    await expect(lockedProbe).resolves.toBe(false);
    expect(workerState.closes).toBe(1);
    expect(Number.isNaN(reader.sample())).toBe(true);

    const timeoutProbe = reader.refresh();
    pendingCalls[2].resolve(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL' }));
    await expect(timeoutProbe).resolves.toBe(false);
    expect(pendingCalls).toHaveLength(3);
    expect(Number.isNaN(reader.sample())).toBe(true);

    const ambiguousProbe = reader.refresh();
    pendingCalls[3].resolve(null, '(unexpected,)');
    await expect(ambiguousProbe).resolves.toBe(false);
    expect(Number.isNaN(reader.sample())).toBe(true);

    reader.close();
  });

  it('cancels in-flight gdbus probe on close and ignores late callbacks', async () => {
    const reader = createComputerIdleReader(
      () => 99,
      () => locked,
      () => workerPath,
      { plasmaCacheTtlMs: 1_000, now: () => nowMs },
    );

    reader.start();
    expect(workerState.starts).toBe(1);
    expect(pendingCalls).toHaveLength(1);

    const pending = reader.refresh();
    expect(pendingCalls).toHaveLength(1);

    reader.close();
    expect(pendingCalls[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(workerState.closes).toBe(1);
    await expect(pending).resolves.toBe(false);

    pendingCalls[0].resolve(null, '(false,)');
    await Promise.resolve();

    expect(workerState.samples).toBe(0);
    expect(Number.isNaN(reader.sample())).toBe(true);
    reader.close();
  });

  it('ignores stale unlocked completion when screen locks or compositor socket changes mid-flight', async () => {
    const reader = createComputerIdleReader(
      () => 99,
      () => locked,
      () => workerPath,
      { plasmaCacheTtlMs: 1_000, now: () => nowMs },
    );

    const lockRace = reader.refresh();
    expect(pendingCalls).toHaveLength(1);
    locked = true;
    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls[0].kill).toHaveBeenCalledWith('SIGKILL');
    await expect(lockRace).resolves.toBe(false);

    pendingCalls[0].resolve(null, '(false,)');
    await Promise.resolve();
    locked = false;
    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls).toHaveLength(2);

    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    expect(Number.isNaN(reader.sample())).toBe(true);
    expect(pendingCalls[1].kill).toHaveBeenCalledWith('SIGKILL');
    expect(pendingCalls).toHaveLength(3);

    pendingCalls[1].resolve(null, '(false,)');
    await Promise.resolve();
    expect(workerState.samples).toBe(0);

    reader.close();
  });

  it('delegates directly to electronIdle outside KDE Wayland without invoking gdbus', async () => {
    vi.mocked(linuxDesktopIdentity).mockReturnValue('GNOME');
    const reader = createComputerIdleReader(
      () => 42,
      () => false,
      () => workerPath,
    );

    reader.start();
    await expect(reader.refresh()).resolves.toBe(true);
    expect(reader.sample()).toBe(42);
    expect(pendingCalls).toHaveLength(0);
    reader.close();
  });
});
