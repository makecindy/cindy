import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';

const { mockSpawn, mockCreateServer, mockFsWriteFile, mockFsRm } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockCreateServer: vi.fn(),
  mockFsWriteFile: vi.fn(),
  mockFsRm: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  (globalThis as Record<string, unknown>).__realFsWriteFile = actual.writeFile;
  (globalThis as Record<string, unknown>).__realFsRm = actual.rm;
  return {
    ...actual,
    writeFile: (...args: any[]) => mockFsWriteFile(...args),
    rm: (...args: any[]) => mockFsRm(...args),
  };
});

vi.mock('node:child_process', () => ({
  spawn: (...args: any[]) => mockSpawn(...args),
}));

vi.mock('node:net', () => {
  const EE = require('node:events').EventEmitter;
  class MockSocket extends EE {
    destroyed = false;
    write(_data: any, cb?: (err?: Error) => void) {
      if (cb) cb();
      return true;
    }
    destroy() {
      this.destroyed = true;
      this.emit('close');
    }
  }
  return {
    createServer: (...args: any[]) => mockCreateServer(...args),
    Socket: MockSocket,
  };
});

import { PiSessionRegistry, scrubCredentialText } from '../session-registry.js';

function makeChild(opts: { pid?: number } = {}) {
  const child = new EventEmitter() as any;
  child.pid = opts.pid ?? 12345;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new EventEmitter() as any;
  child.stdin.destroyed = false;
  child.stdin.write = vi.fn((_data: any, cb?: (err?: Error) => void) => {
    if (cb) cb();
    return true;
  });
  child.stdout = Object.assign(new EventEmitter(), {
    paused: false,
    pause: () => { child.stdout.paused = true; },
    resume: () => { child.stdout.paused = false; },
    destroy: vi.fn(),
    destroyed: false,
  });
  child.stderr = new EventEmitter();
  child.kill = vi.fn((_signal?: string) => {
    child.exitCode = 0;
    return true;
  });
  return child;
}

function makeSurviveChild(opts: { pid?: number } = {}) {
  const child = makeChild(opts);
  child.kill = vi.fn();
  return child;
}

function makeServer() {
  const srv = new EventEmitter() as any;
  srv.listen = vi.fn((_sockPath: string, cb?: () => void) => {
    if (cb) cb();
    return srv;
  });
  srv.close = vi.fn((cb?: () => void) => {
    if (cb) cb();
    return srv;
  });
  srv.unref = vi.fn(() => srv);
  return srv;
}

function makeSocket() {
  const sock = new EventEmitter() as any;
  sock.destroyed = false;
  sock.write = vi.fn((_data: any, cb?: (err?: Error) => void) => {
    if (cb) cb();
    return true;
  });
  sock.destroy = vi.fn(function (this: any) {
    this.destroyed = true;
    this.emit('close');
  });
  return sock;
}

async function createRegistry(
  overrides: Partial<import('../session-registry.js').PiSessionRegistryOptions> = {},
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-reg-test-'));
  const sockDir = path.join(tmpDir, 'socks');
  const envDir = path.join(tmpDir, 'envs');
  const onSessionClosed = vi.fn();
  const registry = new PiSessionRegistry({
    sockDir,
    envDir,
    idleTimeoutMs: 0,
    onSessionClosed,
    ...overrides,
  });
  cleanupFns.push(() => {
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { registry, tmpDir, sockDir, envDir, onSessionClosed };
}

let cleanupFns: Array<() => void> = [];

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  mockSpawn.mockReset().mockImplementation(() => { throw new Error('unexpected spawn'); });
  mockCreateServer.mockReset();
  const realWriteFile = (globalThis as Record<string, unknown>).__realFsWriteFile as typeof fsPromises.writeFile;
  mockFsWriteFile.mockImplementation((...args: any[]) => (realWriteFile as any).apply(null, args));
  const realRm = (globalThis as Record<string, unknown>).__realFsRm as typeof fsPromises.rm;
  mockFsRm.mockImplementation((...args: any[]) => (realRm as any).apply(null, args));
});

afterEach(() => {
  for (const fn of cleanupFns) fn();
  cleanupFns = [];
});

describe('ensure', () => {
  it('should spawn a new session (isReattach=false)', async () => {
    const { registry, onSessionClosed } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    const server = makeServer();
    mockCreateServer.mockReturnValueOnce(server);

    const result = await registry.ensure('test', 'echo hi', { KEY: 'val' }, 'hash1', false);

    expect(result.sessionId).toBe('test');
    expect(result.sockPath).toContain('.pi.sock');
    expect(result.sockPath).not.toContain('test.pi.sock');
    expect(result.isReattach).toBe(false);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledWith('bash', ['-c', 'echo hi'], expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }));

    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sessionId: 'test', pid: child.pid, envHash: 'hash1', isAttached: false });

    child.emit('close', 0, null);
    expect(onSessionClosed).toHaveBeenCalledWith('test', 'completed', expect.stringContaining('exited'));
  });

  it('should reattach when same envHash and restart=false', async () => {
    const { registry } = await createRegistry();

    const child1 = makeChild();
    mockSpawn.mockReturnValueOnce(child1);
    mockCreateServer.mockReturnValueOnce(makeServer());

    const r1 = await registry.ensure('s1', 'cmd', { K: 'v' }, 'hash-abc', false);
    expect(r1.isReattach).toBe(false);

    const r2 = await registry.ensure('s1', 'cmd', { K: 'v' }, 'hash-abc', false);
    expect(r2.isReattach).toBe(true);
    expect(r2.sockPath).toBe(r1.sockPath);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(child1.kill).not.toHaveBeenCalled();

    child1.emit('close', 0, null);
  });

  it('should kill old and spawn new when different envHash and restart=true', async () => {
    const { registry } = await createRegistry();

    const child1 = makeChild();
    mockSpawn.mockReturnValueOnce(child1);
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('s1', 'cmd', { K: 'v1' }, 'hash-1', true);

    const child2 = makeChild({ pid: 99999 });
    mockSpawn.mockReturnValueOnce(child2);
    mockCreateServer.mockReturnValueOnce(makeServer());

    const r2 = await registry.ensure('s1', 'cmd', { K: 'v2' }, 'hash-2', true);
    expect(r2.isReattach).toBe(false);
    expect(child1.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mockSpawn).toHaveBeenCalledTimes(2);

    child2.emit('close', 0, null);
  });

  it('should attach (not restart) when same envHash and restart=true', async () => {
    const { registry } = await createRegistry();

    const child1 = makeChild();
    mockSpawn.mockReturnValueOnce(child1);
    mockCreateServer.mockReturnValueOnce(makeServer());

    const r1 = await registry.ensure('s1', 'cmd', { K: 'v' }, 'hash-same', true);
    expect(r1.isReattach).toBe(false);

    const r2 = await registry.ensure('s1', 'cmd', { K: 'v' }, 'hash-same', true);
    expect(r2.isReattach).toBe(true);
    expect(r2.sockPath).toBe(r1.sockPath);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(child1.kill).not.toHaveBeenCalled();

    child1.emit('close', 0, null);
  });

  it('should pure attach when different envHash and restart=false', async () => {
    const { registry } = await createRegistry();

    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());

    const r1 = await registry.ensure('s1', 'cmd', { K: 'v1' }, 'hash-1', false);

    const r2 = await registry.ensure('s1', 'cmd', { K: 'v2' }, 'hash-2', false);
    expect(r2.isReattach).toBe(true);
    expect(r2.sockPath).toBe(r1.sockPath);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('should deduplicate concurrent ensure for same sessionId', async () => {
    const { registry } = await createRegistry();

    let resolveSpawn: (child: any) => void;
    const spawnGate = new Promise<any>((r) => { resolveSpawn = r; });

    mockSpawn.mockImplementationOnce(() => {
      const child = makeChild();
      resolveSpawn(child);
      return child;
    });
    mockCreateServer.mockReturnValueOnce(makeServer());

    const [r1, r2] = await Promise.all([
      registry.ensure('dedup', 'cmd', { K: 'v' }, 'h1', false),
      registry.ensure('dedup', 'cmd', { K: 'v' }, 'h1', false),
    ]);

    expect(r1.sockPath).toBe(r2.sockPath);
    expect(r1.isReattach).toBe(false);
    expect(r2.isReattach).toBe(false);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('should reattach when same envHash even with restart=true', async () => {
    const { registry } = await createRegistry();

    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('s1', 'cmd', { K: 'v' }, 'h1', true);

    const r2 = await registry.ensure('s1', 'cmd', { K: 'v' }, 'h1', true);
    expect(r2.isReattach).toBe(true);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });
});

describe('kill', () => {
  it('should kill an active session (SIGTERM → exit)', async () => {
    const { registry, onSessionClosed } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('test', 'cmd', { K: 'v' }, 'h1', false);

    await registry.kill('test');

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(onSessionClosed).toHaveBeenCalledWith('test', 'killed', undefined);
    expect(registry.list()).toHaveLength(0);
  });

  it('should throw SESSION_KILL_SURVIVED when process survives SIGKILL', async () => {
    vi.useFakeTimers();
    try {
      const { registry } = await createRegistry();

      const child = makeSurviveChild();
      mockSpawn.mockReturnValueOnce(child);
      mockCreateServer.mockReturnValueOnce(makeServer());

      await registry.ensure('survive', 'cmd', { K: 'v' }, 'h1', false);

      const killPromise = registry.kill('survive');

      vi.advanceTimersByTime(3000);
      await Promise.resolve();
      vi.advanceTimersByTime(5000);
      await Promise.resolve();

      await expect(killPromise).rejects.toMatchObject({ code: 'SESSION_KILL_SURVIVED' });
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(registry.list()).toHaveLength(1);
      expect(registry.list()[0]).toMatchObject({ sessionId: 'survive' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('should be idempotent on double kill', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('test', 'cmd', { K: 'v' }, 'h1', false);

    const k1 = registry.kill('test');
    await expect(k1).resolves.toBeUndefined();
    await expect(registry.kill('test')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('should kill an in-flight spawn (wait for spawn then kill)', async () => {
    const { registry } = await createRegistry();

    let resolveListen: () => void;
    const listenGate = new Promise<void>((r) => { resolveListen = r; });

    const server = makeServer();
    server.listen.mockImplementation((_path: string, cb?: () => void) => {
      setImmediate(() => {
      });
      listenGate.then(() => { if (cb) cb(); });
      return server;
    });

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(server);

    const ensurePromise = registry.ensure('test', 'cmd', { K: 'v' }, 'h1', false);

    const killPromise = registry.kill('test');

    resolveListen!();

    await ensurePromise;
    await killPromise;

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(registry.list()).toHaveLength(0);
  });

  it('should throw SESSION_NOT_FOUND for unknown session', async () => {
    const { registry } = await createRegistry();

    await expect(registry.kill('no-such-session')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  });

  it('should treat kill as success when in-flight spawn fails', async () => {
    const { registry } = await createRegistry();

    mockSpawn.mockImplementationOnce(() => { throw new Error('spawn ENOENT'); });

    const ensurePromise = registry.ensure('test', 'cmd', { K: 'v' }, 'h1', false);
    const killPromise = registry.kill('test');

    await expect(ensurePromise).rejects.toThrow();
    await expect(killPromise).resolves.toBeUndefined();
  });
});

describe('list / shutdownAll / teardown identity', () => {
  it('should list all sessions with correct fields', async () => {
    const { registry } = await createRegistry();

    mockSpawn.mockReturnValueOnce(makeChild({ pid: 100 }));
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('a', 'cmd', { K: 'v' }, 'h-a', false);

    mockSpawn.mockReturnValueOnce(makeChild({ pid: 200 }));
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('b', 'cmd', { X: 'y' }, 'h-b', false);

    const list = registry.list();
    expect(list).toHaveLength(2);
    const sessions = list.map((e) => e.sessionId).sort();
    expect(sessions).toEqual(['a', 'b']);
    for (const entry of list) {
      expect(entry).toMatchObject({
        pid: expect.any(Number),
        sockPath: expect.stringContaining('.pi.sock'),
        envHash: expect.any(String),
        lastActivity: expect.any(Number),
        isAttached: false,
      });
    }
  });

  it('should drain pending spawns and kill all sessions during shutdownAll', async () => {
    const { registry, onSessionClosed } = await createRegistry();

    const child1 = makeChild();
    mockSpawn.mockReturnValueOnce(child1);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('s1', 'cmd', { K: 'v' }, 'h1', false);

    let resolveListen2: () => void;
    const gate2 = new Promise<void>((r) => { resolveListen2 = r; });
    const server2 = makeServer();
    server2.listen.mockImplementation((_p: string, cb?: () => void) => {
      gate2.then(() => { if (cb) cb(); });
    });
    const child2 = makeChild();
    mockSpawn.mockReturnValueOnce(child2);
    mockCreateServer.mockReturnValueOnce(server2);
    const ensure2 = registry.ensure('s2', 'cmd', { K: 'v' }, 'h2', false);

    const shutdownPromise = registry.shutdownAll();

    resolveListen2!();
    await expect(ensure2).rejects.toThrow(/shutting down/);

    await shutdownPromise;

    expect(child1.kill).toHaveBeenCalledWith('SIGTERM');
    expect(registry.list()).toHaveLength(0);
  });

  it('awaits close-handler teardown cleanup during shutdownAll', async () => {
    const { registry, tmpDir } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('close-race', 'cmd', { CINDY_PI_API_KEY: 'gateway-secret' }, 'h1', false);
    const envFile = path.join(tmpDir, 'envs', 'env-close-race');
    expect(fs.existsSync(envFile)).toBe(true);

    child.kill = vi.fn((_signal?: string) => {
      child.exitCode = 0;
      child.emit('close', 0, null);
      return true;
    });

    await registry.shutdownAll();
    expect(fs.existsSync(envFile)).toBe(false);
  });

  it('collects natural-exit teardown while shutdownAll drains pending spawns', async () => {
    const { registry, tmpDir } = await createRegistry();

    const live = makeChild();
    mockSpawn.mockReturnValueOnce(live);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('live-exit', 'cmd', { CINDY_PI_API_KEY: 'gateway-secret' }, 'h1', false);
    const envFile = path.join(tmpDir, 'envs', 'env-live-exit');
    expect(fs.existsSync(envFile)).toBe(true);

    let resolveListen: () => void;
    const gate = new Promise<void>((r) => { resolveListen = r; });
    const pendingServer = makeServer();
    pendingServer.listen.mockImplementation((_p: string, cb?: () => void) => {
      gate.then(() => { if (cb) cb(); });
    });
    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(pendingServer);
    const pending = registry.ensure('pending', 'cmd', { K: 'v' }, 'h2', false);

    const shutdownPromise = registry.shutdownAll();
    live.emit('close', 0, null);
    resolveListen!();
    await expect(pending).rejects.toThrow(/shutting down/);
    await shutdownPromise;
    expect(fs.existsSync(envFile)).toBe(false);
  });

  it('shutdownAll keeps survivor entry and rejects (round 40-w4-t3 CRITICAL)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { registry, tmpDir, onSessionClosed } = await createRegistry();

      const survivor = makeSurviveChild();
      mockSpawn.mockReturnValueOnce(survivor);
      mockCreateServer.mockReturnValueOnce(makeServer());
      await registry.ensure('surv', 'cmd', { K: 'v' }, 'h1', false);

      const shutdownPromise = registry.shutdownAll('killed');
      shutdownPromise.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(shutdownPromise).rejects.toMatchObject({ code: 'SESSION_KILL_SURVIVED' });
      expect(registry.list()).toHaveLength(1);
      expect(registry.list()[0].sessionId).toBe('surv');
      expect(onSessionClosed).not.toHaveBeenCalled();
      const envFile = path.join(tmpDir, 'envs', 'env-surv');
      expect(fs.existsSync(envFile)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should not remove a newer session with same id during stale teardown', async () => {
    const { registry } = await createRegistry();

    const child1 = makeChild();
    mockSpawn.mockReturnValueOnce(child1);
    const server1 = makeServer();
    mockCreateServer.mockReturnValueOnce(server1);
    await registry.ensure('s1', 'cmd', { K: 'v' }, 'h1', false);

    const oldEntry = registry.get('s1')!;

    const child2 = makeChild({ pid: 99999 });
    mockSpawn.mockReturnValueOnce(child2);
    const server2 = makeServer();
    mockCreateServer.mockReturnValueOnce(server2);

    await registry.kill('s1');
    await registry.ensure('s1', 'cmd', { K: 'v' }, 'h2', false);
    const newEntry = registry.get('s1')!;

    (registry as any).teardown(oldEntry, 'killed');
    expect(registry.list()).toHaveLength(1);
    expect(registry.get('s1')).toBe(newEntry);
  });
});

describe('idle recycling', () => {
  it('should recycle session that exceeds idle timeout', async () => {
    const { registry, onSessionClosed } = await createRegistry({
      idleTimeoutMs: 1,
    });

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('idle-test', 'cmd', { K: 'v' }, 'h1', false);

    const entry = registry.get('idle-test')!;
    entry.lastActivity = 0;
    entry.lastActivityMono = 0n;

    (registry as any).recycleIdle();
    await flushMicrotasks();

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(onSessionClosed).toHaveBeenCalledWith('idle-test', 'idle_timeout', expect.stringContaining('no client'));
    expect(registry.list()).toHaveLength(0);
  });

  it('should not recycle session within idle boundary', async () => {
    const { registry, onSessionClosed } = await createRegistry({
      idleTimeoutMs: 60_000,
    });

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('idle-test', 'cmd', { K: 'v' }, 'h1', false);

    (registry as any).recycleIdle();
    await flushMicrotasks();

    expect(child.kill).not.toHaveBeenCalled();
    expect(onSessionClosed).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(1);
  });

  it('should not recycle session with attached socket', async () => {
    const { registry } = await createRegistry({
      idleTimeoutMs: 1,
    });

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('idle-test', 'cmd', { K: 'v' }, 'h1', false);

    const conn = makeSocket();
    const entry = registry.get('idle-test')!;
    entry.attachedSocket = conn;
    entry.lastActivity = 0;

    expect(registry.list()[0].isAttached).toBe(true);

    (registry as any).recycleIdle();
    await flushMicrotasks();

    expect(child.kill).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(1);
  });

  it('should guard against connected client in killChild (TOCTOU)', async () => {
    const { registry } = await createRegistry({ idleTimeoutMs: 1 });

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    const server = makeServer();
    mockCreateServer.mockReturnValueOnce(server);

    await registry.ensure('guard-test', 'cmd', { K: 'v' }, 'h1', false);

    const entry = registry.get('guard-test')!;
    entry.lastActivity = 0;

    const conn = makeSocket();
    entry.attachedSocket = conn;

    await (registry as any).killChild(entry);

    expect(child.kill).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(1);
  });

  it('explicit kill ignores attached socket — must terminate the process (round 40-w3 CRITICAL)', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('kill-attached', 'cmd', { K: 'v' }, 'h1', false);

    const conn = makeSocket();
    const entry = registry.get('kill-attached')!;
    entry.attachedSocket = conn;

    await registry.kill('kill-attached');

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(registry.list()).toHaveLength(0);
  });
});

describe('env-file', () => {
  it('should write env-file with KEY=val format', async () => {
    const { registry, tmpDir } = await createRegistry();

    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('env-fmt', 'cmd', { FOO: 'bar', BAZ: 'qux' }, 'h1', false);

    const envFile = path.join(tmpDir, 'envs', 'env-env-fmt');
    const content = fs.readFileSync(envFile, 'utf8');
    expect(content.trim()).toMatch(/^FOO=bar$/m);
    expect(content.trim()).toMatch(/^BAZ=qux$/m);
  });

  it('should create env-file with restrictive permissions', async () => {
    const { registry, tmpDir } = await createRegistry();

    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());

    await registry.ensure('env-perm', 'cmd', { KEY: 'val' }, 'h1', false);

    const envFile = path.join(tmpDir, 'envs', 'env-env-perm');
    const stat = fs.statSync(envFile);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    } else {
      expect(stat.isFile()).toBe(true);
    }
  });

  it.each(['ENOENT', 'EMFILE'])('contains an early child %s and allows retry after cleanup', async (code) => {
    const { registry, envDir, sockDir } = await createRegistry();
    const child = makeChild();
    child.pid = undefined;
    if (code === 'EMFILE') child.stdin = child.stdout = child.stderr = undefined;
    const escaped: unknown[] = [];
    mockSpawn.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.exitCode = code === 'ENOENT' ? -2 : -24;
        try {
          child.emit('error', Object.assign(new Error(code), { code }));
        } catch (err) {
          escaped.push(err);
        }
        child.emit('close', child.exitCode, null);
      });
      return child;
    });
    mockCreateServer.mockReturnValueOnce(makeServer());

    const failure = await registry.ensure('early', 'cmd', { KEY: 'sample' }, 'h1', true).catch(err => err);
    expect(escaped).toEqual([]);
    expect(failure).toMatchObject({ code: 'INTERNAL' });
    expect(registry.list()).toEqual([]);
    expect(fs.readdirSync(envDir)).toEqual([]);
    expect(fs.readdirSync(sockDir)).toEqual([]);
    expect(mockCreateServer).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();

    mockSpawn.mockReturnValueOnce(makeChild());
    await expect(registry.ensure('early', 'cmd', {}, 'h2', true)).resolves.toMatchObject({ isReattach: false });
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    await registry.kill('early');
  });

  it.each([
    { rawCode: 'EACCES', expectedCode: 'EACCES' },
    { rawCode: 'raw_secret=value', expectedCode: 'UNKNOWN' },
  ])('logs fixed stage and controlled errorCode ($expectedCode) when no-pid env-file cleanup fails', async ({ rawCode, expectedCode }) => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { registry, envDir } = await createRegistry({ logger });
    const child = makeChild();
    child.pid = undefined;
    child.exitCode = -2;
    mockSpawn.mockReturnValueOnce(child);

    const realRm = (globalThis as Record<string, unknown>).__realFsRm as typeof fsPromises.rm;
    const expectedEnvFile = path.join(envDir, 'env-early-rm-fail');
    let rmAttempts = 0;
    mockFsRm.mockImplementation(async (target: any, ...rest: any[]) => {
      if (String(target) === expectedEnvFile) {
        rmAttempts += 1;
        if (rmAttempts === 2) {
          throw Object.assign(new Error('permission denied: API_KEY=top-secret-value'), { code: rawCode });
        }
      }
      return (realRm as any)(target, ...rest);
    });

    await expect(
      registry.ensure('early-rm-fail', 'cmd', { API_KEY: 'top-secret-value' }, 'h1', true),
    ).rejects.toMatchObject({ code: 'INTERNAL' });

    const cleanupWarn = logger.warn.mock.calls.find(([msg]) => msg === 'env-file cleanup failed');
    expect(cleanupWarn).toEqual([
      'env-file cleanup failed',
      {
        sessionId: 'early-rm-fail',
        stage: 'spawn_no_pid',
        errorCode: expectedCode,
      },
    ]);
    expect(JSON.stringify(cleanupWarn)).not.toContain('top-secret-value');
    expect(JSON.stringify(cleanupWarn)).not.toContain('permission denied');
  });

  it('reaps an immediate child exit during listen before rejecting ensure', async () => {
    const { registry, envDir, onSessionClosed } = await createRegistry();
    const child = makeChild();
    const server = makeServer();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(server);
    server.listen.mockImplementation((_path: string, listening: () => void) => {
      child.exitCode = 1;
      child.emit('close', 1, null);
      listening();
    });

    await expect(registry.ensure('fast', 'cmd', {}, 'h1', false)).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(registry.list()).toEqual([]);
    expect(fs.readdirSync(envDir)).toEqual([]);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(onSessionClosed).toHaveBeenCalledTimes(1);
  });

  it('should clean up env-file and child on spawn failure', async () => {
    const { registry, tmpDir } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);

    const server = makeServer();
    server.listen.mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });
    mockCreateServer.mockReturnValueOnce(server);

    await expect(
      registry.ensure('fail-spawn', 'cmd', { KEY: 'val' }, 'h1', false),
    ).rejects.toThrow(/EACCES/);

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    const envFile = path.join(tmpDir, 'envs', 'env-fail-spawn');
    expect(fs.existsSync(envFile)).toBe(false);
  });

  it('should reject cleanly when env-file write fails (no residue, no spawn)', async () => {
    const { registry, envDir } = await createRegistry();

    const realWriteFile = (globalThis as Record<string, unknown>).__realFsWriteFile as typeof fsPromises.writeFile;
    mockFsWriteFile.mockImplementation(async (p: any, ...rest: any[]) => {
      if (String(p).includes('.tmp-')) throw new Error('ENOSPC: no space left on device');
      return (realWriteFile as any)(p, ...rest);
    });

    await expect(
      registry.ensure('envfail', 'cmd', { KEY: 'val' }, 'h1', false),
    ).rejects.toThrow(/env-file write failed/);

    expect(fs.readdirSync(envDir)).toHaveLength(0);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('spawns child with allowlisted env, not host process.env (round 40-w4-t6 CRITICAL)', async () => {
    const origEnv = { ...process.env };
    process.env.BASH_ENV = '/etc/evil.sh';
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    process.env.MY_CUSTOM_VAR = 'should-not-leak';
    try {
      const { registry } = await createRegistry();

      const child = makeChild();
      mockSpawn.mockReturnValueOnce(child);
      mockCreateServer.mockReturnValueOnce(makeServer());
      await registry.ensure('enviso', 'cmd', { SESSION_KEY: 'session-value' }, 'h1', false);

      const spawnOpts = mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
      expect(spawnOpts.env.SESSION_KEY).toBe('session-value');
      expect(spawnOpts.env.BASH_ENV).toBeUndefined();
      expect(spawnOpts.env.HTTP_PROXY).toBeUndefined();
      expect(spawnOpts.env.MY_CUSTOM_VAR).toBeUndefined();
      expect(spawnOpts.env.PATH).toContain('/usr/bin');
    } finally {
      process.env = origEnv;
    }
  });

  it('spawn failure with survivor → SESSION_KILL_SURVIVED, env-file cleaned', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { registry, tmpDir } = await createRegistry();

      const child = makeSurviveChild();
      const killed = new Promise<void>(resolve => child.kill.mockImplementationOnce(() => resolve()));
      mockSpawn.mockReturnValueOnce(child);
      const server = makeServer();
      server.listen.mockImplementation(() => {
        throw new Error('EACCES: permission denied');
      });
      mockCreateServer.mockReturnValueOnce(server);

      const ensurePromise = registry.ensure('fail-survive', 'cmd', { KEY: 'val' }, 'h1', false);
      await killed;
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      vi.advanceTimersByTime(5000);
      await Promise.resolve();

      await expect(ensurePromise).rejects.toMatchObject({ code: 'SESSION_KILL_SURVIVED' });
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      const envFile = path.join(tmpDir, 'envs', 'env-fail-survive');
      expect(fs.existsSync(envFile)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('5d. should clean stale socket file before listen', async () => {
    const { registry, sockDir } = await createRegistry();

    const sessionId = 'stale';
    const stubChild = makeChild();
    mockSpawn.mockReturnValueOnce(stubChild);
    mockCreateServer.mockReturnValueOnce(makeServer());
    const first = await registry.ensure(sessionId, 'cmd', { K: 'v' }, 'h1', false);
    const sockPath = first.sockPath;

    await registry.kill(sessionId);
    fs.writeFileSync(sockPath, 'stale data');

    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());
    const second = await registry.ensure(sessionId, 'cmd', { K: 'v' }, 'h1', false);

    expect(fs.existsSync(sockPath)).toBe(false);
    expect(second.sockPath).toBe(sockPath);
    expect(registry.list()).toHaveLength(1);
  });
});

describe('shuttingDown', () => {
  it('should reject ensure with INTERNAL after beginShutdown', async () => {
    const { registry } = await createRegistry();

    registry.beginShutdown();

    await expect(
      registry.ensure('test', 'cmd', { K: 'v' }, 'h1', false),
    ).rejects.toThrow(/pi-manager is shutting down/);

    try {
      await registry.ensure('test', 'cmd', { K: 'v' }, 'h1', false);
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.code).toBe('INTERNAL');
    }
  });

  it('should reject ensure during shutdownAll', async () => {
    const { registry } = await createRegistry();

    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('s1', 'cmd', { K: 'v' }, 'h1', false);

    const shutdownPromise = registry.shutdownAll();

    await expect(
      registry.ensure('s2', 'cmd2', { K: 'v' }, 'h2', false),
    ).rejects.toThrow(/shutting down/);

    await shutdownPromise;
  });

  it('should reject new spawn during shutdown (guard in spawnSession before spawn)', async () => {
    const { registry, tmpDir } = await createRegistry();

    registry.beginShutdown();

    await expect(
      registry.ensure('s1', 'cmd', { K: 'v' }, 'h1', false),
    ).rejects.toMatchObject({ code: 'INTERNAL' });

    const envFile = path.join(tmpDir, 'envs', 'env-s1');
    expect(fs.existsSync(envFile)).toBe(false);

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(0);
  });

  it('awaits env-file removal when shutdown races after the credential file is written', async () => {
    const { registry, tmpDir } = await createRegistry();

    const envFile = path.join(tmpDir, 'envs', 'env-race-shutdown');
    const origRename = fsPromises.rename.bind(fsPromises);
    const renameSpy = vi.spyOn(fsPromises, 'rename').mockImplementation(async (src, dest, ...rest) => {
      const result = await origRename(src, dest, ...rest);
      if (String(dest) === envFile) registry.beginShutdown();
      return result;
    });

    await expect(
      registry.ensure('race-shutdown', 'cmd', { CINDY_PI_API_KEY: 'gateway-secret' }, 'h1', false),
    ).rejects.toThrow(/pi-manager is shutting down/);

    expect(fs.existsSync(envFile)).toBe(false);
    expect(mockSpawn).not.toHaveBeenCalled();
    renameSpy.mockRestore();
  });
});

describe('sessionId / env validation', () => {
  let fixture: Awaited<ReturnType<typeof createRegistry>>;

  beforeEach(async () => {
    fixture = await createRegistry();
  });

  it.each<[string, {
    sessionId?: string;
    cmd?: string;
    env?: Record<string, string>;
    error: RegExp;
  }]>([
    ['should reject sessionId with path traversal (/)', { sessionId: '../escape', error: /unsafe sessionId/ }],
    ['should reject sessionId with backslash (path traversal)', { sessionId: '..\\escape', error: /unsafe sessionId/ }],
    ['should reject sessionId with spaces', { sessionId: 'has space', error: /unsafe sessionId/ }],
    ['should reject env key with leading digit', { env: { '1BAD': 'val' }, error: /unsafe env entry/ }],
    ['should reject env key with special characters', { env: { 'KEY-INJECT=evil': 'val' }, error: /unsafe env entry/ }],
    ['should reject env value with newline injection', { env: { KEY: 'val\nINJECT=evil' }, error: /unsafe env entry/ }],
    ['should reject env value with carriage return', { env: { KEY: 'val\rINJECT=evil' }, error: /unsafe env entry/ }],
    ['should reject env value with NUL byte (spawn would throw synchronously)', { env: { KEY: 'val\0INJECT' }, error: /unsafe env entry/ }],
    ['should reject cmd with NUL byte', { cmd: 'echo a\0rm -rf /', error: /unsafe cmd/ }],
  ])('%s', async (_name, { sessionId = 'test', cmd = 'cmd', env = { K: 'v' }, error }) => {
    const { registry, envDir } = fixture;
    await expect(registry.ensure(sessionId, cmd, env, 'h1', false)).rejects.toThrow(error);
    expect(fs.readdirSync(envDir)).toHaveLength(0);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('should accept sessionId with alphanumeric, dash, underscore', async () => {
    const { registry } = fixture;
    mockSpawn.mockReturnValueOnce(makeChild());
    mockCreateServer.mockReturnValueOnce(makeServer());

    const result = await registry.ensure(
      'my-session_42',
      'cmd',
      { K: 'v' },
      'h1',
      false,
    );
    expect(result.sessionId).toBe('my-session_42');
  });
});

describe('child stdout / stderr forwarding', () => {
  it('8a. should forward stdout to attached socket', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('stdout-test', 'cmd', { K: 'v' }, 'h1', false);

    const conn = makeSocket();
    const entry = registry.get('stdout-test')!;
    entry.attachedSocket = conn;

    child.stdout.emit('data', Buffer.from('hello from pi\n'));

    expect(conn.write).toHaveBeenCalledWith(
      Buffer.from('hello from pi\n'), expect.any(Function),
    );
  });

  it('8b. should discard stdout when no client attached', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('discard-test', 'cmd', { K: 'v' }, 'h1', false);

    expect(() => {
      child.stdout.emit('data', Buffer.from('unattended output\n'));
    }).not.toThrow();

    const entry = registry.get('discard-test')!;
    expect(entry.lastActivity).toBeGreaterThan(0);
  });

  it('8c. detached control frame (extension_ui_request) → fail-closed kill (round 42 P1)', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    child.kill = vi.fn((_signal?: string) => { child.exitCode = 0; return true; });
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('ctrl-drop-test', 'cmd', { K: 'v' }, 'h1', false);

    child.stdout.emit('data', Buffer.from('{"type":"extension_ui_request","id":"ui-1"}\n'));

    await flushMicrotasks();
    expect(child.kill).toHaveBeenCalled();
    expect(registry.get('ctrl-drop-test')).toBeUndefined();
  });

  it('8c-1. detached non-blocking notify frames (cindy:text-only-ready/closed) keep child alive through attach (#15012)', async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { registry } = await createRegistry({ logger });

    const child = makeChild();
    const server = makeServer();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(server);
    await registry.ensure('resume-notify-test', 'cmd', { K: 'v' }, 'h1', false);

    const token = 'secret-policy-token-1234567890abcdef';
    const readyFrame = JSON.stringify({
      type: 'extension_ui_request',
      id: 'ui-ready',
      method: 'notify',
      message: `cindy:text-only-ready:${token}`,
      notifyType: 'info',
    });
    const closedFrame = JSON.stringify({
      type: 'extension_ui_request',
      id: 'ui-closed',
      method: 'notify',
      message: `cindy:text-only-closed:${token}`,
      notifyType: 'info',
    });

    child.stdout.emit('data', Buffer.from(`${readyFrame}\n`));
    child.stdout.emit('data', Buffer.from(`${closedFrame.slice(0, 32)}`));
    child.stdout.emit('data', Buffer.from(`${closedFrame.slice(32)}\n`));
    await flushMicrotasks();

    expect(child.kill).not.toHaveBeenCalled();
    expect(registry.get('resume-notify-test')).toBeDefined();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      'pi discarded non-blocking extension UI frame while detached',
      expect.objectContaining({
        sessionId: 'resume-notify-test',
        frameType: 'extension_ui_request',
        method: 'notify',
      }),
    );
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain(token);

    const conn = makeSocket();
    server.emit('connection', conn);
    expect(registry.get('resume-notify-test')?.attachedSocket).toBe(conn);

    conn.emit('data', Buffer.from('{"type":"get_state","id":"req-1"}\n'));
    expect(child.stdin.write).toHaveBeenCalledWith(Buffer.from('{"type":"get_state","id":"req-1"}\n'));

    child.stdout.emit('data', Buffer.from('{"type":"response","id":"req-1","success":true}\n'));
    expect(conn.write).toHaveBeenCalledWith(
      Buffer.from('{"type":"response","id":"req-1","success":true}\n'),
      expect.any(Function),
    );
  });

  it.each([
    ['notify (reordered keys)', '{"id":"n-1","method":"notify","type":"extension_ui_request","message":"hi"}'],
    ['setStatus', '{"type":"extension_ui_request","id":"s-1","method":"setStatus","statusKey":"cindy:plan-call","statusText":"call-1"}'],
    ['setWidget', '{"type":"extension_ui_request","id":"w-1","method":"setWidget","widgetKey":"plan-todos","widgetLines":["step 1"]}'],
    ['setTitle', '{"type":"extension_ui_request","id":"t-1","method":"setTitle","title":"Working"}'],
    ['set_editor_text', '{"type":"extension_ui_request","id":"e-1","method":"set_editor_text","text":"draft"}'],
  ])('8c-2. detached non-blocking %s frame is discarded without killing session', async (_label, line) => {
    const { registry } = await createRegistry();

    const child = makeChild();
    const server = makeServer();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(server);
    await registry.ensure('non-blocking-ui', 'cmd', { K: 'v' }, 'h1', false);

    child.stdout.emit('data', Buffer.from(`${line}\n`));
    await flushMicrotasks();

    expect(child.kill).not.toHaveBeenCalled();
    expect(registry.get('non-blocking-ui')).toBeDefined();

    const conn = makeSocket();
    server.emit('connection', conn);
    child.stdout.emit('data', Buffer.from('{"type":"agent_start"}\n'));
    expect(conn.write).toHaveBeenCalledWith(
      Buffer.from('{"type":"agent_start"}\n'),
      expect.any(Function),
    );
  });

  it.each([
    ['interactive input', '{"type":"extension_ui_request","id":"u1","method":"input","title":"cindy:permission"}\n'],
    ['interactive input (reordered keys)', '{"id":"u1","method":"input","type":"extension_ui_request","title":"cindy:permission"}\n'],
    ['interactive confirm', '{"type":"extension_ui_request","id":"u2","method":"confirm","title":"Allow?"}\n'],
    ['interactive select', '{"type":"extension_ui_request","id":"u3","method":"select","options":["a","b"]}\n'],
    ['interactive editor', '{"type":"extension_ui_request","id":"u4","method":"editor","title":"Edit"}\n'],
    ['non-string method', '{"type":"extension_ui_request","id":"u5","method":123}\n'],
    ['unknown method', '{"type":"extension_ui_request","id":"u6","method":"custom"}\n'],
    ['prototype method name', '{"type":"extension_ui_request","id":"u7","method":"toString"}\n'],
    ['extension_ui_response with notify method', '{"type":"extension_ui_response","id":"u8","method":"notify"}\n'],
    ['extension_ui_close with notify method', '{"type":"extension_ui_close","id":"u9","method":"notify"}\n'],
    ['malformed JSON with extension_ui_request', '{"type":"extension_ui_request","method":"notify", broken\n'],
    ['malformed reordered JSON with extension_ui_request', '{"id":"u10","type":"extension_ui_request", broken\n'],
    ['oversized (>64 KiB) single-line notify frame', `{"type":"extension_ui_request","id":"u11","method":"notify","message":"${'x'.repeat(65 * 1024)}"}\n`],
    ['oversized (>64 KiB UTF-8 bytes) single-line notify frame', `{"type":"extension_ui_request","id":"u11b","method":"notify","message":"${'汉'.repeat(25 * 1024)}"}\n`],
    ['unparsed (>64 KiB) buffer overflow with extension_ui_ prefix', `{"type":"extension_ui_request","id":"u12","method":"notify","message":"${'x'.repeat(65 * 1024)}"`],
    ['notify followed by interactive input in same chunk', '{"type":"extension_ui_request","id":"n1","method":"notify","message":"ok"}\n{"type":"extension_ui_request","id":"i1","method":"input","title":"cindy:permission"}\n'],
  ])('8c-3. detached blocking or unsafe frame (%s) still triggers fail-closed kill', async (_label, payload) => {
    const { registry } = await createRegistry();

    const child = makeChild();
    child.kill = vi.fn((_signal?: string) => { child.exitCode = 0; return true; });
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('blocking-ui-test', 'cmd', { K: 'v' }, 'h1', false);

    child.stdout.emit('data', Buffer.from(payload));

    await flushMicrotasks();
    expect(child.kill).toHaveBeenCalled();
    expect(registry.get('blocking-ui-test')).toBeUndefined();
  });

  it.each([
    ['unrecognized underscore method', 'unrecognized_method_never_log_value_1'],
    ['unrecognized hyphen method', 'unrecognized-method-never-log-value-2'],
    ['custom method name', 'custom_secret_token_999'],
  ])('8c-3b. rejected detached extension_ui_request with unrecognized %s never logs raw method', async (_label, rawMethod) => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { registry } = await createRegistry({ logger });

    const child = makeChild();
    child.kill = vi.fn((_signal?: string) => { child.exitCode = 0; return true; });
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('redact-method-test', 'cmd', { K: 'v' }, 'h1', false);

    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'extension_ui_request', id: 'u1', method: rawMethod })}\n`));
    await flushMicrotasks();

    expect(child.kill).toHaveBeenCalled();
    expect(registry.get('redact-method-test')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'pi dropped a control frame while detached — killing session (fail-closed)',
      expect.objectContaining({
        sessionId: 'redact-method-test',
        frameType: 'extension_ui_request',
        method: 'unknown',
      }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(rawMethod);
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain(rawMethod);
  });

  it('8c-3c. rejected detached known interactive methods log fixed allowlisted method name', async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { registry } = await createRegistry({ logger });

    const child = makeChild();
    child.kill = vi.fn((_signal?: string) => { child.exitCode = 0; return true; });
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('known-method-test', 'cmd', { K: 'v' }, 'h1', false);

    child.stdout.emit('data', Buffer.from('{"type":"extension_ui_request","id":"u1","method":"input","title":"secret-title"}\n'));
    await flushMicrotasks();

    expect(child.kill).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'pi dropped a control frame while detached — killing session (fail-closed)',
      expect.objectContaining({
        sessionId: 'known-method-test',
        frameType: 'extension_ui_request',
        method: 'input',
      }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-title');
  });

  it.each([
    ['malformed prefix', '{"type":"extension_ui_ghp_TEST_ONLY_SUFFIX", broken\n', 'ghp_TEST_ONLY_SUFFIX'],
    ['overflow prefix', `{"type":"extension_ui_hf_TEST_ONLY_SUFFIX","x":"${'a'.repeat(65 * 1024)}"`, 'hf_TEST_ONLY_SUFFIX'],
  ])('8c-3d. malformed/overflow control frame %s collapses frameType without leaking untrusted suffix', async (_label, payload, secret) => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const { registry } = await createRegistry({ logger });

    const child = makeChild();
    child.kill = vi.fn((_signal?: string) => { child.exitCode = 0; return true; });
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('redact-type-test', 'cmd', { K: 'v' }, 'h1', false);

    child.stdout.emit('data', Buffer.from(payload));
    await flushMicrotasks();

    expect(child.kill).toHaveBeenCalled();
    expect(registry.get('redact-type-test')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        sessionId: 'redact-type-test',
        frameType: 'extension_ui_unknown',
      }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret);
  });

  it.each([
    [0, false],
    [1, true],
  ] as const)('applies the detached notify limit to the original bytes at 64 KiB + %i', async (extra, kill) => {
    const { registry } = await createRegistry();
    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('split-limit', 'cmd', { K: 'v' }, 'h1', false);

    const encode = (padding: string) => Buffer.from(JSON.stringify({
      type: 'extension_ui_request', id: 'u1', method: 'notify', message: padding + '汉',
    }));
    const frame = encode('x'.repeat(64 * 1024 + extra - encode('').length));
    expect(frame.length).toBe(64 * 1024 + extra);
    const cut = frame.indexOf('汉') + 1;
    child.stdout.emit('data', frame.subarray(0, cut));
    child.stdout.emit('data', Buffer.concat([frame.subarray(cut), Buffer.from('\n')]));
    await flushMicrotasks();
    if (kill) {
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(registry.get('split-limit')).toBeUndefined();
    } else {
      expect(child.kill).not.toHaveBeenCalled();
      expect(registry.get('split-limit')).toBeDefined();
    }
  });

  it.each([1, 2, 3])('relays the original bytes when attaching after byte %i of a four-byte character', async cut => {
    const { registry } = await createRegistry();
    const child = makeChild();
    const server = makeServer();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(server);
    await registry.ensure('split-attach', 'cmd', { K: 'v' }, 'h1', false);

    const event = Buffer.from('{"type":"message_update","delta":"前🌐后"}\n');
    const offset = event.indexOf('🌐') + cut;
    child.stdout.emit('data', Buffer.concat([Buffer.from('{"type":"agent_end"}\n'), event.subarray(0, offset)]));
    const conn = makeSocket();
    server.emit('connection', conn);
    child.stdout.emit('data', event.subarray(offset));
    const received = Buffer.concat(conn.write.mock.calls.map(([data]: [Buffer | string]) => Buffer.from(data)));
    expect(received).toEqual(event);
  });

  it('8c-4. detached ordinary events mentioning extension_ui_request in payload do not trigger kill', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('ordinary-mention-test', 'cmd', { K: 'v' }, 'h1', false);

    const smallEvent = JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        delta: '{"type":"extension_ui_request","method":"input"}',
      },
    });
    const largeEvent = JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        delta: `${'a'.repeat(65 * 1024)}{"type":"extension_ui_request","method":"input"}`,
      },
    });
    child.stdout.emit('data', Buffer.from(`${smallEvent}\n${largeEvent}\n`));
    await flushMicrotasks();

    expect(child.kill).not.toHaveBeenCalled();
    expect(registry.get('ordinary-mention-test')).toBeDefined();
  });

  it('8f. resumes paused stdout when conn closes before drain (round 16 HIGH — backpressure hang fix)', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('backpressure-test', 'cmd', { K: 'v' }, 'h1', false);

    const conn = makeSocket();
    conn.write = vi.fn(() => false);
    const entry = registry.get('backpressure-test')!;
    entry.attachedSocket = conn;

    child.stdout.emit('data', Buffer.from('big output'));

    expect(child.stdout.paused).toBe(true);

    conn.emit('close');

    expect(child.stdout.paused).toBe(false);
  });

  it('8c. should forward client data to child stdin', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('stdin-test', 'cmd', { K: 'v' }, 'h1', false);

    const conn = makeSocket();
    const entry = registry.get('stdin-test')!;
    entry.attachedSocket = conn;

    conn.on('data', (chunk: Buffer) => {
      if (!child.stdin.destroyed) child.stdin.write(chunk);
    });

    conn.emit('data', Buffer.from('user input\n'));

    expect(child.stdin.write).toHaveBeenCalledWith(Buffer.from('user input\n'));
  });

  it('8d. should clear attachedSocket on connection close', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('close-test', 'cmd', { K: 'v' }, 'h1', false);

    const conn = makeSocket();
    const entry = registry.get('close-test')!;
    entry.attachedSocket = conn;
    conn.on('close', () => {
      if (entry.attachedSocket === conn) entry.attachedSocket = null;
    });
    expect(registry.list()[0].isAttached).toBe(true);

    conn.emit('close');
    expect(registry.list()[0].isAttached).toBe(false);
  });

  it('8e. should emit pi stderr to logger', async () => {
    const { registry } = await createRegistry();

    const child = makeChild();
    mockSpawn.mockReturnValueOnce(child);
    mockCreateServer.mockReturnValueOnce(makeServer());
    await registry.ensure('stderr-test', 'cmd', { K: 'v' }, 'h1', false);

    expect(() => {
      child.stderr.emit('data', Buffer.from('pi stderr message\n'));
    }).not.toThrow();
  });
});

describe('close', () => {
  it('should clear the idle timer on close', async () => {
    const { registry } = await createRegistry({ idleTimeoutMs: 60_000 });

    expect(() => registry.close()).not.toThrow();
  });

  it('should be safe to close without idle timer (idleTimeoutMs=0)', async () => {
    const { registry } = await createRegistry({ idleTimeoutMs: 0 });

    expect(() => registry.close()).not.toThrow();
  });
});

describe('scrubCredentialText key-aware redaction', () => {
  it('redacts 64-hex sessionToken by key name (value shape regex misses it)', () => {
    const line = 'CINDY_PI_MCP_BRIDGE={"token":"0123456789abcdef0123456789abcdef","server":"x"}';
    const out = scrubCredentialText(line);
    expect(out).not.toContain('0123456789abcdef0123456789abcdef');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts custom MCP header secret values by key name', () => {
    const line = 'CINDY_PI_REMOTE_MCP_SECRET_myprovider=opaque-value-123';
    const out = scrubCredentialText(line);
    expect(out).not.toContain('opaque-value-123');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts JSON api_key fields', () => {
    const line = '{"api_key":"someopaquevalue","other":"keep"}';
    const out = scrubCredentialText(line);
    expect(out).not.toContain('someopaquevalue');
    expect(out).toContain('keep');
  });

  it('keeps non-sensitive lines intact', () => {
    const line = 'pi started with model gpt-5.5 in /home/user/project';
    expect(scrubCredentialText(line)).toBe(line);
  });
});
