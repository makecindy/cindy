import { execFile, type ExecFileException } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import type { WebContents } from 'electron';

import { PtyManager, type DataPayload, type ExitPayload, type PtySnapshot } from '../ptyManager';
import { HostTerminalService, type HostTerminalScope } from '../hostTerminalService';
import { getDesktopHostTerminalService } from '../terminalService.desktop';
import * as appSessionState from '../../appSessionState';
import { createTerminalToolExecutor } from '../terminalToolAccess';
import type { InstalledGhost } from '../../../shared/ghost';

const execFileAsync = promisify(execFile);

async function runWindowsTerminalFixture(args: string[], timeout: number): Promise<void> {
  try {
    await execFileAsync(process.execPath, args, { encoding: 'utf8', timeout, windowsHide: true });
  } catch (cause) {
    const error = cause as ExecFileException;
    const summarize = (output?: string) => output === undefined ? 'unavailable'
      : JSON.stringify(output.length > 512 ? '...' + output.slice(-512) : output);
    throw new Error(
      `Windows terminal fixture failed (args=${JSON.stringify(args)}, code=${error.code ?? 'unavailable'}, ` +
      `signal=${error.signal ?? 'none'}, killed=${error.killed ?? 'unavailable'}, ` +
      `stderr=${summarize(error.stderr)}, stdout=${summarize(error.stdout)})`,
      { cause },
    );
  }
}

interface FakePty extends IPty {
  __triggerData: (chunk: string) => void;
  __triggerExit: (info: { exitCode: number; signal?: number }) => void;
  __writes: string[];
  __resizes: Array<{ cols: number; rows: number }>;
  __killed: boolean;
  __dataListenersDisposed: boolean;
  __exitListenersDisposed: boolean;
  __spawnEnv: Record<string, string | undefined>;
  __command: string;
  __args: string[];
}

function makeFakePty(spawnArgs: { command: string; args: string[]; cols?: number; rows?: number; env?: Record<string, string | undefined> }): FakePty {
  const dataListeners: Array<(s: string) => void> = [];
  const exitListeners: Array<(info: { exitCode: number; signal?: number }) => void> = [];
  const fake: FakePty = {
    pid: 12345,
    cols: spawnArgs.cols ?? 80,
    rows: spawnArgs.rows ?? 24,
    process: spawnArgs.command,
    handleFlowControl: false,
    onData: ((listener: (s: string) => void) => {
      dataListeners.push(listener);
      return {
        dispose: () => {
          const idx = dataListeners.indexOf(listener);
          if (idx >= 0) dataListeners.splice(idx, 1);
          fake.__dataListenersDisposed = dataListeners.length === 0;
        },
      };
    }) as unknown as IPty['onData'],
    onExit: ((listener: (info: { exitCode: number; signal?: number }) => void) => {
      exitListeners.push(listener);
      return {
        dispose: () => {
          const idx = exitListeners.indexOf(listener);
          if (idx >= 0) exitListeners.splice(idx, 1);
          fake.__exitListenersDisposed = exitListeners.length === 0;
        },
      };
    }) as unknown as IPty['onExit'],
    write: vi.fn((data: string | Buffer) => {
      fake.__writes.push(typeof data === 'string' ? data : data.toString('utf8'));
    }) as unknown as IPty['write'],
    resize: vi.fn((cols: number, rows: number) => {
      fake.__resizes.push({ cols, rows });
    }) as unknown as IPty['resize'],
    kill: vi.fn(() => {
      fake.__killed = true;
    }) as unknown as IPty['kill'],
    clear: () => {},
    pause: () => {},
    resume: () => {},
    __triggerData: (chunk: string) => {
      for (const l of [...dataListeners]) l(chunk);
    },
    __triggerExit: (info: { exitCode: number; signal?: number }) => {
      for (const l of [...exitListeners]) l(info);
    },
    __writes: [],
    __resizes: [],
    __killed: false,
    __dataListenersDisposed: false,
    __exitListenersDisposed: false,
    __spawnEnv: spawnArgs.env ?? {},
    __command: spawnArgs.command,
    __args: spawnArgs.args,
  };
  return fake;
}

interface FakeWC {
  isDestroyed: () => boolean;
  once: (event: string, cb: () => void) => void;
  __triggerDestroyed: () => void;
  __destroyed: boolean;
}

function makeFakeWebContents(): FakeWC {
  const handlers: Array<() => void> = [];
  const wc: FakeWC = {
    isDestroyed: () => wc.__destroyed,
    once: (event: string, cb: () => void) => {
      if (event === 'destroyed') handlers.push(cb);
    },
    __triggerDestroyed: () => {
      wc.__destroyed = true;
      for (const h of [...handlers]) h();
    },
    __destroyed: false,
  };
  return wc;
}

let lastSpawn: FakePty | null = null;
let allSpawns: FakePty[] = [];
let dataPayloads: Array<{ target: WebContents; payload: DataPayload }> = [];
let exitPayloads: Array<{ target: WebContents; payload: ExitPayload }> = [];

function makeManager(opts?: {
  resolveFallbackOwner?: (dead: WebContents) => WebContents | null;
  platform?: NodeJS.Platform;
}) {
  return new PtyManager({
    spawn: (command, args, options) => {
      const fake = makeFakePty({
        command,
        args,
        cols: options.cols,
        rows: options.rows,
        env: options.env as Record<string, string | undefined> | undefined,
      });
      lastSpawn = fake;
      allSpawns.push(fake);
      return fake;
    },
    sink: {
      emitData: (target, payload) => {
        dataPayloads.push({ target, payload });
      },
      emitExit: (target, payload) => {
        exitPayloads.push({ target, payload });
      },
    },
    resolveFallbackOwner: opts?.resolveFallbackOwner,
    platform: opts?.platform,
  });
}

beforeEach(() => {
  lastSpawn = null;
  allSpawns = [];
  dataPayloads = [];
  exitPayloads = [];
  if (!process.env.SHELL) process.env.SHELL = '/bin/sh';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('PtyManager.create', () => {
  it('spawn 一个 PTY 并发回 metadata', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    const result = mgr.create({ id: 't1', cwd: '/tmp', cols: 100, rows: 30, owner });

    expect(lastSpawn).not.toBeNull();
    expect(lastSpawn!.cols).toBe(100);
    expect(lastSpawn!.rows).toBe(30);
    expect(result.pid).toBe(12345);
    expect(typeof result.shellId).toBe('string');
    expect(mgr.has('t1')).toBe(true);
  });

  it('PTY 输出经 sink.emitData 转发到 owner', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });

    lastSpawn!.__triggerData('hello');
    lastSpawn!.__triggerData('中文');

    expect(dataPayloads.map((p) => p.payload.chunk)).toEqual(['hello', '中文']);
    expect(dataPayloads.every((p) => p.target === owner)).toBe(true);
    expect(dataPayloads.every((p) => p.payload.id === 't1')).toBe(true);
  });

  it('PTY exit 转发并保留 exit state（session 不立刻移除）', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });

    lastSpawn!.__triggerExit({ exitCode: 42, signal: undefined });

    expect(exitPayloads).toHaveLength(1);
    expect(exitPayloads[0].payload).toEqual({ id: 't1', exit: { code: 42, signal: null } });
    expect(mgr.has('t1')).toBe(true);
  });

  it('同 id 第二次 create(运行中)是幂等的,返回现有 metadata 不重 spawn', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    const first = mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner });
    expect(allSpawns).toHaveLength(1);

    const second = mgr.create({ id: 't1', cwd: '/elsewhere', cols: 120, rows: 40, owner });
    expect(allSpawns).toHaveLength(1);
    expect(second.pid).toBe(first.pid);
    expect(second.shellId).toBe(first.shellId);
  });

  it('同 id create 切换 owner 时把 owner 更新到新 webContents', () => {
    const mgr = makeManager();
    const ownerOld = makeFakeWebContents() as unknown as WebContents;
    const ownerNew = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner: ownerOld });
    mgr.create({ id: 't1', cwd: '/tmp', owner: ownerNew });

    lastSpawn!.__triggerData('hello');
    expect(dataPayloads).toHaveLength(1);
    expect(dataPayloads[0].target).toBe(ownerNew);
  });

  it('resizes after switching owners and sends synchronous redraws only to the new owner', () => {
    const mgr = makeManager();
    const a = makeFakeWebContents() as unknown as WebContents;
    const b = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner: a });
    const pty = lastSpawn!;
    vi.mocked(pty.resize).mockImplementation((cols, rows) => {
      pty.__resizes.push({ cols, rows });
      pty.__triggerData('redraw');
    });
    mgr.create({ id: 't1', cwd: '/tmp', cols: 120, rows: 40, owner: b });
    expect(dataPayloads.map((entry) => entry.target)).toEqual([b]);
    mgr.create({ id: 't1', cwd: '/tmp', cols: 120, rows: 40, owner: b });
    mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner: a });
    expect(pty.__resizes).toEqual([{ cols: 120, rows: 40 }, { cols: 80, rows: 24 }]);
    expect(dataPayloads.map((entry) => entry.target)).toEqual([b, a]);
    expect(allSpawns).toHaveLength(1);
  });

  it('reattaches even if resizing fails, and does not resize without both dimensions or after exit', () => {
    const mgr = makeManager();
    const a = makeFakeWebContents() as unknown as WebContents;
    const b = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner: a });
    const pty = lastSpawn!;
    const resize = vi.mocked(pty.resize);
    mgr.create({ id: 't1', cwd: '/tmp', owner: b });
    mgr.create({ id: 't1', cwd: '/tmp', cols: 120, owner: b });
    expect(resize).not.toHaveBeenCalled();
    resize.mockImplementationOnce(() => { throw new Error('resize failed'); });
    expect(() => mgr.create({ id: 't1', cwd: '/tmp', cols: 120, rows: 40, owner: b })).not.toThrow();
    expect(resize).toHaveBeenCalledTimes(1);
    pty.__triggerData('output');
    expect(dataPayloads.at(-1)?.target).toBe(b);
    pty.__triggerExit({ exitCode: 0 });
    expect(() => mgr.create({ id: 't1', cwd: '/tmp', cols: 100, rows: 30, owner: a })).toThrow(/already exists/);
    expect(resize).toHaveBeenCalledTimes(1);
  });

  it('同 id 已 exit 时再 create 抛错(需走显式 restart)', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    lastSpawn!.__triggerExit({ exitCode: 0 });
    expect(() => mgr.create({ id: 't1', cwd: '/tmp', owner })).toThrow(/already exists/);
  });
});

describe('PtyManager host process lifecycle', () => {
  it('does not create a Desktop terminal service just to clean an unused plugin', () => {
    const subscribe = vi.spyOn(appSessionState, 'onAppSessionInvalidated');
    expect(getDesktopHostTerminalService(false)).toBeUndefined();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('does not retain or measure UI output when no managed reader was requested', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 'ui', cwd: '/tmp', owner });
    const byteLength = vi.spyOn(Buffer, 'byteLength');
    const chunk = 'x'.repeat(32 * 1024);
    lastSpawn!.__triggerData(chunk);
    expect(dataPayloads).toEqual([{ target: owner, payload: { id: 'ui', chunk } }]);
    expect(mgr.read('ui').chunks).toEqual([]);
    expect(byteLength).not.toHaveBeenCalled();
  });

  it('starts a program with an exact environment and keeps it across restart', () => {
    vi.stubEnv('CINDY_PRIVATE_TEST_TOKEN', 'host-only');
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    const program = { command: '/usr/bin/example', args: ['--version'] };
    const env = { PATH: '/usr/bin', EXPLICIT: 'allowed' };
    mgr.create({ id: 'p', cwd: '/tmp', owner, program, inheritEnv: false, env });
    expect(lastSpawn!.__command).toBe('/usr/bin/example');
    expect(lastSpawn!.__args).toEqual(['--version']);
    expect(lastSpawn!.__spawnEnv).toMatchObject({ PATH: '/usr/bin', EXPLICIT: 'allowed' });
    expect(lastSpawn!.__spawnEnv.CINDY_PRIVATE_TEST_TOKEN).toBeUndefined();
    program.args.push('--changed'); env.EXPLICIT = 'changed';
    lastSpawn!.__triggerExit({ exitCode: 0 });
    mgr.restart('p', owner);
    expect(lastSpawn!.__args).toEqual(['--version']);
    expect(lastSpawn!.__spawnEnv.EXPLICIT).toBe('allowed');
    expect(lastSpawn!.__spawnEnv.CINDY_PRIVATE_TEST_TOKEN).toBeUndefined();
  });

  it('retains non-consuming output and exit state across reattachment, with owner-scoped lists', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    const other = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 'p', cwd: '/tmp', owner, retainOutput: true });
    lastSpawn!.__triggerData('hello'); lastSpawn!.__triggerData('中文');
    const first = mgr.read('p');
    expect(first.chunks.map(chunk => chunk.data)).toEqual(['hello', '中文']);
    expect(mgr.read('p')).toEqual(first);
    expect(mgr.read('p', first.cursor, first.generation).chunks).toEqual([]);
    mgr.create({ id: 'p', cwd: '/ignored', owner: other });
    expect(mgr.list(owner)).toEqual([]);
    expect(mgr.list(other)).toMatchObject([{ id: 'p', cwd: '/tmp', status: 'running' }]);
    lastSpawn!.__triggerExit({ exitCode: 3 });
    expect(mgr.read('p', first.cursor, first.generation)).toMatchObject({ exit: { code: 3 }, chunks: [] });
    expect(mgr.list(other)).toMatchObject([{ id: 'p', status: 'exited' }]);
  });

  it('reports gaps for bounded output and resets a cursor from a previous process generation', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 'p', cwd: '/tmp', owner, retainOutput: true });
    const initial = mgr.read('p');
    for (let i = 0; i < 300; i++) lastSpawn!.__triggerData('界'.repeat(10000));
    const retained = mgr.read('p', 0, initial.generation);
    expect(retained.resetRequired).toBe(true);
    expect(retained.hasMore).toBe(true);
    expect(Buffer.byteLength(retained.chunks.map(chunk => chunk.data).join(''))).toBeLessThanOrEqual(65536);
    expect(mgr.read('p', retained.cursor, retained.generation).chunks[0]?.sequence).toBeGreaterThan(retained.cursor);
    lastSpawn!.__triggerExit({ exitCode: 0 });
    mgr.restart('p', owner); lastSpawn!.__triggerData('new');
    expect(mgr.read('p', retained.cursor, retained.generation)).toMatchObject({ resetRequired: true, chunks: [{ data: 'new' }] });
    expect(() => mgr.read('p', -1)).toThrow();
  });

  it('stops POSIX input while retaining output, then disposes all resources for its owner', async () => {
    const mgr = makeManager({ platform: 'linux' });
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 'p', cwd: '/tmp', owner, retainOutput: true });
    lastSpawn!.__triggerData('retained');
    mgr.write('p', 'queued'); mgr.stop('p'); await Promise.resolve();
    expect(lastSpawn!.__killed).toBe(true);
    expect(lastSpawn!.kill).toHaveBeenCalledWith('SIGKILL');
    expect(lastSpawn!.__writes).toEqual([]);
    expect(mgr.list(owner)).toMatchObject([{ id: 'p', status: 'stopping' }]);
    expect(mgr.read('p').chunks).toMatchObject([{ data: 'retained' }]);
    mgr.disposeOwner(owner);
    expect(mgr.list(owner)).toEqual([]);
    expect(lastSpawn!.__dataListenersDisposed).toBe(true);
  });
  it('stops Windows PTYs without passing an unsupported POSIX signal', () => {
    const mgr = makeManager({ platform: 'win32' });
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 'p', cwd: '/tmp', owner });
    mgr.stop('p');
    expect(lastSpawn!.kill).toHaveBeenCalledExactlyOnceWith();
  });
});

describe('HostTerminalService caller ownership', () => {
  const terminalCwd = realpathSync.native(tmpdir());
  function scope(key: string, current: () => boolean = () => true): HostTerminalScope {
    return { key, revision: 'r1', pluginId: key, defaultCwd: terminalCwd, environment: { PATH: '/usr/bin' },
      assertCurrent: () => { if (!current()) throw new Error('TERMINAL_SCOPE_CHANGED'); } };
  }
  function service() {
    return new HostTerminalService({ spawn: (command, args, options) => {
      const fake = makeFakePty({ command, args, cols: options.cols, rows: options.rows, env: options.env });
      lastSpawn = fake; allSpawns.push(fake); return fake;
    } });
  }
  it('rejects the eleventh concurrent start with capacity details and releases a slot only on exit', async () => {
    const host = service(), a = scope('quota');
    const results = await Promise.allSettled(Array.from({ length: 11 }, () => host.start(a, {})));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({
      reason: { message: 'TERMINAL_JOB_LIMIT', current: 10, limit: 10 },
    });
    expect(allSpawns).toHaveLength(10);
    expect(allSpawns.every(pty => !pty.__killed)).toBe(true);
    const first = host.list(a)[0];
    host.stop(a, first.id);
    await expect(host.start(a, {})).rejects.toMatchObject({ message: 'TERMINAL_JOB_LIMIT', current: 10, limit: 10 });
    allSpawns[0].__triggerExit({ exitCode: 0 });
    await expect(host.start(a, {})).resolves.toMatchObject({ status: 'running' });
    await expect(host.start(scope('other'), {})).resolves.toMatchObject({ status: 'running' });
    host.disposeScoped();
  });
  it('rejects restarting an exited job at capacity and keeps its record and output', async () => {
    const host = service(), a = scope('restart-quota');
    const program = { command: '/fixture/program', args: [] };
    const jobs: PtySnapshot[] = [];
    for (let i = 0; i < 10; i++) jobs.push(await host.start(a, { program }));
    allSpawns[0].__triggerData('kept');
    allSpawns[0].__triggerExit({ exitCode: 0 });
    await host.start(a, { program });
    const before = host.read(a, jobs[0].id);
    const records = host.list(a);
    expect(() => host.restart(a, jobs[0].id)).toThrow(
      expect.objectContaining({ message: 'TERMINAL_JOB_LIMIT', current: 10, limit: 10 }),
    );
    expect(host.list(a)).toEqual(records);
    expect(host.read(a, jobs[0].id)).toEqual(before);
    expect(allSpawns).toHaveLength(11);
    expect(() => host.restart(a, jobs[1].id)).toThrow(/still running/);
    expect(() => host.restart(a, 'missing')).toThrow('TERMINAL_NOT_FOUND');
    allSpawns[1].__triggerExit({ exitCode: 0 });
    expect(await host.restart(a, jobs[0].id)).toMatchObject({ id: jobs[0].id, status: 'running' });
    host.disposeScoped();
  });
  it('counts pending starts before restarting an exited job', async () => {
    const host = service(), a = scope('restart-pending');
    const program = { command: '/fixture/program', args: [] };
    const jobs: PtySnapshot[] = [];
    for (let i = 0; i < 10; i++) jobs.push(await host.start(a, { program }));
    allSpawns[0].__triggerExit({ exitCode: 0 });
    const pending = host.start(a, { program });
    expect(() => host.restart(a, jobs[0].id)).toThrow('TERMINAL_JOB_LIMIT');
    await expect(pending).resolves.toMatchObject({ status: 'running' });
    expect(allSpawns).toHaveLength(11);
    host.disposeScoped();
  });
  it('bounds live output at 256KiB and settled output at 16KiB without splitting Unicode', async () => {
    const host = service(), a = scope('output');
    const job = await host.start(a, {});
    lastSpawn!.__triggerData('界😀'.repeat(100000));
    const retained = () => {
      let cursor = 0, text = '', more = true;
      while (more) {
        const page = host.read(a, job.id, cursor, job.generation);
        text += page.chunks.map(chunk => chunk.data).join('');
        cursor = page.cursor; more = page.hasMore;
      }
      return text;
    };
    expect(Buffer.byteLength(retained())).toBeLessThanOrEqual(256 * 1024);
    lastSpawn!.__triggerExit({ exitCode: 0 });
    const tail = retained();
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(16 * 1024);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail).not.toContain('\uFFFD');
    host.disposeScoped();
  });
  it('evicts the oldest settlement at 101 records while retaining a live job and the most recent 100', async () => {
    const host = service(), a = scope('history');
    const live = await host.start(a, {}), livePty = lastSpawn!;
    const earlierStart = await host.start(a, {}), earlierPty = lastSpawn!;
    const firstFinished = await host.start(a, {});
    lastSpawn!.__triggerExit({ exitCode: 0 });
    earlierPty.__triggerExit({ exitCode: 0 });
    for (let i = 0; i < 99; i++) {
      await host.start(a, {});
      lastSpawn!.__triggerExit({ exitCode: 0 });
    }
    const jobs = host.list(a);
    expect(jobs).toHaveLength(101);
    expect(jobs.filter(job => job.status === 'exited')).toHaveLength(100);
    expect(jobs.map(job => job.id)).toContain(earlierStart.id);
    expect(jobs.map(job => job.id)).toContain(live.id);
    expect(() => host.read(a, firstFinished.id)).toThrow('TERMINAL_NOT_FOUND');
    expect(livePty.__killed).toBe(false);
    host.disposePlugin('history');
    expect(host.list(a)).toEqual([]);
    expect(livePty.__killed).toBe(true);
    expect(allSpawns.every(pty => pty.__dataListenersDisposed && pty.__exitListenersDisposed)).toBe(true);
    await expect(host.start(a, {})).resolves.toMatchObject({ status: 'running' });
    host.disposeScoped();
  });
  it('cancels pending starts on plugin disposal without spawning or keeping their capacity', async () => {
    const host = service(), a = scope('pending');
    const pending = host.start(a, {});
    host.disposePlugin('pending');
    await expect(pending).rejects.toThrow('TERMINAL_SCOPE_CHANGED');
    expect(allSpawns).toHaveLength(0);
    await expect(host.start(a, {})).resolves.toMatchObject({ status: 'running' });
    host.disposeScoped();
  });
  it('keeps one process across readers and rejects another caller before revealing output or writing', async () => {
    const host = service(), a = scope('a'), b = scope('b');
    const started = await host.start(a, { program: { command: '/usr/bin/example', args: [] } });
    lastSpawn!.__triggerData('private output');
    expect(host.list(a)).toMatchObject([{ id: started.id }]);
    expect(host.list(b)).toEqual([]);
    expect(() => host.read(b, started.id)).toThrow('TERMINAL_NOT_FOUND');
    expect(() => host.write(b, started.id, 'input')).toThrow('TERMINAL_NOT_FOUND');
    const output = host.read(a, started.id);
    expect(host.read({ ...a }, started.id)).toEqual(output);
    expect(allSpawns).toHaveLength(1);
    host.disposeScoped(); expect(lastSpawn!.__killed).toBe(true);
  });
  it('cleans only the invalidated plugin and rejects stale authority before starting', async () => {
    const host = service();
    let current = true;
    const a = scope('a', () => current), b = scope('b');
    const started = await host.start(a, {}), first = lastSpawn!;
    await host.start(b, {}); const second = lastSpawn!;
    current = false;
    expect(() => host.read(a, started.id)).toThrow('TERMINAL_SCOPE_CHANGED');
    host.disposePlugin('a');
    expect(first.__killed).toBe(true); expect(second.__killed).toBe(false);
    await expect(host.start(a, {})).rejects.toThrow('TERMINAL_SCOPE_CHANGED');
    expect(allSpawns).toHaveLength(2);
    host.disposeScoped();
  });
  it('retains stopped output and refuses to forget a running job', async () => {
    const host = service(), a = scope('a');
    const started = await host.start(a, {});
    expect(() => host.forget(a, started.id)).toThrow('TERMINAL_STILL_RUNNING');
    host.stop(a, started.id); lastSpawn!.__triggerExit({ exitCode: 1 });
    expect(host.list(a)).toMatchObject([{ id: started.id, status: 'exited' }]);
    host.forget(a, started.id); expect(host.list(a)).toEqual([]);
    host.disposeScoped();
  });
  it('does not let a stale installation scope dispose jobs from its replacement', async () => {
    const host = service();
    let version = 1;
    const old = scope('same', () => version === 1);
    await host.start(old, {}); const previous = lastSpawn!;
    version = 2;
    const fresh = { ...scope('same', () => version === 2), revision: 'r2' };
    const started = await host.start(fresh, {}); const replacement = lastSpawn!;
    expect(previous.__killed).toBe(true);
    expect(() => host.read(old, started.id)).toThrow('TERMINAL_SCOPE_CHANGED');
    expect(replacement.__killed).toBe(false);
    expect(host.list(fresh)).toMatchObject([{ id: started.id }]);
    host.disposeScoped();
  });
  it('requires gateway-attested plugin identity and keeps reconnected clients on the same installation jobs', async () => {
    const host = service();
    const caller = { kind: 'plugin' as const, pluginId: 'p', dataOwnerId: 'owner', ownerGeneration: 1 };
    const ghost: InstalledGhost = { enabled: true, dir: '/fixture/p', approval: { state: 'approved', revision: 'r1' },
      manifest: { schemaVersion: 3, id: 'p', name: 'Plugin P', version: '1.0.0', kind: 'chip', entry: 'main.js',
        agent: { hostTools: ['terminal'] } } };
    let attested = false;
    const call = createTerminalToolExecutor({ service: host, owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), pending: () => false,
      getGhost: () => ghost, getSession: () => undefined, pluginDirectory: () => terminalCwd,
      pluginCall: () => attested ? { caller, server: 'cindy_helper', tool: 'terminal_start', argsJson: '{}', assertCurrent() {} } : undefined });
    const context = { agentKind: 'codex', workingDir: '', hostCaller: caller };
    await expect(call.call(context, 'terminal_start', {})).rejects.toThrow('PERMISSION_DENIED');
    expect(allSpawns).toHaveLength(0);
    attested = true;
    const result = await call.call(context, 'terminal_start', { cwd: terminalCwd });
    expect(result).toMatchObject({ scope: 'local', job: { id: expect.any(String) } });
    const resumed = await call.call({ ...context }, 'terminal_list', {});
    expect(resumed.jobs).toMatchObject([{ id: (result.job as { id: string }).id }]);
    ghost.manifest.agent!.hostTools = [];
    await expect(call.call(context, 'terminal_list', {})).rejects.toThrow('TERMINAL_SCOPE_CHANGED');
    host.disposeScoped();
  });
  it('binds ordinary tasks to the live Session instance and refuses local execution for SSH contexts', async () => {
    const host = service();
    const listeners = new Set<(status: string) => void>();
    const session = { instanceId: 'live', workDir: terminalCwd,
      onStatusChange: (listener: (status: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const call = createTerminalToolExecutor({ service: host, owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }), pending: () => false,
      getGhost: () => null, getSession: () => session, pluginDirectory: () => terminalCwd, pluginCall: () => undefined });
    await expect(call.call({ agentKind: 'codex', workingDir: terminalCwd, sessionId: 's', sessionInstanceId: 'old' }, 'terminal_start', {})).rejects.toThrow('SESSION_REQUIRED');
    await expect(call.call({ agentKind: 'pi', workingDir: '/remote', sessionId: 's', remoteHostId: 'ssh' }, 'terminal_start', {})).rejects.toThrow('REMOTE_TERMINAL_UNSUPPORTED');
    expect(allSpawns).toHaveLength(0);
    expect(await call.call({ agentKind: 'codex', workingDir: '/ignored', sessionId: 's' }, 'terminal_start', {})).toMatchObject({ job: { cwd: terminalCwd } });
    for (const listener of listeners) listener('active');
    expect(lastSpawn!.__killed).toBe(false);
    for (const listener of listeners) listener('closed');
    expect(lastSpawn!.__killed).toBe(true);
    expect(listeners.size).toBe(0);
    host.disposeScoped();
  });
});

describe('PtyManager.write batching', () => {
  it('连续多次 write → 一次 pty.write（同 microtask 合并）', async () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });

    mgr.write('t1', 'a');
    mgr.write('t1', 'b');
    mgr.write('t1', 'c');
    expect(lastSpawn!.__writes).toEqual([]);
    await Promise.resolve();
    expect(lastSpawn!.__writes).toEqual(['abc']);
  });

  it('两轮 microtask 之间的 write 各自 flush', async () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });

    mgr.write('t1', 'x');
    await Promise.resolve();
    mgr.write('t1', 'y');
    await Promise.resolve();
    expect(lastSpawn!.__writes).toEqual(['x', 'y']);
  });

  it('未知 id write 静默忽略', async () => {
    const mgr = makeManager();
    mgr.write('nope', 'data');
    await Promise.resolve();
    expect(allSpawns).toHaveLength(0);
  });

  it('exit 之后 write 静默忽略', async () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    lastSpawn!.__triggerExit({ exitCode: 0 });
    mgr.write('t1', 'late');
    await Promise.resolve();
    expect(lastSpawn!.__writes).toEqual([]);
  });
});

describe('PtyManager.resize', () => {
  it('合法值转发到 pty.resize', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner });
    mgr.resize('t1', 120, 40);
    expect(lastSpawn!.__resizes).toEqual([{ cols: 120, rows: 40 }]);
  });

  it('同尺寸短路', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner });
    mgr.resize('t1', 80, 24);
    expect(lastSpawn!.__resizes).toEqual([]);
  });

  it('非法值忽略', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    mgr.resize('t1', 0, 24);
    mgr.resize('t1', NaN, 40);
    mgr.resize('t1', 100, -1);
    expect(lastSpawn!.__resizes).toEqual([]);
  });

  it('停止后、进程退出前 resize 忽略', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', cols: 80, rows: 24, owner });
    mgr.stop('t1');
    expect(lastSpawn!.__killed).toBe(true);
    mgr.resize('t1', 100, 30);
    expect(lastSpawn!.__resizes).toEqual([]);
  });

  it('exit 后 resize 忽略', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    lastSpawn!.__triggerExit({ exitCode: 0 });
    mgr.resize('t1', 100, 30);
    expect(lastSpawn!.__resizes).toEqual([]);
  });
});

describe('PtyManager.dispose', () => {
  it('未 exit 时 kill + 解订阅 + 移出 Map', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    mgr.dispose('t1');
    expect(lastSpawn!.__killed).toBe(true);
    expect(lastSpawn!.__dataListenersDisposed).toBe(true);
    expect(lastSpawn!.__exitListenersDisposed).toBe(true);
    expect(mgr.has('t1')).toBe(false);
  });

  it('已 exit 时不再 kill (POSIX)', () => {
    const mgr = makeManager({ platform: 'darwin' });
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    lastSpawn!.__triggerExit({ exitCode: 0 });
    mgr.dispose('t1');
    expect(lastSpawn!.__killed).toBe(false);
    expect(mgr.has('t1')).toBe(false);
  });

  it.each(['stop', 'dispose'] as const)('Windows %s before readiness runs kill before releasing the input pipe', action => {
    const events: string[] = [];
    const inDestroy = vi.fn(() => { events.push('input destroyed'); });
    const outDestroy = vi.fn();
    const workerDispose = vi.fn();
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _isReady: false,
      _deferreds: [] as Array<{ run: () => void }>,
      _agent: {
        _useConpty: true,
        _useConptyDll: true,
        inSocket: { destroy: inDestroy },
        outSocket: { destroy: outDestroy },
        _conoutSocketWorker: { dispose: workerDispose },
      },
    });
    vi.mocked(pty.kill).mockImplementation(() => {
      const run = () => { events.push('native kill'); };
      if (pty._isReady) run();
      else pty._deferreds.push({ run });
    });
    const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit: vi.fn() } });
    manager.create({ id: 'early', owner: makeFakeWebContents(), cwd: tmpdir() });
    expect(pty._isReady).toBe(false);
    manager[action]('early');
    expect(pty._deferreds).toHaveLength(0);
    pty.__triggerExit({ exitCode: 1 });
    manager.dispose('early');
    expect(events).toEqual(['native kill', 'input destroyed']);
    expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(workerDispose).toHaveBeenCalledTimes(1);
  });

  it('Windows dispose that waits for the exit still releases ConPTY and counts the PTY until it exits', () => {
    const outDestroy = vi.fn();
    const workerDispose = vi.fn();
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _agent: {
        _useConpty: true,
        _useConptyDll: true,
        inSocket: { destroy: vi.fn() },
        outSocket: { destroy: outDestroy },
        _conoutSocketWorker: { dispose: workerDispose },
      },
    });
    const manager = new PtyManager({
      platform: 'win32', observeDisposedExit: true, spawn: () => pty,
      sink: { emitData: vi.fn(), emitExit: vi.fn() },
    });
    manager.create({ id: 'observed', owner: makeFakeWebContents(), cwd: tmpdir() });
    expect(manager.unexitedCount()).toBe(1);
    manager.dispose('observed');
    expect(pty.kill).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(workerDispose).toHaveBeenCalledTimes(1);
    expect(manager.unexitedCount()).toBe(1);
    pty.__triggerExit({ exitCode: 1 });
    expect(manager.unexitedCount()).toBe(0);
  });

  it('未知 id dispose 是 no-op', () => {
    const mgr = makeManager();
    expect(() => mgr.dispose('nope')).not.toThrow();
  });
});

describe('PtyManager.restart', () => {
  it('exit 后 restart → 新 PTY 接管同 id', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', cols: 100, rows: 30, shellPref: 'bash', owner });
    const oldPty = lastSpawn!;
    lastSpawn!.__triggerExit({ exitCode: 1 });

    const result = mgr.restart('t1', owner);

    expect(allSpawns).toHaveLength(2);
    expect(lastSpawn).not.toBe(oldPty);
    expect(lastSpawn!.cols).toBe(100);
    expect(lastSpawn!.rows).toBe(30);
    expect(result.pid).toBe(12345);
    expect(mgr.has('t1')).toBe(true);
    expect(mgr.__debugListSessions()[0]?.shellPref).toBe('bash');
  });

  it('仍在运行的 session restart 抛错', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    expect(() => mgr.restart('t1', owner)).toThrow(/still running/);
  });

  it('不存在的 id restart 抛错', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    expect(() => mgr.restart('nope', owner)).toThrow(/not found/);
  });
});

describe('PtyManager.spawn env scrubbing', () => {
  const STRIPPED_KEYS = [
    'TERMINFO',
    'TERMINFO_DIRS',
    'TERM_PROGRAM',
    'TERM_PROGRAM_VERSION',
    'TERM_SESSION_ID',
    'LC_TERMINAL',
    'LC_TERMINAL_VERSION',
    'ITERM_PROFILE',
    'ITERM_SESSION_ID',
    'ITERM_SHELL_INTEGRATION_INSTALLED',
    'VSCODE_INJECTION',
    'VSCODE_PID',
    'VSCODE_GIT_IPC_HANDLE',
    'VSCODE_GIT_ASKPASS_NODE',
    'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
    'VSCODE_GIT_ASKPASS_MAIN',
    'VSCODE_IPC_HOOK_CLI',
    'VSCODE_NLS_CONFIG',
    'VSCODE_CWD',
    'GIT_ASKPASS',
  ];

  it('父进程的 terminal app / shell integration 标记必须被剥掉', () => {
    for (const k of STRIPPED_KEYS) process.env[k] = `mock-${k}`;
    vi.stubEnv('PATH', '/usr/bin:/bin');

    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });

    for (const k of STRIPPED_KEYS) {
      expect(lastSpawn!.__spawnEnv[k], `${k} should be stripped`).toBeUndefined();
    }
  });

  it('TERM 一定被设为 xterm-256color(覆盖父进程旧值)', () => {
    process.env.TERM = 'screen-256color';
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    expect(lastSpawn!.__spawnEnv.TERM).toBe('xterm-256color');
  });

  it('其它无关 env(PATH / HOME / 用户自定义)透传', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin:/custom');
    process.env.HOME = '/Users/test';
    process.env.MY_CUSTOM_VAR = 'value';
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({ id: 't1', cwd: '/tmp', owner });
    expect(lastSpawn!.__spawnEnv.PATH).toBe('/usr/bin:/bin:/custom');
    expect(lastSpawn!.__spawnEnv.HOME).toBe('/Users/test');
    expect(lastSpawn!.__spawnEnv.MY_CUSTOM_VAR).toBe('value');
  });

  it('opts.env 可以塞回某个被剥的变量(显式覆盖)', () => {
    process.env.TERM_PROGRAM = 'Apple_Terminal';
    const mgr = makeManager();
    const owner = makeFakeWebContents() as unknown as WebContents;
    mgr.create({
      id: 't1',
      cwd: '/tmp',
      owner,
      env: { TERM_PROGRAM: 'xdt-maker' },
    });
    expect(lastSpawn!.__spawnEnv.TERM_PROGRAM).toBeUndefined();
  });

  it('macOS 继承到空/C locale 时为 PTY 补 UTF-8 字符 locale', () => {
    const original = {
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      LC_CTYPE: process.env.LC_CTYPE,
    };
    try {
      process.env.LANG = '';
      process.env.LC_ALL = '';
      process.env.LC_CTYPE = 'C';

      const mgr = makeManager({ platform: 'darwin' });
      const owner = makeFakeWebContents() as unknown as WebContents;
      mgr.create({ id: 't1', cwd: '/tmp', owner });

      expect(lastSpawn!.__spawnEnv.LC_CTYPE).toBe('UTF-8');
      expect(lastSpawn!.__spawnEnv.LC_ALL).toBe('');

      delete process.env.LC_CTYPE;
      process.env.LANG = 'C';
      mgr.create({ id: 't2', cwd: '/tmp', owner });
      expect(lastSpawn!.__spawnEnv.LC_CTYPE).toBe('UTF-8');
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('调用方显式传入的 locale 在平台兜底之后生效', () => {
    const original = {
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      LC_CTYPE: process.env.LC_CTYPE,
    };
    try {
      process.env.LANG = '';
      process.env.LC_ALL = '';
      process.env.LC_CTYPE = 'C';

      const mgr = makeManager({ platform: 'darwin' });
      const owner = makeFakeWebContents() as unknown as WebContents;
      mgr.create({
        id: 't1',
        cwd: '/tmp',
        owner,
        env: { LC_CTYPE: 'ja_JP.UTF-8' },
      });

      expect(lastSpawn!.__spawnEnv.LC_CTYPE).toBe('ja_JP.UTF-8');
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('不覆盖用户显式设置的 LC_ALL 或非 C/POSIX 字符 locale', () => {
    const original = {
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      LC_CTYPE: process.env.LC_CTYPE,
    };
    try {
      process.env.LANG = '';
      process.env.LC_ALL = 'C';
      process.env.LC_CTYPE = 'C';

      const mgr = makeManager({ platform: 'darwin' });
      const owner = makeFakeWebContents() as unknown as WebContents;
      mgr.create({ id: 't1', cwd: '/tmp', owner });
      expect(lastSpawn!.__spawnEnv.LC_ALL).toBe('C');
      expect(lastSpawn!.__spawnEnv.LC_CTYPE).toBe('C');

      process.env.LC_ALL = '';
      process.env.LC_CTYPE = 'en_US.UTF-8';
      mgr.create({ id: 't2', cwd: '/tmp', owner });
      expect(lastSpawn!.__spawnEnv.LC_CTYPE).toBe('en_US.UTF-8');
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('Windows 不改变 C locale', () => {
    const original = {
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      LC_CTYPE: process.env.LC_CTYPE,
    };
    try {
      process.env.LANG = '';
      process.env.LC_ALL = '';
      process.env.LC_CTYPE = 'C';

      const mgr = makeManager({ platform: 'win32' });
      const owner = makeFakeWebContents() as unknown as WebContents;
      mgr.create({ id: 't1', cwd: '/tmp', owner });

      expect(lastSpawn!.__spawnEnv.LC_CTYPE).toBe('C');
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('terminal resources after shell exit', () => {
  it.each(['win32', 'darwin', 'linux'] as const)('enables useConptyDll only on win32 (%s)', platform => {
    let capturedOptions: Record<string, unknown> | undefined;
    const manager = new PtyManager({
      platform,
      spawn: (command, args, options) => {
        capturedOptions = options as unknown as Record<string, unknown>;
        return makeFakePty({ command, args, cols: options.cols, rows: options.rows });
      },
      sink: { emitData: vi.fn(), emitExit: vi.fn() },
    });
    const owner = makeFakeWebContents();
    manager.create({ id: 'term', owner, cwd: tmpdir() });
    expect(capturedOptions?.useConptyDll).toBe(platform === 'win32' ? true : undefined);
  });

  it.each([
    ['win32', true],
    ['win32', false],
    ['darwin', true],
    ['linux', false],
  ] as const)('retains output and releases ConPTY resources once on %s (useConptyDll=%s)', (platform, useConptyDll) => {
    const dispose = vi.fn();
    const terminate = vi.fn(() => Promise.resolve(0));
    const inDestroy = vi.fn();
    const outDestroy = vi.fn();
    const onReadyListeners = [() => {}];
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _agent: {
        _useConpty: true,
        _useConptyDll: useConptyDll,
        inSocket: { destroy: inDestroy },
        outSocket: { destroy: outDestroy },
        _conoutSocketWorker: {
          dispose,
          _onReady: { _listeners: onReadyListeners },
          _worker: { terminate },
        },
      },
    });
    const manager = new PtyManager({ platform, spawn: () => pty, sink: { emitData: vi.fn(), emitExit: vi.fn() } });
    const owner = makeFakeWebContents();
    manager.create({ id: 'term', owner, cwd: tmpdir(), retainOutput: true });
    pty.__triggerData('final output');
    pty.__triggerExit({ exitCode: 0 });
    expect(manager.read('term').chunks[0]?.data).toBe('final output');
    const expectedCalls = platform === 'win32' ? 1 : 0;
    expect(dispose).toHaveBeenCalledTimes(expectedCalls);
    expect(terminate).toHaveBeenCalledTimes(expectedCalls);
    expect(inDestroy).toHaveBeenCalledTimes(expectedCalls);
    expect(outDestroy).toHaveBeenCalledTimes(expectedCalls);
    expect(onReadyListeners).toHaveLength(platform === 'win32' ? 0 : 1);
    pty.__triggerExit({ exitCode: 0 });
    manager.dispose('term');
    expect(dispose).toHaveBeenCalledTimes(expectedCalls);
    expect(terminate).toHaveBeenCalledTimes(expectedCalls);
    expect(inDestroy).toHaveBeenCalledTimes(expectedCalls);
    expect(outDestroy).toHaveBeenCalledTimes(expectedCalls);
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it.each([true, false])('kills and releases pre-ready Windows ConPTY on early dispose (useConptyDll=%s)', (useConptyDll) => {
    const dispose = vi.fn();
    const terminate = vi.fn(() => Promise.resolve(0));
    const inDestroy = vi.fn();
    const outDestroy = vi.fn();
    const outOn = vi.fn();
    const onReadyListeners = [() => {}];
    const deferreds = [{ run: vi.fn() }];
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _isReady: false,
      _deferreds: deferreds,
      _agent: {
        _useConpty: true,
        _useConptyDll: useConptyDll,
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 0,
          on: outOn,
          once: vi.fn(),
        },
        _conoutSocketWorker: {
          dispose,
          _onReady: { _listeners: onReadyListeners },
          _worker: { terminate },
        },
      },
    });
    const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit: vi.fn() } });
    const owner = makeFakeWebContents();
    manager.create({ id: 'early', owner, cwd: tmpdir() });
    manager.dispose('early');

    expect(pty._isReady).toBe(true);
    expect(deferreds).toHaveLength(0);
    expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
    expect(outOn).toHaveBeenCalledWith('error', expect.any(Function));
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(onReadyListeners).toHaveLength(0);

    pty.__triggerExit({ exitCode: 1 });
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('unblocks pre-ready stop and releases resources cleanly when ready_datapipe arrives', async () => {
    const dispose = vi.fn();
    const terminate = vi.fn(() => Promise.resolve(0));
    const inDestroy = vi.fn();
    let readyDatapipeHandler: (() => void) | undefined;
    const outDestroy = vi.fn(() => {
      pty.__triggerExit({ exitCode: 1 });
    });
    const deferreds = [{ run: vi.fn() }];
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _isReady: false,
      _deferreds: deferreds,
      _agent: {
        _useConpty: true,
        _useConptyDll: true,
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 0,
          on: vi.fn(),
          once: vi.fn((event: string, listener: () => void) => {
            if (event === 'ready_datapipe') readyDatapipeHandler = listener;
          }),
        },
        _conoutSocketWorker: {
          dispose,
          _worker: { terminate },
        },
      },
    });
    const emitExit = vi.fn();
    const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
    const owner = makeFakeWebContents();
    manager.create({ id: 'pre-stop', owner, cwd: tmpdir() });

    manager.stop('pre-stop');
    expect(pty._isReady).toBe(true);
    expect(deferreds).toHaveLength(0);
    expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
    expect(outDestroy).not.toHaveBeenCalled();

    readyDatapipeHandler?.();
    await Promise.resolve();

    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(emitExit).toHaveBeenCalledTimes(1);

    manager.dispose('pre-stop');
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it('releases Windows ConPTY resources when dispose follows stop before exit fires', () => {
    const dispose = vi.fn();
    const terminate = vi.fn(() => Promise.resolve(0));
    const inDestroy = vi.fn();
    const outDestroy = vi.fn();
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _isReady: true,
      _agent: {
        _useConpty: true,
        _useConptyDll: true,
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 1,
          on: vi.fn(),
          once: vi.fn(),
        },
        _conoutSocketWorker: {
          dispose,
          _worker: { terminate },
        },
      },
    });
    const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit: vi.fn() } });
    const owner = makeFakeWebContents();
    manager.create({ id: 'stop-then-dispose', owner, cwd: tmpdir() });

    manager.stop('stop-then-dispose');
    expect(pty.kill).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);

    manager.dispose('stop-then-dispose');
    expect(pty.kill).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('waits for native process exit before closing outSocket on Windows dispose', async () => {
    const dispose = vi.fn();
    const terminate = vi.fn(() => Promise.resolve(0));
    const inDestroy = vi.fn();
    const outOn = vi.fn();
    let capturedExitCode: number | undefined;
    const outDestroy = vi.fn(() => {
      pty.__triggerExit({ exitCode: pty._agent.exitCode ?? 0 });
    });
    const agent = {
      _useConpty: true,
      _useConptyDll: true,
      exitCode: undefined as number | undefined,
      _$onProcessExit(code: number) {
        this.exitCode = code;
      },
      inSocket: { destroy: inDestroy },
      outSocket: {
        destroy: outDestroy,
        listenerCount: () => 1,
        on: outOn,
        once: vi.fn(),
      },
      _conoutSocketWorker: {
        dispose,
        _worker: { terminate, once: vi.fn() },
      },
    };
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _isReady: true,
      _agent: agent,
    });
    pty.onExit(({ exitCode }) => {
      capturedExitCode = exitCode;
    });
    const emitExit = vi.fn();
    const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
    const owner = makeFakeWebContents();
    manager.create({ id: 'native-dispose', owner, cwd: tmpdir() });

    expect(outOn).toHaveBeenCalledTimes(1);
    expect(outOn).toHaveBeenCalledWith('error', expect.any(Function));

    manager.dispose('native-dispose');
    expect(pty.kill).toHaveBeenCalledTimes(1);
    expect(outDestroy).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();

    agent._$onProcessExit(1);
    await Promise.resolve();

    expect(outOn).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(capturedExitCode).toBe(1);
    expect(emitExit).not.toHaveBeenCalled();
  });

  it('emits exit and releases resources if conout worker stops before ready_datapipe on pre-ready stop', async () => {
    const dispose = vi.fn();
    const terminate = vi.fn(() => Promise.resolve(0));
    const inDestroy = vi.fn();
    const outDestroy = vi.fn();
    const onReadyListeners = [() => {}];
    const workerListeners = new Map<string, () => void>();
    const agent = {
      _useConpty: true,
      _useConptyDll: true,
      exitCode: undefined as number | undefined,
      _$onProcessExit(code: number) {
        this.exitCode = code;
      },
      inSocket: { destroy: inDestroy },
      outSocket: {
        destroy: outDestroy,
        listenerCount: () => 0,
        on: vi.fn(),
        once: vi.fn(),
      },
      _conoutSocketWorker: {
        dispose,
        _onReady: { _listeners: onReadyListeners },
        _worker: {
          terminate,
          once: vi.fn((event: string, listener: () => void) => {
            workerListeners.set(event, listener);
          }),
        },
      },
    };
    const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
      _isReady: false,
      _deferreds: [{ run: vi.fn() }],
      _agent: agent,
      emit(event: string, exitCode?: number) {
        if (event === 'exit') pty.__triggerExit({ exitCode: exitCode ?? 1 });
        return true;
      },
    });
    const emitExit = vi.fn();
    const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
    const owner = makeFakeWebContents();
    manager.create({ id: 'worker-stop', owner, cwd: tmpdir() });

    manager.stop('worker-stop');
    workerListeners.get('error')?.();
    expect(emitExit).not.toHaveBeenCalled();

    agent._$onProcessExit(1);
    await Promise.resolve();

    expect(onReadyListeners).toHaveLength(0);
    expect(inDestroy).toHaveBeenCalledTimes(1);
    expect(outDestroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(emitExit).toHaveBeenCalledTimes(1);
  });

  it('keeps Windows ConPTY lifecycle hooks active for node-pty agents without the removed _useConpty flag', async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn();
      const terminate = vi.fn(() => Promise.resolve(0));
      const inDestroy = vi.fn();
      const outDestroy = vi.fn();
      const deferredRun = vi.fn();
      const agent = {
        _useConptyDll: true,
        _innerPid: 4321,
        _connectionTimeout: setTimeout(() => {}, 60_000),
        exitCode: undefined as number | undefined,
        _$onProcessExit(code: number) {
          this.exitCode = code;
        },
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 0,
          on: vi.fn(),
          once: vi.fn(),
        },
        _conoutSocketWorker: {
          dispose,
          _worker: { terminate, once: vi.fn() },
        },
      };
      const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
        _isReady: false,
        _deferreds: [{ run: deferredRun }],
        _agent: agent,
        emit(event: string, exitCode?: number) {
          if (event === 'exit') pty.__triggerExit({ exitCode: exitCode ?? 1 });
          return true;
        },
      });
      const emitExit = vi.fn();
      const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
      const owner = makeFakeWebContents();
      manager.create({ id: 'conpty-1.2', owner, cwd: tmpdir() });

      manager.stop('conpty-1.2');
      expect(pty._isReady).toBe(true);
      expect(pty._deferreds).toHaveLength(0);
      expect(deferredRun).not.toHaveBeenCalled();
      expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
      expect(emitExit).not.toHaveBeenCalled();

      agent._$onProcessExit(1);
      expect(emitExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);

      expect(inDestroy).toHaveBeenCalledTimes(1);
      expect(outDestroy).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(emitExit).toHaveBeenCalledTimes(1);
      expect(agent._connectionTimeout).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);

      manager.dispose('conpty-1.2');
      expect(emitExit).toHaveBeenCalledTimes(1);
      expect(inDestroy).toHaveBeenCalledTimes(1);
      expect(outDestroy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['stop', 1],
    ['dispose', 0],
  ] as const)('defers Windows ConPTY kill until the deferred connection starts the process (%s)', async (action, expectedSinkExits) => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn();
      const terminate = vi.fn(() => Promise.resolve(0));
      const inDestroy = vi.fn();
      const deferredRun = vi.fn();
      let readyDatapipeHandler: (() => void) | undefined;
      const outDestroy = vi.fn(() => {
        pty.__triggerExit({ exitCode: agent.exitCode ?? 0 });
      });
      const agent = {
        _useConptyDll: true,
        _innerPid: 0,
        _connectionTimeout: setTimeout(() => {}, 60_000),
        exitCode: undefined as number | undefined,
        _$onProcessExit(code: number) {
          this.exitCode = code;
        },
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 0,
          on: vi.fn(),
          once: vi.fn((event: string, listener: () => void) => {
            if (event === 'ready_datapipe') readyDatapipeHandler = listener;
          }),
        },
        _conoutSocketWorker: {
          dispose,
          _worker: { terminate, once: vi.fn() },
        },
      };
      const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
        _isReady: false,
        _deferreds: [{ run: deferredRun }],
        _agent: agent,
        emit(event: string, exitCode?: number) {
          if (event === 'exit') pty.__triggerExit({ exitCode: exitCode ?? 0 });
          return true;
        },
      });
      const emitExit = vi.fn();
      const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
      const owner = makeFakeWebContents();
      manager.create({ id: 'deferred-connect', owner, cwd: tmpdir() });

      if (action === 'stop') manager.stop('deferred-connect');
      else manager.dispose('deferred-connect');
      expect(pty._isReady).toBe(true);
      expect(pty._deferreds).toHaveLength(0);
      expect(deferredRun).not.toHaveBeenCalled();
      expect(pty.kill).not.toHaveBeenCalled();
      expect(emitExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(250);
      expect(pty.kill).not.toHaveBeenCalled();
      expect(emitExit).not.toHaveBeenCalled();
      expect(inDestroy).not.toHaveBeenCalled();
      expect(outDestroy).not.toHaveBeenCalled();

      agent._innerPid = 4321;
      readyDatapipeHandler?.();
      expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
      expect(emitExit).not.toHaveBeenCalled();

      agent._$onProcessExit(1);
      await Promise.resolve();
      await Promise.resolve();

      expect(inDestroy).toHaveBeenCalledTimes(1);
      expect(outDestroy).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(emitExit).toHaveBeenCalledTimes(expectedSinkExits);
      expect(agent._connectionTimeout).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);

      manager.dispose('deferred-connect');
      expect(emitExit).toHaveBeenCalledTimes(expectedSinkExits);
      expect(pty.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to releasing a deferred-connect ConPTY when the connection never becomes ready', async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn();
      const terminate = vi.fn(() => Promise.resolve(0));
      const inDestroy = vi.fn();
      const outDestroy = vi.fn();
      const deferredRun = vi.fn();
      const agent = {
        _useConptyDll: true,
        _innerPid: 0,
        _connectionTimeout: setTimeout(() => {}, 60_000),
        exitCode: undefined as number | undefined,
        _$onProcessExit(code: number) {
          this.exitCode = code;
        },
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 0,
          on: vi.fn(),
          once: vi.fn(),
        },
        _conoutSocketWorker: {
          dispose,
          _worker: { terminate, once: vi.fn() },
        },
      };
      const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
        _isReady: false,
        _deferreds: [{ run: deferredRun }],
        _agent: agent,
        emit(event: string, exitCode?: number) {
          if (event === 'exit') pty.__triggerExit({ exitCode: exitCode ?? 0 });
          return true;
        },
      });
      const emitExit = vi.fn();
      const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
      const owner = makeFakeWebContents();
      manager.create({ id: 'stalled-connect', owner, cwd: tmpdir() });

      manager.stop('stalled-connect');
      expect(pty.kill).not.toHaveBeenCalled();
      expect(emitExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1999);
      expect(pty.kill).not.toHaveBeenCalled();
      expect(emitExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
      expect(inDestroy).toHaveBeenCalledTimes(1);
      expect(outDestroy).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(emitExit).toHaveBeenCalledTimes(1);
      expect(agent._connectionTimeout).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to releasing resources and emitting exit when ready_datapipe never arrives after process exit', async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn();
      const terminate = vi.fn(() => Promise.resolve(0));
      const inDestroy = vi.fn();
      const outDestroy = vi.fn();
      const agent = {
        _useConpty: true,
        _useConptyDll: true,
        exitCode: undefined as number | undefined,
        _$onProcessExit(code: number) {
          this.exitCode = code;
        },
        inSocket: { destroy: inDestroy },
        outSocket: {
          destroy: outDestroy,
          listenerCount: () => 0,
          on: vi.fn(),
          once: vi.fn(),
        },
        _conoutSocketWorker: {
          dispose,
          _worker: { terminate, once: vi.fn() },
        },
      };
      const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
        _isReady: false,
        _deferreds: [],
        _agent: agent,
        emit(event: string, exitCode?: number) {
          if (event === 'exit') pty.__triggerExit({ exitCode: exitCode ?? 1 });
          return true;
        },
      });
      const emitExit = vi.fn();
      const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData: vi.fn(), emitExit } });
      const owner = makeFakeWebContents();
      manager.create({ id: 'fallback-stop', owner, cwd: tmpdir() });

      manager.stop('fallback-stop');
      agent._$onProcessExit(1);
      expect(emitExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(250);

      expect(inDestroy).toHaveBeenCalledTimes(1);
      expect(outDestroy).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(emitExit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('drains final output after natural ConPTY exit within a fixed deadline (continuous output: %s)', async (continuousOutput) => {
    vi.useFakeTimers();
    try {
      const outSocket = {
        destroyed: false,
        destroy: vi.fn(() => { outSocket.destroyed = true; }),
        listenerCount: (event: string) => event === 'close' ? 1 : 0,
        on: vi.fn(),
      };
      const agent = {
        _useConpty: true,
        _useConptyDll: true,
        exitCode: undefined as number | undefined,
        _$onProcessExit(code: number) {
          this.exitCode = code;
        },
        outSocket,
      };
      const pty = Object.assign(makeFakePty({ command: 'shell', args: [] }), {
        _agent: agent,
        emit(event: string, exitCode?: number) {
          if (event === 'exit') pty.__triggerExit({ exitCode: exitCode ?? 1 });
          return true;
        },
      });
      const emitData = vi.fn();
      const emitExit = vi.fn();
      const manager = new PtyManager({ platform: 'win32', spawn: () => pty, sink: { emitData, emitExit } });
      const owner = makeFakeWebContents();
      manager.create({ id: 'drain', owner, cwd: tmpdir() });

      agent._$onProcessExit(7);
      const outputCount = continuousOutput ? 3 : 1;
      for (let index = 0; index < outputCount; index++) {
        await vi.advanceTimersByTimeAsync(750);
        pty.__triggerData('final output');
      }
      await vi.advanceTimersByTimeAsync(continuousOutput ? 749 : 999);
      expect(emitExit).not.toHaveBeenCalled();
      expect(emitData).toHaveBeenCalledTimes(outputCount);
      expect(emitData).toHaveBeenLastCalledWith(owner, { id: 'drain', chunk: 'final output' });

      await vi.advanceTimersByTimeAsync(1);
      expect(outSocket.destroy).toHaveBeenCalledTimes(1);
      expect(pty.kill).not.toHaveBeenCalled();
      manager.stop('drain');
      await Promise.resolve();
      expect(emitExit).not.toHaveBeenCalled();

      pty.__triggerExit({ exitCode: agent.exitCode! });
      expect(emitExit).toHaveBeenCalledExactlyOnceWith(owner, { id: 'drain', exit: { code: 7, signal: null } });
      expect(outSocket.destroy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== 'win32')('lets Node exit naturally after cmd closes, early stop, or dispose', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/windows-terminal-exit.ts', import.meta.url));
    for (const args of [[], ['--dispose'], ['--early-dispose'], ['--early-stop'], ['--ready-dispose']]) {
      await runWindowsTerminalFixture(['--import', 'tsx', fixture, ...args], 10_000);
    }
  }, 55_000);

  it.skipIf(process.platform !== 'win32')('reports PowerShell exit with a same-console background child and lets the terminal restart', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/windows-terminal-exit.ts', import.meta.url));
    await runWindowsTerminalFixture(['--import', 'tsx', fixture, '--background-child'], 20_000);
  }, 22_000);

  it.skipIf(process.platform !== 'win32')('keeps the host alive with single exits and a usable retained terminal under concurrent create and stop stress', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/windows-terminal-exit.ts', import.meta.url));
    await runWindowsTerminalFixture(['--import', 'tsx', fixture, '--concurrent-stress'], 60_000);
  }, 65_000);
});

describe('PtyManager.disposeOwner (webContents destroyed)', () => {
  it('owner destroyed 时自动 dispose 该 owner 的全部 session', () => {
    const mgr = makeManager();
    const ownerA = makeFakeWebContents();
    const ownerB = makeFakeWebContents();
    mgr.create({ id: 'a1', cwd: '/tmp', owner: ownerA as unknown as WebContents });
    const ptyA1 = lastSpawn!;
    mgr.create({ id: 'a2', cwd: '/tmp', owner: ownerA as unknown as WebContents });
    const ptyA2 = lastSpawn!;
    mgr.create({ id: 'b1', cwd: '/tmp', owner: ownerB as unknown as WebContents });
    const ptyB1 = lastSpawn!;

    ownerA.__triggerDestroyed();

    expect(ptyA1.__killed).toBe(true);
    expect(ptyA2.__killed).toBe(true);
    expect(ptyB1.__killed).toBe(false);
    expect(mgr.has('a1')).toBe(false);
    expect(mgr.has('a2')).toBe(false);
    expect(mgr.has('b1')).toBe(true);
  });

  it('owner destroyed 后 emitData 不会再触发（isDestroyed 检查）', () => {
    const mgr = makeManager();
    const owner = makeFakeWebContents();
    mgr.create({ id: 't1', cwd: '/tmp', owner: owner as unknown as WebContents });
    const captured = lastSpawn!;
    owner.__destroyed = true;
    captured.__triggerData('late data');
    expect(dataPayloads).toHaveLength(0);
  });
});

describe('PtyManager fallback owner transfer (RSB 子窗口销毁不杀 PTY)', () => {
  it('owner destroyed 且 fallback 活着 → session 转移不杀,输出改推 fallback', () => {
    const sidebar = makeFakeWebContents();
    const mainWin = makeFakeWebContents();
    const mgr = makeManager({
      resolveFallbackOwner: () => mainWin as unknown as WebContents,
    });
    mgr.create({ id: 't1', cwd: '/tmp', owner: sidebar as unknown as WebContents });
    const pty = lastSpawn!;

    sidebar.__triggerDestroyed();

    expect(pty.__killed).toBe(false);
    expect(mgr.has('t1')).toBe(true);
    pty.__triggerData('after transfer');
    expect(dataPayloads).toHaveLength(1);
    expect(dataPayloads[0].target).toBe(mainWin);
  });

  it('只转移 dead owner 名下的 session,其它 owner 不受影响', () => {
    const sidebar = makeFakeWebContents();
    const mainWin = makeFakeWebContents();
    const mgr = makeManager({
      resolveFallbackOwner: () => mainWin as unknown as WebContents,
    });
    mgr.create({ id: 'side1', cwd: '/tmp', owner: sidebar as unknown as WebContents });
    mgr.create({ id: 'main1', cwd: '/tmp', owner: mainWin as unknown as WebContents });
    const mainPty = lastSpawn!;

    sidebar.__triggerDestroyed();

    expect(mgr.has('side1')).toBe(true);
    expect(mgr.has('main1')).toBe(true);
    mainPty.__triggerData('still main');
    expect(dataPayloads[0].target).toBe(mainWin);
  });

  it('fallback 解析为 null(app 退出)→ 回落 dispose', () => {
    const sidebar = makeFakeWebContents();
    const mgr = makeManager({ resolveFallbackOwner: () => null });
    mgr.create({ id: 't1', cwd: '/tmp', owner: sidebar as unknown as WebContents });
    const pty = lastSpawn!;

    sidebar.__triggerDestroyed();

    expect(pty.__killed).toBe(true);
    expect(mgr.has('t1')).toBe(false);
  });

  it('fallback 已销毁 → 回落 dispose', () => {
    const sidebar = makeFakeWebContents();
    const mainWin = makeFakeWebContents();
    mainWin.__destroyed = true;
    const mgr = makeManager({
      resolveFallbackOwner: () => mainWin as unknown as WebContents,
    });
    mgr.create({ id: 't1', cwd: '/tmp', owner: sidebar as unknown as WebContents });
    const pty = lastSpawn!;

    sidebar.__triggerDestroyed();

    expect(pty.__killed).toBe(true);
    expect(mgr.has('t1')).toBe(false);
  });

  it('fallback 就是 dead owner 自己(主窗销毁)→ 回落 dispose', () => {
    const mainWin = makeFakeWebContents();
    const mgr = makeManager({
      resolveFallbackOwner: () => mainWin as unknown as WebContents,
    });
    mgr.create({ id: 't1', cwd: '/tmp', owner: mainWin as unknown as WebContents });
    const pty = lastSpawn!;

    mainWin.__triggerDestroyed();

    expect(pty.__killed).toBe(true);
    expect(mgr.has('t1')).toBe(false);
  });

  it('转移后 fallback 自己 destroyed(且再无接管者)→ dispose 收尾,不泄漏', () => {
    const sidebar = makeFakeWebContents();
    const mainWin = makeFakeWebContents();
    let fallback: WebContents | null = mainWin as unknown as WebContents;
    const mgr = makeManager({ resolveFallbackOwner: () => fallback });
    mgr.create({ id: 't1', cwd: '/tmp', owner: sidebar as unknown as WebContents });
    const pty = lastSpawn!;

    sidebar.__triggerDestroyed();
    expect(pty.__killed).toBe(false);

    fallback = null;
    mainWin.__triggerDestroyed();
    expect(pty.__killed).toBe(true);
    expect(mgr.has('t1')).toBe(false);
  });
});
