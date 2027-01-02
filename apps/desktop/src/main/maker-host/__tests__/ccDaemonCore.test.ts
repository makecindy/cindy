import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult, RemoteHost } from '@cindy/maker-remote-ssh';
import { ensureCcDaemon } from '../ccDaemonCore.js';

const execFileAsync = promisify(execFile);

function makeLogger() {
  return {
    info: vi.fn(),
    debug: vi.fn(),
  };
}

function makeExecResult(exitCode: number, stdout: string, stderr = ''): ExecResult {
  return { exitCode, stdout, stderr, signal: null };
}

function buildFakeDaemonBundleSource(): string {
  return [
    "import { spawn } from 'node:child_process';",
    "import * as fs from 'node:fs';",
    "import * as net from 'node:net';",
    "import * as path from 'node:path';",
    '',
    'const args = process.argv.slice(2);',
    'const socketIdx = args.indexOf("--socket");',
    'const logIdx = args.indexOf("--log-file");',
    'const socketPath = socketIdx >= 0 ? args[socketIdx + 1] : "";',
    'const logFile = logIdx >= 0 ? args[logIdx + 1] : "";',
    'const detach = args.includes("--detach");',
    'const inner = args.includes("--inner");',
    'const historyPath = path.join(path.dirname(socketPath), "spawn-history.log");',
    '',
    'if (detach && !inner) {',
    '  const logFd = fs.openSync(logFile, "a");',
    '  const child = spawn(',
    '    process.execPath,',
    '    [process.argv[1], "daemon", "--socket", socketPath, "--inner"],',
    '    { detached: true, stdio: ["ignore", logFd, logFd], env: process.env },',
    '  );',
    '  child.unref();',
    '  fs.closeSync(logFd);',
    '  fs.appendFileSync(historyPath, `${child.pid}\\n`);',
    '  process.stdout.write(`${child.pid}\\n`, () => process.exit(0));',
    '} else if (inner) {',
    '  const delayMs = Number(process.env.FAKE_DAEMON_LISTEN_DELAY_MS ?? "150");',
    '  const server = net.createServer((sock) => {',
    '    sock.end(`${JSON.stringify({ pid: process.pid })}\\n`);',
    '  });',
    '  const startListen = () => {',
    '    try { fs.rmSync(socketPath, { force: true }); } catch {}',
    '    server.listen(socketPath);',
    '  };',
    '  if (delayMs > 0) setTimeout(startListen, delayMs);',
    '  else startListen();',
    '  const shutdown = () => { server.close(() => process.exit(0)); };',
    '  process.on("SIGTERM", shutdown);',
    '  process.on("SIGINT", shutdown);',
    '}',
  ].join('\n');
}

async function probeSocketOwnerPid(sockPath: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let buf = '';
    sock.setTimeout(3_000, () => {
      sock.destroy();
      reject(new Error(`timed out reading owner pid from ${sockPath}`));
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const parsed = JSON.parse(buf.slice(0, nl)) as { pid: number };
        sock.destroy();
        resolve(parsed.pid);
      }
    });
    sock.on('error', reject);
  });
}

function killPidBestEffort(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
  }
}

describe('ensureCcDaemon in-process coalescing', () => {
  it('coalesces concurrent calls sharing the same host id even across distinct wrapper objects', async () => {
    let probeCount = 0;
    let spawnCount = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });

    const exec: RemoteHost['exec'] = async (_cmd, opts) => {
      if (opts?.label === 'cc-mgr-probe') {
        probeCount += 1;
        await probeGate;
        return makeExecResult(0, 'MISSING\n');
      }
      if (opts?.label === 'cc-mgr-spawn') {
        spawnCount += 1;
        return makeExecResult(0, 'STARTED\n');
      }
      if (opts?.label === 'cc-mgr-sock-check') {
        return makeExecResult(0, 'READY\n');
      }
      return makeExecResult(0, '');
    };

    const hostWrapperA: Pick<RemoteHost, 'id' | 'exec'> = { id: 'host-coalesce-1', exec };
    const hostWrapperB: Pick<RemoteHost, 'id' | 'exec'> = { id: 'host-coalesce-1', exec };
    const log = makeLogger();

    const p1 = ensureCcDaemon(hostWrapperA, log);
    const p2 = ensureCcDaemon(hostWrapperB, log);
    releaseProbe();
    await Promise.all([p1, p2]);

    expect(probeCount).toBe(1);
    expect(spawnCount).toBe(1);
  });

  it('runs concurrent calls independently for different host ids', async () => {
    let probeCount = 0;
    let spawnCount = 0;
    let bothEntered!: () => void;
    const allProbesEntered = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });

    const makeExec = (): RemoteHost['exec'] => async (_cmd, opts) => {
      if (opts?.label === 'cc-mgr-probe') {
        probeCount += 1;
        if (probeCount === 2) bothEntered();
        await allProbesEntered;
        return makeExecResult(0, 'MISSING\n');
      }
      if (opts?.label === 'cc-mgr-spawn') {
        spawnCount += 1;
        return makeExecResult(0, 'STARTED\n');
      }
      if (opts?.label === 'cc-mgr-sock-check') {
        return makeExecResult(0, 'READY\n');
      }
      return makeExecResult(0, '');
    };

    const log = makeLogger();
    await Promise.all([
      ensureCcDaemon({ id: 'host-indep-a', exec: makeExec() }, log),
      ensureCcDaemon({ id: 'host-indep-b', exec: makeExec() }, log),
    ]);

    expect(probeCount).toBe(2);
    expect(spawnCount).toBe(2);
  });

  it('clears the in-flight entry after a failed spawn so a later retry succeeds', async () => {
    let attempt = 0;
    let spawnCount = 0;

    const host: Pick<RemoteHost, 'id' | 'exec'> = {
      id: 'host-retry-after-fail',
      exec: async (_cmd, opts) => {
        if (opts?.label === 'cc-mgr-probe') {
          return makeExecResult(0, 'MISSING\n');
        }
        if (opts?.label === 'cc-mgr-spawn') {
          attempt += 1;
          spawnCount += 1;
          if (attempt === 1) {
            return makeExecResult(1, '', 'SPAWN_FAILED: synthetic boom\n');
          }
          return makeExecResult(0, 'STARTED\n');
        }
        if (opts?.label === 'cc-mgr-sock-check') {
          return makeExecResult(0, 'READY\n');
        }
        return makeExecResult(0, '');
      },
    };

    const log = makeLogger();
    await expect(ensureCcDaemon(host, log)).rejects.toThrow('cc-mgr daemon spawn failed');
    await expect(ensureCcDaemon(host, log)).resolves.toBeUndefined();
    expect(spawnCount).toBe(2);
  });
});

describe.skipIf(process.platform === 'win32')('ensureCcDaemon remote lock and recovery', () => {
  const tempHomes: string[] = [];

  afterEach(async () => {
    while (tempHomes.length > 0) {
      const home = tempHomes.pop()!;
      const ccMgrDir = path.join(home, '.xdt-server', 'v1', 'cc-manager');
      const pidFiles = [
        path.join(ccMgrDir, 'spawn-history.log'),
        path.join(ccMgrDir, 'cc-mgr.pid'),
      ];
      for (const file of pidFiles) {
        try {
          const content = await fs.readFile(file, 'utf8');
          for (const line of content.split(/\r?\n/)) {
            const pid = Number(line.trim());
            if (Number.isInteger(pid) && pid > 0) killPidBestEffort(pid);
          }
        } catch {
        }
      }
      await fs.rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function setupRemoteHome(): Promise<{
    home: string;
    ccMgrDir: string;
    pidPath: string;
    sockPath: string;
    lockDir: string;
    historyPath: string;
  }> {
    const baseTmp = path.join(os.tmpdir(), 'cc-XXXXXX', '.xdt-server', 'v1', 'cc-manager', 'cc-mgr.sock').length <= 100
      ? os.tmpdir()
      : '/tmp';
    const home = await fs.mkdtemp(path.join(baseTmp, 'cc-'));
    tempHomes.push(home);
    const nodeBinDir = path.join(home, '.xdt-server', 'v1', 'node', 'bin');
    const ccMgrDir = path.join(home, '.xdt-server', 'v1', 'cc-manager');
    await fs.mkdir(nodeBinDir, { recursive: true });
    await fs.mkdir(ccMgrDir, { recursive: true });
    const nodeShimPath = path.join(nodeBinDir, 'node');
    await fs.writeFile(
      nodeShimPath,
      `#!/bin/sh\nexec '${process.execPath.replace(/'/g, `'\\''`)}' "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.writeFile(path.join(ccMgrDir, 'cc-mgr.mjs'), buildFakeDaemonBundleSource(), 'utf8');
    return {
      home,
      ccMgrDir,
      pidPath: path.join(ccMgrDir, 'cc-mgr.pid'),
      sockPath: path.join(ccMgrDir, 'cc-mgr.sock'),
      lockDir: path.join(ccMgrDir, 'cc-mgr.spawn.lock'),
      historyPath: path.join(ccMgrDir, 'spawn-history.log'),
    };
  }

  function makeBashHost(
    id: string,
    home: string,
    extraEnv: Record<string, string> = {},
  ): Pick<RemoteHost, 'id' | 'exec'> {
    return {
      id,
      exec: async (command, opts) => {
        try {
          const { stdout, stderr } = await execFileAsync('bash', ['-c', command], {
            env: { ...process.env, HOME: home, ...extraEnv },
            timeout: opts?.timeoutMs ?? 15_000,
          });
          return makeExecResult(0, stdout, stderr);
        } catch (err) {
          const e = err as { code?: number | string; stdout?: string; stderr?: string; signal?: string | null };
          if (typeof e.code === 'number') {
            return {
              exitCode: e.code,
              stdout: e.stdout ?? '',
              stderr: e.stderr ?? '',
              signal: e.signal ?? null,
            };
          }
          throw err;
        }
      },
    };
  }

  async function readSpawnedPids(historyPath: string): Promise<number[]> {
    const raw = await fs.readFile(historyPath, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  }

  it('spawns only one daemon and preserves socket/PID consistency when two separate clients race', async () => {
    const remote = await setupRemoteHome();
    const clientA = makeBashHost('remote-race-client-a', remote.home, { FAKE_DAEMON_LISTEN_DELAY_MS: '180' });
    const clientB = makeBashHost('remote-race-client-b', remote.home, { FAKE_DAEMON_LISTEN_DELAY_MS: '180' });
    const log = makeLogger();

    await Promise.all([
      ensureCcDaemon(clientA, log),
      ensureCcDaemon(clientB, log),
    ]);

    const spawnedPids = await readSpawnedPids(remote.historyPath);
    expect(spawnedPids).toHaveLength(1);

    const recordedPid = Number((await fs.readFile(remote.pidPath, 'utf8')).trim());
    expect(recordedPid).toBe(spawnedPids[0]);

    const ownerPid = await probeSocketOwnerPid(remote.sockPath);
    expect(ownerPid).toBe(spawnedPids[0]);

    await expect(fs.stat(remote.lockDir)).rejects.toThrow();
  });

  it('does not spawn a second daemon when a slow-starting daemon outlasts the first socket wait window', async () => {
    const remote = await setupRemoteHome();
    let releaseClientB!: () => void;
    const clientBGate = new Promise<void>((resolve) => {
      releaseClientB = resolve;
    });

    const baseClientA = makeBashHost('remote-slow-client-a', remote.home, {
      FAKE_DAEMON_LISTEN_DELAY_MS: '1200',
    });
    const clientA: Pick<RemoteHost, 'id' | 'exec'> = {
      id: baseClientA.id,
      exec: async (command, opts) => {
        const res = await baseClientA.exec(command, opts);
        if (opts?.label === 'cc-mgr-spawn') {
          releaseClientB();
        }
        return res;
      },
    };
    const clientB = makeBashHost('remote-slow-client-b', remote.home, {
      FAKE_DAEMON_LISTEN_DELAY_MS: '1200',
    });

    const timing = { sockWaitTicks: 3, startingWaitTicks: 2, readyTimeoutMs: 5_000 };
    const log = makeLogger();
    const pA = ensureCcDaemon(clientA, log, timing);
    const pB = clientBGate.then(() => ensureCcDaemon(clientB, log, timing));
    await Promise.all([pA, pB]);

    const spawnedPids = await readSpawnedPids(remote.historyPath);
    expect(spawnedPids).toHaveLength(1);

    const recordedPid = Number((await fs.readFile(remote.pidPath, 'utf8')).trim());
    expect(recordedPid).toBe(spawnedPids[0]);

    const ownerPid = await probeSocketOwnerPid(remote.sockPath);
    expect(ownerPid).toBe(spawnedPids[0]);

    await expect(fs.stat(remote.lockDir)).rejects.toThrow();
  });

  it('recovers from a stale remote lock directory owned by a dead PID', async () => {
    const remote = await setupRemoteHome();
    await fs.mkdir(remote.lockDir, { recursive: true });
    await fs.writeFile(path.join(remote.lockDir, 'pid'), '99999999\n', 'utf8');
    await fs.writeFile(path.join(remote.lockDir, 'ts'), `${Math.floor(Date.now() / 1000)}\n`, 'utf8');

    const client = makeBashHost('remote-stale-dead-pid', remote.home, { FAKE_DAEMON_LISTEN_DELAY_MS: '50' });
    await ensureCcDaemon(client, makeLogger());

    const spawnedPids = await readSpawnedPids(remote.historyPath);
    expect(spawnedPids).toHaveLength(1);
    expect(Number((await fs.readFile(remote.pidPath, 'utf8')).trim())).toBe(spawnedPids[0]);
    expect(await probeSocketOwnerPid(remote.sockPath)).toBe(spawnedPids[0]);
    await expect(fs.stat(remote.lockDir)).rejects.toThrow();
  });

  it('recovers from an empty abandoned remote lock directory without a pid file', async () => {
    const remote = await setupRemoteHome();
    await fs.mkdir(remote.lockDir, { recursive: true });

    const client = makeBashHost('remote-stale-empty-lock', remote.home, { FAKE_DAEMON_LISTEN_DELAY_MS: '50' });
    await ensureCcDaemon(client, makeLogger());

    const spawnedPids = await readSpawnedPids(remote.historyPath);
    expect(spawnedPids).toHaveLength(1);
    expect(Number((await fs.readFile(remote.pidPath, 'utf8')).trim())).toBe(spawnedPids[0]);
    expect(await probeSocketOwnerPid(remote.sockPath)).toBe(spawnedPids[0]);
    await expect(fs.stat(remote.lockDir)).rejects.toThrow();
  });

  it('recovers from an expired remote lock directory even when the recorded PID is alive', async () => {
    const remote = await setupRemoteHome();
    await fs.mkdir(remote.lockDir, { recursive: true });
    await fs.writeFile(path.join(remote.lockDir, 'pid'), `${process.pid}\n`, 'utf8');
    await fs.writeFile(path.join(remote.lockDir, 'ts'), `${Math.floor(Date.now() / 1000) - 120}\n`, 'utf8');

    const client = makeBashHost('remote-stale-expired-ts', remote.home, { FAKE_DAEMON_LISTEN_DELAY_MS: '50' });
    await ensureCcDaemon(client, makeLogger());

    const spawnedPids = await readSpawnedPids(remote.historyPath);
    expect(spawnedPids).toHaveLength(1);
    expect(Number((await fs.readFile(remote.pidPath, 'utf8')).trim())).toBe(spawnedPids[0]);
    expect(await probeSocketOwnerPid(remote.sockPath)).toBe(spawnedPids[0]);
    await expect(fs.stat(remote.lockDir)).rejects.toThrow();
  });
});
