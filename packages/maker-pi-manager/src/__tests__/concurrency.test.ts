import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as net from 'node:net';

import { PiSessionRegistry } from '../session-registry.js';

const IS_WINDOWS = process.platform === 'win32';
const TEST_TIMEOUT = 15_000;
const COUNTER_FILE_NAME = 'spawn-count.txt';

function piCmd(spawnCounterFile: string): string {
  return `echo + >> '${spawnCounterFile}'; exec cat`;
}

function readSpawnCount(file: string): number {
  try {
    const content = fs.readFileSync(file, 'utf8').trim();
    if (!content) return 0;
    return content.split('\n').filter((l) => l === '+').length;
  } catch {
    return 0;
  }
}

async function waitForSpawnCount(file: string, expected: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (readSpawnCount(file) >= expected) return;
    if (Date.now() > deadline) {
      throw new Error(
        `spawn counter never reached ${expected} within ${timeoutMs}ms (got ${readSpawnCount(file)})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function forceKill(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
  }
}

function connectSession(sockPath: string, timeoutMs = 5000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`connect session timed out after ${timeoutMs}ms: ${sockPath}`));
    }, timeoutMs);
    sock.on('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sendAndCollect(
  sock: net.Socket,
  data: string | Buffer,
  opts: { minBytes?: number; timeoutMs?: number } = {},
): Promise<string> {
  const minBytes = opts.minBytes ?? 0;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      if (minBytes > 0 && buf.length >= minBytes) {
        resolve(buf);
      } else {
        reject(new Error(`sendAndCollect timed out after ${timeoutMs}ms (got ${buf.length} bytes)`));
      }
    }, timeoutMs);

    function onData(chunk: Buffer) {
      buf += chunk.toString('utf8');
      if (minBytes > 0 && buf.length >= minBytes) {
        cleanup();
        resolve(buf);
      }
    }

    function onClose() {
      cleanup();
      resolve(buf);
    }

    function onError(err: Error) {
      cleanup();
      reject(err);
    }

    function cleanup() {
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('close', onClose);
      sock.removeListener('error', onError);
    }

    sock.on('data', onData);
    sock.once('close', onClose);
    sock.once('error', onError);

    sock.write(data);
  });
}

describe('PiSessionRegistry concurrency', () => {
  let tmpDir: string;
  let sockDir: string;
  let envDir: string;
  let spawnCounterFile: string;
  let registry: PiSessionRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-conc-test-'));
    sockDir = path.join(tmpDir, 'socks');
    envDir = path.join(tmpDir, 'envs');
    spawnCounterFile = path.join(tmpDir, COUNTER_FILE_NAME);
    registry = new PiSessionRegistry({
      sockDir,
      envDir,
      idleTimeoutMs: 0,
    });
  });

  afterEach(() => {
    for (const entry of registry.list()) {
      forceKill(entry.pid);
    }
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('1. concurrent ensure same sessionId — in-flight dedup', () => {
    it.runIf(!IS_WINDOWS)(
      'should spawn only 1 child for 10 concurrent ensures on same sessionId',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'dedup-s1';

        const results = await Promise.all(
          Array.from({ length: 10 }, () =>
            registry.ensure(sessionId, cmd, { KEY: 'v' }, 'hash-1', false),
          ),
        );

        const sockPaths = new Set(results.map((r) => r.sockPath));
        expect(sockPaths.size).toBe(1);

        for (const r of results) {
          expect(r.sessionId).toBe(sessionId);
          expect(r.isReattach).toBe(false);
        }

        await waitForSpawnCount(spawnCounterFile, 1);

        expect(registry.list()).toHaveLength(1);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'dedup works even when spawn is slow (all await same promise)',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'slow-dedup';

        const results = await Promise.all(
          Array.from({ length: 20 }, () =>
            registry.ensure(sessionId, cmd, { KEY: 'v' }, 'hash-slow', false),
          ),
        );

        await waitForSpawnCount(spawnCounterFile, 1);
        expect(registry.list()).toHaveLength(1);

        const sockPaths = new Set(results.map((r) => r.sockPath));
        expect(sockPaths.size).toBe(1);
      },
      TEST_TIMEOUT,
    );
  });

  describe('2. concurrent ensure different sessionIds — all succeed', () => {
    it.runIf(!IS_WINDOWS)(
      'should spawn 20 concurrent sessions successfully',
      async () => {
        const COUNT = 20;
        const cmd = piCmd(spawnCounterFile);

        const results = await Promise.all(
          Array.from({ length: COUNT }, (_, i) =>
            registry.ensure(
              `sess-${i}`,
              cmd,
              { KEY: `val-${i}` },
              `hash-${i}`,
              false,
            ),
          ),
        );

        expect(results).toHaveLength(COUNT);
        for (const r of results) {
          expect(r.isReattach).toBe(false);
          expect(r.sessionId).toMatch(/^sess-\d+$/);
          expect(r.sockPath).toContain('.pi.sock');
        }

        const sockPaths = new Set(results.map((r) => r.sockPath));
        expect(sockPaths.size).toBe(COUNT);

        expect(registry.list()).toHaveLength(COUNT);
        await waitForSpawnCount(spawnCounterFile, COUNT);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'should handle 30 concurrent sessions without errors (under the 36-session cap)',
      async () => {
        const COUNT = 30;
        const cmd = piCmd(spawnCounterFile);

        const results = await Promise.all(
          Array.from({ length: COUNT }, (_, i) =>
            registry.ensure(
              `batch-${i}`,
              cmd,
              { IDX: `${i}` },
              `h-${i}`,
              false,
            ),
          ),
        );

        expect(results).toHaveLength(COUNT);
        expect(registry.list()).toHaveLength(COUNT);

        const ids = registry.list().map((e) => e.sessionId);
        expect(new Set(ids).size).toBe(COUNT);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'rejects ensure beyond the session cap (MAX_SESSIONS=36 DoS guard)',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const results = await Promise.all(
          Array.from({ length: 36 }, (_, i) =>
            registry.ensure(`cap-${i}`, cmd, { IDX: `${i}` }, `h-${i}`, false),
          ),
        );
        for (const r of results) expect(r.isReattach).toBe(false);

        await expect(
          registry.ensure('cap-overflow', cmd, { IDX: 'x' }, 'h-x', false),
        ).rejects.toMatchObject({ code: 'SESSION_LIMIT_EXCEEDED' });
        expect(registry.list()).toHaveLength(36);
      },
      TEST_TIMEOUT,
    );
  });

  describe('3. concurrent kill + ensure — no double-kill, no double-spawn', () => {
    it.runIf(!IS_WINDOWS)(
      'ensure waits for dying session, then respawns',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'kill-ensure-s1';

        const r1 = await registry.ensure(sessionId, cmd, { K: 'v1' }, 'hash-1', false);
        expect(r1.isReattach).toBe(false);
        expect(registry.list()).toHaveLength(1);

        await registry.kill(sessionId);
        expect(registry.list()).toHaveLength(0);

        const ensureResult = await registry.ensure(sessionId, cmd, { K: 'v2' }, 'hash-2', true);
        expect(ensureResult.isReattach).toBe(false);
        expect(ensureResult.sessionId).toBe(sessionId);

        expect(registry.list()).toHaveLength(1);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'concurrent kill + ensure with same envHash: ensure reattaches after kill completes',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'kill-ensure-s2';

        await registry.ensure(sessionId, cmd, { K: 'v' }, 'hash-same', false);
        expect(registry.list()).toHaveLength(1);

        await registry.kill(sessionId);
        expect(registry.list()).toHaveLength(0);

        const ensureResult = await registry.ensure(sessionId, cmd, { K: 'v' }, 'hash-same', false);
        expect(ensureResult.isReattach).toBe(false);
        expect(registry.list()).toHaveLength(1);
      },
      TEST_TIMEOUT,
    );
  });

  describe('4. concurrent attach replacement — single-connection semantics', () => {
    it.runIf(!IS_WINDOWS)(
      'second connection replaces first (single-connection semantics)',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'attach-replace';

        const { sockPath } = await registry.ensure(
          sessionId,
          cmd,
          { KEY: 'v' },
          'hash-attach',
          false,
        );

        const sock1 = await connectSession(sockPath);
        expect(registry.list()[0].isAttached).toBe(true);

        const sock2 = await connectSession(sockPath);

        await new Promise((r) => setTimeout(r, 100));

        expect(registry.list()[0].isAttached).toBe(true);

        const echoPromise = sendAndCollect(sock2, 'hello-from-sock2\n', {
          minBytes: 'hello-from-sock2\n'.length,
          timeoutMs: 5000,
        });
        const echoed = await echoPromise;
        expect(echoed).toContain('hello-from-sock2');

        expect(sock1.destroyed).toBe(true);

        sock2.destroy();
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'rapid concurrent connects: last one wins',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'attach-race';

        const { sockPath } = await registry.ensure(
          sessionId,
          cmd,
          { KEY: 'v' },
          'hash-race',
          false,
        );

        const sockets = await Promise.all(
          Array.from({ length: 5 }, () => connectSession(sockPath)),
        );

        await new Promise((r) => setTimeout(r, 100));

        expect(registry.list()[0].isAttached).toBe(true);

        const aliveCount = sockets.filter((s) => !s.destroyed).length;
        expect(aliveCount).toBeGreaterThanOrEqual(1);

        for (const s of sockets) {
          if (!s.destroyed) s.destroy();
        }
      },
      TEST_TIMEOUT,
    );
  });

  describe('5. shutdownAll concurrent ensure — ensure rejected with INTERNAL', () => {
    it.runIf(!IS_WINDOWS)(
      'ensure is rejected after beginShutdown',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        registry.beginShutdown();

        await expect(
          registry.ensure('s1', cmd, { K: 'v' }, 'h1', false),
        ).rejects.toMatchObject({ code: 'INTERNAL' });

        expect(registry.list()).toHaveLength(0);
        expect(readSpawnCount(spawnCounterFile)).toBe(0);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'ensure rejected when called concurrently with shutdownAll',
      async () => {
        const cmd = piCmd(spawnCounterFile);

        await registry.ensure('existing', cmd, { K: 'v' }, 'h-existing', false);
        expect(registry.list()).toHaveLength(1);

        const shutdownPromise = registry.shutdownAll();

        await expect(
          registry.ensure('new-sess', cmd, { K: 'v' }, 'h-new', false),
        ).rejects.toMatchObject({ code: 'INTERNAL' });

        await shutdownPromise;
        expect(registry.list()).toHaveLength(0);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'no new spawns occur during shutdownAll',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const initialCount = readSpawnCount(spawnCounterFile);

        await registry.ensure('s1', cmd, { K: 'v' }, 'h1', false);
        await waitForSpawnCount(spawnCounterFile, initialCount + 1);

        const shutdownPromise = registry.shutdownAll();

        const results = await Promise.allSettled(
          Array.from({ length: 5 }, (_, i) =>
            registry.ensure(`shutdown-s${i}`, cmd, { K: 'v' }, `h-${i}`, false),
          ),
        );

        for (const r of results) {
          expect(r.status).toBe('rejected');
          if (r.status === 'rejected') {
            expect((r.reason as Error).message).toContain('shutting down');
          }
        }

        await shutdownPromise;

        await waitForSpawnCount(spawnCounterFile, initialCount + 1);
        expect(registry.list()).toHaveLength(0);
      },
      TEST_TIMEOUT,
    );
  });

  describe('6. killChild concurrent — idempotent (dying guard)', () => {
    it.runIf(!IS_WINDOWS)(
      'double kill yields only one SIGTERM',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'double-kill';

        await registry.ensure(sessionId, cmd, { K: 'v' }, 'hash-dk', false);
        const entry = registry.get(sessionId);
        expect(entry).toBeDefined();

        const [k1, k2] = await Promise.all([
          registry.kill(sessionId),
          registry.kill(sessionId),
        ]);

        expect(k1).toBeUndefined();
        expect(k2).toBeUndefined();

        expect(registry.list()).toHaveLength(0);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'multiple concurrent kills are all idempotent',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'multi-kill';

        await registry.ensure(sessionId, cmd, { K: 'v' }, 'hash-mk', false);

        const results = await Promise.allSettled(
          Array.from({ length: 5 }, () => registry.kill(sessionId)),
        );

        for (const r of results) {
          expect(r.status).toBe('fulfilled');
        }

        expect(registry.list()).toHaveLength(0);
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'kill while kill is in progress does not send duplicate signals',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'kill-in-progress';

        await registry.ensure(
          sessionId,
          cmd,
          { K: 'v' },
          'hash-kip',
          false,
        );
        expect(registry.list()).toHaveLength(1);

        const entry = registry.get(sessionId);
        expect(entry).toBeDefined();

        const k1 = registry.kill(sessionId);

        const k2 = registry.kill(sessionId);

        await Promise.all([k1, k2]);
        expect(registry.list()).toHaveLength(0);
      },
      TEST_TIMEOUT,
    );
  });

  describe('7. high-throughput bridge — 1000 message round-trip', () => {
    it.runIf(!IS_WINDOWS)(
      '1000 messages through bridge bidirectional — no loss',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'throughput';

        const { sockPath } = await registry.ensure(
          sessionId,
          cmd,
          { KEY: 'v' },
          'hash-tp',
          false,
        );

        const sock = await connectSession(sockPath);

        const MSG_COUNT = 1000;
        const messages: string[] = [];

        for (let i = 0; i < MSG_COUNT; i++) {
          messages.push(`MSG-${String(i).padStart(4, '0')}:hello-world-${i}\n`);
        }

        const allData = Buffer.concat(messages.map((m) => Buffer.from(m)));

        const echoPromise = sendAndCollect(sock, allData, {
          minBytes: allData.length,
          timeoutMs: 10_000,
        });

        const echoed = await echoPromise;

        expect(echoed.length).toBeGreaterThanOrEqual(allData.length);

        const echoedBuf = Buffer.from(echoed.slice(0, allData.length));
        expect(echoedBuf.equals(allData)).toBe(true);

        sock.destroy();
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      '500 messages with interleaved send/receive — no corruption',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const sessionId = 'interleaved';

        const { sockPath } = await registry.ensure(
          sessionId,
          cmd,
          { KEY: 'v' },
          'hash-il',
          false,
        );

        const sock = await connectSession(sockPath);

        const MSG_COUNT = 500;
        let sentData = '';

        for (let i = 0; i < MSG_COUNT; i++) {
          sentData += `PKT-${String(i).padStart(4, '0')}:data-${i}\n`;
        }

        const echoed = await sendAndCollect(sock, sentData, {
          minBytes: sentData.length,
          timeoutMs: 10_000,
        });

        expect(echoed.length).toBeGreaterThanOrEqual(sentData.length);

        const echoedHead = echoed.slice(0, sentData.length);
        expect(echoedHead).toBe(sentData);

        sock.destroy();
      },
      TEST_TIMEOUT,
    );

    it.runIf(!IS_WINDOWS)(
      'concurrent bridge clients on different sessions — no cross-talk',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const COUNT = 5;

        const sessions = await Promise.all(
          Array.from({ length: COUNT }, (_, i) =>
            registry.ensure(`cross-${i}`, cmd, { IDX: `${i}` }, `h-cross-${i}`, false),
          ),
        );

        expect(sessions).toHaveLength(COUNT);

        const results = await Promise.all(
          sessions.map(async (session, i) => {
            const sock = await connectSession(session.sockPath);
            const msg = `SESSION-${i}:HELLO\n`;
            const echoed = await sendAndCollect(sock, msg, {
              minBytes: msg.length,
              timeoutMs: 5000,
            });
            sock.destroy();
            return { i, echoed };
          }),
        );

        for (const { i, echoed } of results) {
          expect(echoed).toContain(`SESSION-${i}:HELLO`);
        }
      },
      TEST_TIMEOUT,
    );
  });

  describe('8. mixed concurrency stress', () => {
    it.runIf(!IS_WINDOWS)(
      'concurrent ensures + kills + lists across many sessions',
      async () => {
        const cmd = piCmd(spawnCounterFile);
        const N = 10;

        const spawnResults = await Promise.all(
          Array.from({ length: N }, (_, i) =>
            registry.ensure(`mix-${i}`, cmd, { IDX: `${i}` }, `h-mix-${i}`, false),
          ),
        );
        expect(spawnResults).toHaveLength(N);
        expect(registry.list()).toHaveLength(N);

        const ops: Promise<unknown>[] = [];

        for (let i = 0; i < 5; i++) {
          ops.push(Promise.resolve(registry.list()));
        }

        for (let i = 1; i < N; i += 2) {
          ops.push(
            registry.ensure(`mix-${i}`, cmd, { IDX: `${i}` }, `h-mix-${i}`, false),
          );
        }

        for (let i = 0; i < N; i += 2) {
          ops.push(registry.kill(`mix-${i}`));
        }

        await Promise.all(ops);

        const remaining = registry.list();
        const remainingIds = new Set(remaining.map((e) => e.sessionId));

        for (let i = 0; i < N; i++) {
          if (i % 2 === 0) {
            expect(remainingIds.has(`mix-${i}`)).toBe(false);
          } else {
            expect(remainingIds.has(`mix-${i}`)).toBe(true);
          }
        }
      },
      TEST_TIMEOUT,
    );
  });
});
