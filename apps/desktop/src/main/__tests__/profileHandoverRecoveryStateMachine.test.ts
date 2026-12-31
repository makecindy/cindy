import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';

const polling = vi.hoisted(() => ({ waiting: 0, pause: (ms: number) => ms }));
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: <T>(ms = 1, value?: T, options?: { signal?: AbortSignal }) => new Promise<T | undefined>((resolve, reject) => {
    const signal = options?.signal;
    polling.waiting++;
    const stop = () => { polling.waiting--; clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const abort = () => { stop(); reject(signal!.reason as Error); };
    const timer = setTimeout(() => { stop(); resolve(value); }, polling.pause(ms));
    signal?.addEventListener('abort', abort, { once: true });
  }),
}));

import {
  acquireHostAdmission, AdmissionError, isHostProfileAdopted,
} from '@cindy/maker-core/handover-gate';
import {
  cutoverProof, cutoverScope, cutoverSocket, proofMatches, publishWindowsTransportClose, recordedCutoverScope, recordedFileIdentity,
  type CutoverEndpoint,
} from '../host-cutover-launch';
import { cutoverProofV2, parseCutoverReleaseIdentity } from '../hostReleaseIdentityCore';
import { explainMissingHost } from '../handoverFailureCore';
import { linuxCutoverPaths, publishLinuxRecord, publishLinuxRetirement, readLinuxCutover } from '../linuxCutoverBinding';
import { recoveryMessage, recoveryStage, unavailableHost } from '../profileHandoverRecovery';
import {
  createProfileHandoverLauncher, managedBinding, managedRoute, readManagedReceipt, runManagedCoordinator, switchedByPackagedHost,
  type ProfileHandoverPorts,
} from '../profileHandoverLauncher';
import { spawnNotStartedError } from '../profileHandoverRecoveryCore';

const posixOwnership = (() => {
  if (typeof process.getuid !== 'function') return false;
  const probe = realpathSync.native(mkdtempSync(join(tmpdir(), 'cutover-posix-probe-')));
  try {
    const file = join(probe, 'receipt');
    writeFileSync(file, '', { mode: 0o600 });
    const uid = BigInt(process.getuid());
    const fileStat = lstatSync(file, { bigint: true });
    const dirStat = lstatSync(probe, { bigint: true });
    return fileStat.uid === uid && dirStat.uid === uid && !(fileStat.mode & 0o077n) && !(dirStat.mode & 0o022n);
  } finally { rmSync(probe, { recursive: true, force: true }); }
})();
const posixReceipt = it.skipIf(!posixOwnership);
const linuxOwnedDirectory = it.skipIf(!posixOwnership || process.getuid?.() === 0);

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  polling.waiting = 0;
  polling.pause = ms => ms;
  for (const close of dispose.splice(0).reverse()) await close();
});

type CutoverGate = {
  verifyRetirement(profile: string, lockedWalIndex?: () => undefined, hostOwned?: boolean): Promise<void>;
  sealRetirement?(): void;
};

async function exitedChild(code = 0) {
  const child = spawn(process.execPath, ['-e', `process.exit(${code})`], { stdio: 'ignore' });
  await once(child, 'exit');
  return child;
}

async function createCutoverFixture(platform: 'win32' | 'darwin' | 'linux') {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), `cutover-rec-${platform}-`)));
  const region = platform === 'linux' ? 'cn' as const : 'global' as const;
  const paths = linuxCutoverPaths(appData, region);
  const { source } = paths;
  const target = platform === 'linux' ? paths.target : source;
  const file = join(source, 'handover-reboot.sqlite');
  const registry = join(source, '.dev-instances');
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  dispose.push(() => {
    if (platform === 'linux') try { chmodSync(registry, 0o700); } catch {}
    rmSync(appData, { recursive: true, force: true });
  });
  if (platform === 'linux') mkdirSync(target, { recursive: true, mode: 0o700 });
  const boot1 = `${platform}:${randomUUID()}`;
  const machine = 'c'.repeat(64);
  if (platform === 'win32') {
    publishWindowsTransportClose(source, boot1, 'owner-win', 5, () => {});
  } else if (platform === 'darwin') {
    writeFileSync(file, '', { mode: 0o600 });
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
      db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)')
        .run(randomBytes(24).toString('hex'), boot1, recordedCutoverScope(source), recordedFileIdentity(file), 'owner-mac', 7);
    } finally { db.close(); }
  } else {
    publishLinuxRetirement(paths, source, boot1, 'owner-linux', 3);
  }

  const state = {
    boot: boot1,
    bootType: 0,
    started: Date.now() - 1_000,
    quietSinceBoot: true,
    writers: [] as number[],
    held: true,
    version: '1.2.3',
    commit: undefined as string | undefined,
  };

  async function openGate() {
    if (platform === 'win32') {
      const alive = new AbortController();
      const assertCurrent = () => { alive.signal.throwIfAborted(); expect(state.held).toBe(true); };
      const probes = {
        boot: async () => ({ boot: state.boot, machine }),
        async acquire() {
          return { singletonPid: 77, signal: alive.signal, assertCurrent, async release() { alive.abort(); } };
        },
        async inspect() { return { started: state.started, singleton: '123', bootType: state.bootType, writers: state.writers }; },
      };
      const { captureWindowsStartup, openWindowsCutover } = await vi.importActual<{
        captureWindowsStartup(root: string, ports: typeof probes): Promise<unknown>;
        openWindowsCutover(root: string, snapshot: unknown, monitor: () => unknown): Promise<{
          release(): Promise<void>;
          cutover: CutoverGate;
        }>;
      }>('../../../../host/src/agent/windows-production-cutover');
      return openWindowsCutover(source, await captureWindowsStartup(source, probes),
        () => ({ assertCurrent, signal: alive.signal, close() { alive.abort(); } }));
    }
    if (platform === 'darwin') {
      const { openRebootWitness } = await vi.importActual<{ openRebootWitness(path: string): { close(): void } }>(
        '../../../../host/src/agent/reboot-witness');
      const { prepareRetirementCutover } = await vi.importActual<{
        prepareRetirementCutover(input: unknown): Promise<CutoverGate>;
      }>('../../../../host/src/agent/retirement-coordinator');
      const witness = openRebootWitness(source);
      const cutover = await prepareRetirementCutover({
        target: source,
        witness,
        readBoot: async () => ({ machine, boot: state.boot }),
        barrier: {
          assertCurrent() { expect(state.held).toBe(true); },
          writers: async () => ({ complete: true, pids: [...state.writers] }),
          observedTreeExited: async () => false,
          assertRebootWindowCovered() {
            const retired = readManagedReceipt(file, false).transport;
            if (!state.quietSinceBoot || retired.boot === state.boot) throw new AdmissionError('WRITER_RESTART_REQUIRED');
          },
          transports: async () => ({ telegram: 'closed', discord: 'closed', feishu: 'closed' }),
        },
      });
      return { cutover, async release() { witness.close(); } };
    }
    return {
      cutover: {
        async verifyRetirement() {
          if (readLinuxCutover(paths).boot === state.boot) throw new AdmissionError('WRITER_RESTART_REQUIRED');
        },
        sealRetirement() {
          const record = join(paths.receipt, 'registry');
          mkdirSync(record, { recursive: true, mode: 0o700 });
          chmodSync(registry, 0o500);
          publishLinuxRecord(join(record, 'sealed'), {
            receipt: readLinuxCutover(paths).id,
            ctime: String(lstatSync(registry, { bigint: true }).ctimeNs),
          });
        },
      } as CutoverGate,
      async release() {},
    };
  }

  const context = () => ({
    packaged: true,
    managed: true,
    windowsEnabled: platform === 'win32',
    platform,
    version: state.version,
    ...(state.commit ? { commit: state.commit } : {}),
    region,
    appData,
    source,
    boot: state.boot,
    machine,
  });

  const liveClosers: Array<() => Promise<void>> = [];
  const startLiveServer = async (endpoint: CutoverEndpoint) => {
    const token = randomUUID();
    const scope = cutoverScope(target);
    const release = parseCutoverReleaseIdentity(endpoint);
    const proof = (role: 'client' | 'host', nonce: string) => release
      ? cutoverProofV2(token, role, scope, endpoint, release, nonce) : cutoverProof(token, role, scope, endpoint, nonce);
    writeFileSync(join(target, 'host-api-token'), token);
    const server = createServer((req, res) => {
      const nonce = String(req.headers['x-cindy-challenge']);
      if (!proofMatches(req.headers['x-cindy-proof'], proof('client', nonce))) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(204, { 'x-cindy-proof': proof('host', nonce), ...(release ? { 'x-cindy-cutover-version': '2' } : {}) }).end();
    });
    const sock = cutoverSocket(scope, endpoint.instanceId);
    server.listen(sock);
    await once(server, 'listening');
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
      rmSync(sock, { force: true });
    };
    liveClosers.push(close);
    dispose.push(close);
    writeFileSync(join(target, 'host-endpoint.json'), JSON.stringify(endpoint));
    return close;
  };

  async function runPreflight(binding: string, retiredPid: number) {
    return runManagedCoordinator(context(), retiredPid, binding, {
      async preflight() {
        const gate = await openGate();
        try {
          await gate.cutover.verifyRetirement(target);
          return 1;
        } catch (err) {
          return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1;
        } finally { await gate.release(); }
      },
      async start() { throw new Error('unexpected start'); },
    });
  }

  async function admitAndServe(endpoint: CutoverEndpoint) {
    const gate = await openGate();
    let lease: { release(): void } | undefined;
    try {
      const occ = await acquireHostAdmission(target, {
        verifyRetirement: p => gate.cutover.verifyRetirement(p),
        fenceDatabases: async () => {},
        sealRetirement: () => gate.cutover.sealRetirement?.(),
      }, true);
      lease = occ;
      dispose.push(() => occ.release());
    } finally { await gate.release(); }
    const closeServer = await startLiveServer(endpoint);
    return {
      async crash(keepStaleEndpoint = false) {
        await closeServer();
        lease?.release();
        if (!keepStaleEndpoint) rmSync(join(target, 'host-endpoint.json'), { force: true });
      },
    };
  }

  async function stopTakeoverEarly(changed?: () => void) {
    const gate = await openGate();
    const locked = () => undefined;
    try {
      const stopped = await acquireHostAdmission(target, {
        verifyRetirement: (root, hostOwned) => gate.cutover.verifyRetirement(root, locked, hostOwned),
        fenceDatabases: async () => { changed?.(); },
        sealRetirement() {
          gate.cutover.sealRetirement?.();
          throw new Error('the power went out');
        },
      }, true).catch((error: unknown) => error);
      if (changed) expect(stopped).toMatchObject({ code: 'WRITER_RESTART_REQUIRED' });
      expect(recoveryStage(unavailableHost(target))).toBe('PENDING');
      expect(isHostProfileAdopted(target)).toBe(true);
    } finally { await gate.release(); }
  }

  return { appData, paths, source, target, file, state, context, openGate, runPreflight, admitAndServe, stopTakeoverEarly, startLiveServer };
}

it('G1 Windows: adopted abnormal exit with fresh witness returns REBOOT, passes managedRoute(REBOOT), survives BootType=1 repeat, and recovers on BootType=0', async () => {
  const f = await createCutoverFixture('win32');
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');

  f.state.boot = 'win32:' + randomUUID();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  const ep1 = { instanceId: randomUUID(), pid: process.pid + 42001, baseUrl: 'http://127.0.0.1:42001' };
  let live1: { crash(keepStale?: boolean): Promise<void> } | undefined;
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      live1 = await f.admitAndServe(ep1);
      return { pid: ep1.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(isHostProfileAdopted(f.target)).toBe(true);

  await live1!.crash(true);
  expect(await managedRoute(f.context())).toBe('coordinate');

  const exit75 = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await f.openGate();
      let code = 1;
      try { await gate.cutover.verifyRetirement(f.target); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      finally { await gate.release(); }
      expect(code).toBe(75);
      return exit75;
    },
  })).toBe('REBOOT');

  const routeErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(routeErr).toBeInstanceOf(AdmissionError);
  expect(recoveryMessage(routeErr, k => k)).toContain('[PH-REBOOT]');

  f.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 1;
  const exit75Fast = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await f.openGate();
      let code = 1;
      try { await gate.cutover.verifyRetirement(f.target); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      finally { await gate.release(); }
      expect(code).toBe(75);
      return exit75Fast;
    },
  })).toBe('REBOOT');
  const routeErrFast = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(routeErrFast, k => k)).toContain('[PH-REBOOT]');

  f.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 0;
  const ep2 = { instanceId: randomUUID(), pid: process.pid + 42002, baseUrl: 'http://127.0.0.1:42002' };
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      await f.admitAndServe(ep2);
      return { pid: ep2.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(await managedRoute(f.context())).toBe('attach');
  const forgedAfterAttach = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(forgedAfterAttach, k => k)).not.toContain('[PH-REBOOT]');
});

posixReceipt('G1 macOS: adopted abnormal exit with fresh reboot witness returns REBOOT and recovers after reboot', async () => {
  const f = await createCutoverFixture('darwin');
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');
  f.state.boot = 'darwin:' + randomUUID();
  const ep1 = { instanceId: randomUUID(), pid: process.pid + 42011, baseUrl: 'http://127.0.0.1:42011' };
  let live1: { crash(keepStale?: boolean): Promise<void> } | undefined;
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      live1 = await f.admitAndServe(ep1);
      return { pid: ep1.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  await live1!.crash(false);

  const exit75 = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await f.openGate();
      try { await gate.cutover.verifyRetirement(f.target); }
      catch (err) { expect(err).toBeInstanceOf(AdmissionError); }
      finally { await gate.release(); }
      return exit75;
    },
  })).toBe('REBOOT');
  const routeErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(routeErr, k => k)).toContain('[PH-REBOOT]');

  f.state.boot = 'darwin:' + randomUUID();
  const ep2 = { instanceId: randomUUID(), pid: process.pid + 42012, baseUrl: 'http://127.0.0.1:42012' };
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      await f.admitAndServe(ep2);
      return { pid: ep2.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(await managedRoute(f.context())).toBe('attach');
});

posixReceipt('G1 macOS: adopted abnormal exit survives quietSinceBoot=false repeat across reboot and recovers on clean reboot', async () => {
  const f = await createCutoverFixture('darwin');
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');
  f.state.boot = 'darwin:' + randomUUID();
  const ep1 = { instanceId: randomUUID(), pid: process.pid + 42013, baseUrl: 'http://127.0.0.1:42013' };
  let live1: { crash(keepStale?: boolean): Promise<void> } | undefined;
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      live1 = await f.admitAndServe(ep1);
      return { pid: ep1.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  await live1!.crash(false);

  const exit75 = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await f.openGate();
      try { await gate.cutover.verifyRetirement(f.target); }
      catch (err) { expect(err).toBeInstanceOf(AdmissionError); }
      finally { await gate.release(); }
      return exit75;
    },
  })).toBe('REBOOT');
  const routeErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(routeErr, k => k)).toContain('[PH-REBOOT]');

  f.state.boot = 'darwin:' + randomUUID();
  f.state.quietSinceBoot = false;
  const exit75Unquiet = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await f.openGate();
      let code = 1;
      try { await gate.cutover.verifyRetirement(f.target); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      finally { await gate.release(); }
      expect(code).toBe(75);
      return exit75Unquiet;
    },
  })).toBe('REBOOT');
  const routeErrUnquiet = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(routeErrUnquiet, k => k)).toContain('[PH-REBOOT]');

  f.state.boot = 'darwin:' + randomUUID();
  f.state.quietSinceBoot = true;
  const ep2 = { instanceId: randomUUID(), pid: process.pid + 42014, baseUrl: 'http://127.0.0.1:42014' };
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      await f.admitAndServe(ep2);
      return { pid: ep2.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(await managedRoute(f.context())).toBe('attach');
});

it('G1 negative controls: never enters REBOOT on bare exit 75, forged witness, clean row, signal kill or exit 1', async () => {
  const f = await createCutoverFixture('win32');
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');
  f.state.boot = 'win32:' + randomUUID();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  const ep1 = { instanceId: randomUUID(), pid: process.pid + 42021, baseUrl: 'http://127.0.0.1:42021' };
  let live1: { crash(keepStale?: boolean): Promise<void> } | undefined;
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      live1 = await f.admitAndServe(ep1);
      return { pid: ep1.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  await live1!.crash(false);

  const bare75 = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { return bare75; },
  })).toBe('VERIFY');

  const exit1 = await exitedChild(1);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { return exit1; },
  })).toBe('VERIFY');

  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { return { pid: process.pid + 42022, exitCode: null, signalCode: 'SIGKILL' }; },
  })).toBe('VERIFY');

  const gate = await f.openGate();
  try { await gate.cutover.verifyRetirement(f.target); } catch {} finally { await gate.release(); }
  const db = new DatabaseSync(f.file);
  try { db.exec("UPDATE windows_reboot SET clean = 'already-clean-id' WHERE id=1"); } finally { db.close(); }
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { return bare75; },
  })).toBe('VERIFY');

  const db2 = new DatabaseSync(f.file);
  try { db2.exec('UPDATE windows_reboot SET clean = NULL WHERE id=1'); } finally { db2.close(); }
  const forgedRoute = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  expect(forgedRoute).toBeInstanceOf(Error);
  expect(forgedRoute.message).toBe('HANDOVER_UNVERIFIED');
  expect(recoveryStage(forgedRoute)).toBeUndefined();

  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { return bare75; },
  })).toBe('REBOOT');

  const otherVersion = await managedRoute({ ...f.context(), version: '9.9.9' }, 'REBOOT').catch(e => e);
  expect(recoveryStage(otherVersion)).toBe('REBOOT');
});

it('G2 Windows Fast Startup BootType=1 allows safe REBOOT repeat and full BootType=0 cold reboot admits once', async () => {
  const f = await createCutoverFixture('win32');
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');

  f.state.boot = 'win32:' + randomUUID();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 1;

  for (let attempt = 0; attempt < 2; attempt++) {
    const exit75 = await exitedChild(75);
    expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
      async preflight() { throw new Error('unexpected preflight'); },
      async start() {
        const gate = await f.openGate();
        let code = 1;
        try { await gate.cutover.verifyRetirement(f.target); }
        catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
        finally { await gate.release(); }
        expect(code).toBe(75);
        return exit75;
      },
    })).toBe('REBOOT');
    expect(isHostProfileAdopted(f.target)).toBe(false);
    const routeErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
    expect(recoveryMessage(routeErr, k => k)).toContain('[PH-REBOOT]');
  }

  f.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 0;
  const ep = { instanceId: randomUUID(), pid: process.pid + 42031, baseUrl: 'http://127.0.0.1:42031' };
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      await f.admitAndServe(ep);
      return { pid: ep.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(isHostProfileAdopted(f.target)).toBe(true);
});

posixReceipt('G2 macOS quietSinceBoot=false with unchanged fingerprint returns REBOOT and succeeds after clean reboot', async () => {
  const f = await createCutoverFixture('darwin');
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');

  f.state.boot = 'darwin:' + randomUUID();
  f.state.quietSinceBoot = false;
  const exit75 = await exitedChild(75);
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await f.openGate();
      let code = 1;
      try { await gate.cutover.verifyRetirement(f.target); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      finally { await gate.release(); }
      expect(code).toBe(75);
      return exit75;
    },
  })).toBe('REBOOT');
  expect(isHostProfileAdopted(f.target)).toBe(false);

  f.state.boot = 'darwin:' + randomUUID();
  f.state.quietSinceBoot = true;
  const ep = { instanceId: randomUUID(), pid: process.pid + 42041, baseUrl: 'http://127.0.0.1:42041' };
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      await f.admitAndServe(ep);
      return { pid: ep.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(isHostProfileAdopted(f.target)).toBe(true);
});

const packagedSwitchStaysKnown = async (platform: 'win32' | 'darwin' | 'linux') => {
  const f = await createCutoverFixture(platform);
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());
  expect(switchedByPackagedHost(f.context())).toBe(false);
  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');
  f.state.boot = platform + ':' + randomUUID();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  const endpoint = { instanceId: randomUUID(), pid: process.pid + 42091, baseUrl: 'http://127.0.0.1:42091' };
  let live: { crash(): Promise<void> } | undefined;
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      live = await f.admitAndServe(endpoint);
      return { pid: endpoint.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  await live!.crash();
  f.state.version = '1.2.4';
  const shown = explainMissingHost(unavailableHost(f.target), () => switchedByPackagedHost(f.context()));
  expect(recoveryMessage(shown, key => key)).toBe('profileHandover.HOST_NOT_INCLUDED\n\n[PH-PACKAGE]');
  expect(switchedByPackagedHost({ ...f.context(), appData: join(f.appData, 'missing') })).toBe(false);
};
const packagedSwitchTitle = 'a computer switched by the Host inside the app is still known after %s opens another version';
it.each(['win32'] as const)(packagedSwitchTitle, packagedSwitchStaysKnown);
posixReceipt.each(['darwin'] as const)(packagedSwitchTitle, packagedSwitchStaysKnown);
linuxOwnedDirectory.each(['linux'] as const)(packagedSwitchTitle, packagedSwitchStaysKnown);

const spawnFailureRollsBack = async (platform: 'win32' | 'darwin' | 'linux') => {
  const f = await createCutoverFixture(platform);
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');
  f.state.boot = `${platform}:${randomUUID()}`;
  if (platform === 'win32') {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    f.state.started = Date.now() - 1_000;
  }

  let spawnAttempts = 0;
  const spawnResult = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      spawnAttempts++;
      const missing = spawn(join(f.appData, 'definitely-missing-node-bin'), ['--version'], { stdio: 'ignore' });
      try {
        await once(missing, 'spawn');
      } catch (err) {
        expect(missing.pid).toBeUndefined();
        throw spawnNotStartedError(err);
      }
      throw new Error('should not spawn');
    },
  });
  expect(spawnResult).toBe('OFFLINE');
  expect(spawnAttempts).toBe(1);
  expect(isHostProfileAdopted(f.target)).toBe(false);

  const ep = { instanceId: randomUUID(), pid: process.pid + 42051, baseUrl: 'http://127.0.0.1:42051' };
  expect(await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      spawnAttempts++;
      await f.admitAndServe(ep);
      return { pid: ep.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(spawnAttempts).toBe(2);
  expect(isHostProfileAdopted(f.target)).toBe(true);
};
const spawnFailureTitle = 'G2 spawn failure before PID creation on %s rolls back started safely and allows one clean retry';
it.each(['win32'] as const)(spawnFailureTitle, spawnFailureRollsBack);
posixReceipt.each(['darwin'] as const)(spawnFailureTitle, spawnFailureRollsBack);
linuxOwnedDirectory.each(['linux'] as const)(spawnFailureTitle, spawnFailureRollsBack);

const refusedStartRollsBack = async (platform: 'win32' | 'darwin') => {
  const f = await createCutoverFixture(platform);
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());
  expect(await f.runPreflight(binding, retired.pid!)).toBe('REBOOT');
  f.state.boot = `${platform}:${randomUUID()}`;
  if (platform === 'win32') {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    f.state.started = Date.now() - 1_000;
  }
  const refused = await exitedChild(1);
  let starts = 0;
  const open = (start: () => Promise<{ pid: number; exitCode: null; signalCode: null } | typeof refused>) =>
    runManagedCoordinator(f.context(), retired.pid!, binding, {
      async preflight() { throw new Error('unexpected preflight'); },
      async start() { starts++; return start(); },
    });
  for (const attempt of [1, 2]) {
    expect(await open(async () => refused)).toBe('OFFLINE');
    expect(starts).toBe(attempt);
    expect(isHostProfileAdopted(f.target)).toBe(false);
    const route = await managedRoute(f.context(), 'OFFLINE').catch(error => error);
    expect(recoveryStage(route)).toBe('OFFLINE');
    expect(await managedRoute(f.context())).toBe('coordinate');
  }
  const ep = { instanceId: randomUUID(), pid: process.pid + 42091, baseUrl: 'http://127.0.0.1:42091' };
  expect(await open(async () => {
    await f.admitAndServe(ep);
    return { pid: ep.pid, exitCode: null, signalCode: null };
  })).toBe('CLIENT');
  expect(starts).toBe(3);
  expect(isHostProfileAdopted(f.target)).toBe(true);
};
const refusedStartTitle = 'G2 a first start on %s that ended before taking over can be repeated and then finishes';
it.each(['win32'] as const)(refusedStartTitle, refusedStartRollsBack);
posixReceipt.each(['darwin'] as const)(refusedStartTitle, refusedStartRollsBack);

linuxOwnedDirectory('G2 Linux unadopted Host exit rolls back started safely, allows retry and preserves fail-closed boundaries', async () => {
  const retired = await exitedChild(0);

  const fExit1 = await createCutoverFixture('linux');
  const bindExit1 = managedBinding(fExit1.context());
  expect(await fExit1.runPreflight(bindExit1, retired.pid!)).toBe('REBOOT');
  fExit1.state.boot = 'linux:' + randomUUID();
  const exit1 = await exitedChild(1);
  let exit1Starts = 0;
  expect(await runManagedCoordinator(fExit1.context(), retired.pid!, bindExit1, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      exit1Starts++;
      return exit1;
    },
  })).toBe('OFFLINE');
  expect(isHostProfileAdopted(fExit1.target)).toBe(false);
  expect(exit1Starts).toBe(1);

  const ep1 = { instanceId: randomUUID(), pid: process.pid + 42081, baseUrl: 'http://127.0.0.1:42081' };
  expect(await runManagedCoordinator(fExit1.context(), retired.pid!, bindExit1, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      exit1Starts++;
      await fExit1.admitAndServe(ep1);
      return { pid: ep1.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(exit1Starts).toBe(2);
  expect(isHostProfileAdopted(fExit1.target)).toBe(true);

  const fExit75 = await createCutoverFixture('linux');
  const bindExit75 = managedBinding(fExit75.context());
  expect(await fExit75.runPreflight(bindExit75, retired.pid!)).toBe('REBOOT');
  fExit75.state.boot = 'linux:' + randomUUID();
  const exit75 = await exitedChild(75);
  let exit75Starts = 0;
  expect(await runManagedCoordinator(fExit75.context(), retired.pid!, bindExit75, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      exit75Starts++;
      return exit75;
    },
  })).toBe('REBOOT');
  expect(isHostProfileAdopted(fExit75.target)).toBe(false);
  const rebootRouteErr = await managedRoute(fExit75.context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(rebootRouteErr, k => k)).toContain('[PH-REBOOT]');

  fExit75.state.boot = 'linux:' + randomUUID();
  const ep75 = { instanceId: randomUUID(), pid: process.pid + 42082, baseUrl: 'http://127.0.0.1:42082' };
  expect(await runManagedCoordinator(fExit75.context(), retired.pid!, bindExit75, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      exit75Starts++;
      await fExit75.admitAndServe(ep75);
      return { pid: ep75.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(exit75Starts).toBe(2);
  expect(isHostProfileAdopted(fExit75.target)).toBe(true);

  const fKilled = await createCutoverFixture('linux');
  const bindKilled = managedBinding(fKilled.context());
  expect(await fKilled.runPreflight(bindKilled, retired.pid!)).toBe('REBOOT');
  fKilled.state.boot = 'linux:' + randomUUID();
  let killedStarts = 0;
  expect(await runManagedCoordinator(fKilled.context(), retired.pid!, bindKilled, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      killedStarts++;
      return { pid: process.pid + 42083, exitCode: null, signalCode: 'SIGKILL' };
    },
  })).toBe('OFFLINE');
  expect(await runManagedCoordinator(fKilled.context(), retired.pid!, bindKilled, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      killedStarts++;
      return exit1;
    },
  })).toBe('OFFLINE');
  expect(killedStarts).toBe(2);
  const openSealed = () => runManagedCoordinator(fKilled.context(), retired.pid!, bindKilled, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      killedStarts++;
      const gate = await fKilled.openGate();
      gate.cutover.sealRetirement?.();
      await gate.release();
      return { pid: process.pid + 42084, exitCode: null, signalCode: 'SIGKILL' };
    },
  });
  expect(await openSealed()).toBe('OFFLINE');
  expect(killedStarts).toBe(3);
  expect(isHostProfileAdopted(fKilled.target)).toBe(false);
  expect(await openSealed()).toBe('VERIFY');
  expect(killedStarts).toBe(3);

  const fEndpoint = await createCutoverFixture('linux');
  const bindEndpoint = managedBinding(fEndpoint.context());
  expect(await fEndpoint.runPreflight(bindEndpoint, retired.pid!)).toBe('REBOOT');
  fEndpoint.state.boot = 'linux:' + randomUUID();
  let endpointStarts = 0;
  expect(await runManagedCoordinator(fEndpoint.context(), retired.pid!, bindEndpoint, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      endpointStarts++;
      writeFileSync(join(fEndpoint.target, 'host-endpoint.json'), JSON.stringify({
        instanceId: randomUUID(), pid: process.pid + 42085, baseUrl: 'http://127.0.0.1:42085',
      }));
      return exit1;
    },
  })).toBe('OFFLINE');
  expect(await runManagedCoordinator(fEndpoint.context(), retired.pid!, bindEndpoint, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { throw new Error('unexpected start'); },
  })).toBe('VERIFY');
  rmSync(join(fEndpoint.target, 'host-endpoint.json'), { force: true });
  expect(await runManagedCoordinator(fEndpoint.context(), retired.pid!, bindEndpoint, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      endpointStarts++;
      return exit1;
    },
  })).toBe('OFFLINE');
  expect(endpointStarts).toBe(2);
  expect(isHostProfileAdopted(fEndpoint.target)).toBe(false);

  const fPending = await createCutoverFixture('linux');
  const bindPendingV1 = managedBinding(fPending.context());
  expect(await fPending.runPreflight(bindPendingV1, retired.pid!)).toBe('REBOOT');
  fPending.state.boot = 'linux:' + randomUUID();
  let pendingStarts = 0;
  expect(await runManagedCoordinator(fPending.context(), retired.pid!, bindPendingV1, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      pendingStarts++;
      await expect(acquireHostAdmission(fPending.target, {
        async verifyRetirement() {},
        async prepareProfile() { throw new AdmissionError('HANDOVER_UNVERIFIED'); },
        async fenceDatabases() {},
      }, true)).rejects.toThrow(AdmissionError);
      return exit1;
    },
  })).toBe('VERIFY');
  expect(isHostProfileAdopted(fPending.target)).toBe(true);
  fPending.state.version = '1.2.4';
  expect(await managedRoute(fPending.context())).toBe('coordinate');
  const bindPendingV2 = managedBinding(fPending.context());
  const epPending = { instanceId: randomUUID(), pid: process.pid + 42084, baseUrl: 'http://127.0.0.1:42084' };
  expect(await runManagedCoordinator(fPending.context(), retired.pid!, bindPendingV2, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      pendingStarts++;
      await fPending.admitAndServe(epPending);
      return { pid: epPending.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(pendingStarts).toBe(2);
  expect(await managedRoute(fPending.context())).toBe('attach');
});

posixReceipt('G2 fail-closed negative matrix on darwin: a late process never gets a second Host next to it', async () => {
  const fLate = await createCutoverFixture('darwin');
  const retired = await exitedChild(0);
  const bindLate = managedBinding(fLate.context());
  expect(await fLate.runPreflight(bindLate, retired.pid!)).toBe('REBOOT');
  fLate.state.boot = 'darwin:' + randomUUID();
  let lateStarts = 0;
  let late = true;
  const latePorts: ProfileHandoverPorts = {
    current: () => fLate.context(),
    owner: () => ({ dataOwnerId: 'owner-mac', generation: 7 }),
    holdsDesktopSingleton: () => false,
    now: () => performance.now(),
    lock: async () => ({ assertCurrent() {}, release() {} }),
    forward: async () => {},
    retire: async () => {},
    waitForDesktopExit: async () => {},
    readMacReceipt: p => readManagedReceipt(p, false),
    preflight: async () => { throw new Error('unexpected'); },
    load: () => storedLate,
    publishOutsideProfile: async (_, rec) => { storedLate = rec; },
    hostState: () => late && lateStarts ? 'starting' : 'absent',
    start: async () => { lateStarts++; },
    waitForAdmission: async () => { throw new Error('late-process-still-running'); },
  };
  let storedLate: ReturnType<ProfileHandoverPorts['load']> = null;
  const { transport, reboot } = readManagedReceipt(fLate.file, false);
  const lateCp = (await import('node:crypto')).createHash('sha256')
    .update(JSON.stringify([fLate.context().platform, fLate.context().region, fLate.context().machine, recordedCutoverScope(fLate.source), recordedCutoverScope(fLate.target)]))
    .digest('hex');
  storedLate = {
    id: transport.id, owner: transport.owner, generation: transport.generation, boot: transport.boot,
    witnessBoot: reboot!.boot, binding: lateCp, fingerprint: reboot!.fingerprint, started: false,
  };
  const launchLate = createProfileHandoverLauncher({ ...latePorts, exited: true });
  expect(await launchLate()).toEqual({ stage: 'endpoint' });
  expect(storedLate?.started).toBe(true);
  expect(await launchLate()).toEqual({ stage: 'endpoint' });
  expect(lateStarts).toBe(1);
  late = false;
  expect(await launchLate()).toEqual({ stage: 'endpoint' });
  expect(lateStarts).toBe(2);
});

const serviceLock = (target: string) => new DatabaseSync(join(target, 'cindy-host-service.lock.db'));

function holdService(target: string) {
  const db = serviceLock(target);
  let held = true;
  const release = () => { if (held) { held = false; db.close(); } };
  dispose.push(release);
  db.exec('BEGIN EXCLUSIVE');
  return release;
}

const running = (pid: number) => ({ pid, exitCode: null as number | null, signalCode: null });
const unexpectedStart = () => { throw new Error('unexpected start'); };

async function slowHost(platform: 'win32' | 'darwin', port: number) {
  const f = await createCutoverFixture(platform);
  const retired = await exitedChild(0);
  const endpoint = { instanceId: randomUUID(), pid: process.pid + port, baseUrl: `http://127.0.0.1:${port}` };
  const lock = serviceLock(f.target);
  lock.exec('CREATE TABLE ownership_lock(id INTEGER)');
  lock.close();
  let elapsed = 0;
  let starts = 0;
  const plans: Array<{ at: number; run(): unknown }> = [];
  let untilPoll = Infinity;
  const untilPlan = () => Math.max(100, Math.min(2_000, ...plans.map(({ at }) => at - elapsed)));
  polling.pause = ms => untilPoll = Math.max(ms, untilPlan());
  const open = async (start: () => ReturnType<typeof running> | Promise<ReturnType<typeof running>>, preflight?: () => Promise<number>,
    stopHost?: Parameters<typeof runManagedCoordinator>[3]['stopHost']) => {
    let settled = false;
    const from = elapsed;
    const run = runManagedCoordinator(f.context(), retired.pid!, managedBinding(f.context()), {
      stopHost,
      async preflight() {
        if (!preflight) throw new Error('unexpected preflight');
        polling.waiting++;
        try { return await preflight(); } finally { polling.waiting--; }
      },
      async start() { starts++; return start(); },
    }).finally(() => { settled = true; });
    while (!settled) {
      await new Promise(resolve => setImmediate(resolve));
      if (!polling.waiting) continue;
      const step = Math.min(untilPoll, untilPlan());
      elapsed += step;
      untilPoll = untilPoll > step ? untilPoll - step : Infinity;
      await vi.advanceTimersByTimeAsync(step);
      for (const plan of plans.filter(({ at }) => at <= elapsed)) {
        await plan.run();
        plans.splice(plans.indexOf(plan), 1);
      }
    }
    return { result: await run, seconds: Math.round((elapsed - from) / 1_000) };
  };
  const restart = () => { f.state.boot = `${platform}:${randomUUID()}`; f.state.started = Date.now() - 1_000; };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'], now: Date.now() + 60_000 });
  return {
    ...f, endpoint, open, restart, starts: () => starts,
    after(seconds: number, run: () => unknown) { plans.push({ at: elapsed + seconds * 1_000, run }); },
    async readProfile() {
      const gate = await f.openGate();
      try { await gate.cutover.verifyRetirement(f.target); } catch {} finally { await gate.release(); }
    },
    async ready() {
      expect(await f.runPreflight(managedBinding(f.context()), retired.pid!)).toBe('REBOOT');
      restart();
    },
  };
}

function slowly(title: string, body: (platform: 'win32' | 'darwin') => Promise<void>) {
  it(`${title} on win32`, () => body('win32'), 60_000);
  posixReceipt(`${title} on darwin`, () => body('darwin'), 60_000);
}

slowly('a first takeover that reads the profile for 70 seconds finishes', async platform => {
  const f = await slowHost(platform, 42101);
  const checked = await f.open(unexpectedStart, () => new Promise(resolve => {
    f.after(70, async () => {
      await f.readProfile();
      resolve(75);
    });
  }));
  expect(checked).toEqual({ result: 'REBOOT', seconds: 70 });
  f.restart();
  const opened = await f.open(() => {
    f.after(70, () => f.admitAndServe(f.endpoint));
    return running(f.endpoint.pid);
  });
  expect(opened).toEqual({ result: 'CLIENT', seconds: 70 });
  expect(f.starts()).toBe(1);
});

slowly('a first start that ends after 5 seconds is reported at once', async platform => {
  const f = await slowHost(platform, 42102);
  await f.ready();
  const host = running(f.endpoint.pid);
  expect(await f.open(() => { f.after(5, () => { host.exitCode = 1; }); return host; })).toEqual({ result: 'OFFLINE', seconds: 5 });
  expect(isHostProfileAdopted(f.target)).toBe(false);
});

slowly('opening Cindy again after the wait ran out joins the Host that is still reading', async platform => {
  const f = await slowHost(platform, 42103);
  await f.ready();
  let release!: () => void;
  expect(await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).toEqual({ result: 'BUSY', seconds: 180 });
  expect(isHostProfileAdopted(f.target)).toBe(false);
  expect(await f.open(unexpectedStart)).toEqual({ result: 'BUSY', seconds: 180 });
  f.after(20, () => f.admitAndServe(f.endpoint));
  expect(await f.open(unexpectedStart)).toEqual({ result: 'CLIENT', seconds: 20 });
  expect(f.starts()).toBe(1);
  expect(isHostProfileAdopted(f.target)).toBe(true);
  release();
});

slowly('opening Cindy again after the wait ran out starts over once that Host is gone', async platform => {
  const f = await slowHost(platform, 42104);
  await f.ready();
  let release!: () => void;
  expect((await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).result).toBe('BUSY');
  f.after(10, () => { release(); });
  const reopened = await f.open(() => {
    f.after(30, () => f.admitAndServe(f.endpoint));
    return running(f.endpoint.pid);
  });
  expect(reopened).toEqual({ result: 'CLIENT', seconds: 40 });
  expect(f.starts()).toBe(2);
});

slowly('a check before the restart that outlasts the wait is not run twice', async platform => {
  const f = await slowHost(platform, 42105);
  const release = holdService(f.target);
  expect(await f.open(unexpectedStart)).toEqual({ result: 'BUSY', seconds: 180 });
  f.after(20, async () => {
    await f.readProfile();
    release();
  });
  expect(await f.open(unexpectedStart)).toEqual({ result: 'REBOOT', seconds: 20 });
  f.restart();
  f.after(1, () => f.admitAndServe(f.endpoint));
  expect((await f.open(() => running(f.endpoint.pid))).result).toBe('CLIENT');
});

slowly('a later start may read for 70 seconds, and running out of time can be continued', async platform => {
  const f = await slowHost(platform, 42106);
  await f.ready();
  let host: Awaited<ReturnType<typeof f.admitAndServe>> | undefined;
  const serve = async () => { host = await f.admitAndServe(f.endpoint); };
  const crash = async () => {
    await host!.crash();
    await f.readProfile();
    f.restart();
  };
  f.after(1, serve);
  expect((await f.open(() => running(f.endpoint.pid))).result).toBe('CLIENT');
  await crash();
  expect(await f.open(() => { f.after(70, serve); return running(f.endpoint.pid); })).toEqual({ result: 'CLIENT', seconds: 70 });
  await crash();
  const ended = running(f.endpoint.pid);
  expect(await f.open(() => { f.after(5, () => { ended.exitCode = 1; }); return ended; })).toEqual({ result: 'VERIFY', seconds: 5 });
  let release!: () => void;
  expect(await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).toEqual({ result: 'BUSY', seconds: 120 });
  f.after(20, serve);
  expect(await f.open(unexpectedStart)).toEqual({ result: 'CLIENT', seconds: 20 });
  expect(f.starts()).toBe(4);
  release();
});

slowly('files changed around the restart ask for another one and then the takeover finishes', async platform => {
  const f = await slowHost(platform, 42108);
  const notes = join(f.source, 'notes.json');
  const realStart = async () => {
    const gate = await f.openGate();
    try { await gate.cutover.verifyRetirement(f.target); }
    catch (error) {
      expect(error).toMatchObject({ code: 'WRITER_RESTART_REQUIRED' });
      return { ...running(f.endpoint.pid), exitCode: 75 };
    } finally { await gate.release(); }
    await f.admitAndServe(f.endpoint);
    return running(f.endpoint.pid);
  };
  await f.ready();
  for (const change of ['first', 'second']) {
    writeFileSync(notes, change);
    const starts = f.starts();
    expect((await f.open(realStart)).result).toBe('REBOOT');
    expect(recoveryStage(await managedRoute(f.context(), 'REBOOT').catch(error => error))).toBe('REBOOT');
    expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
    expect(f.starts()).toBe(starts + 1);
    expect(isHostProfileAdopted(f.target)).toBe(false);
    f.restart();
  }
  expect((await f.open(realStart)).result).toBe('CLIENT');
  expect(isHostProfileAdopted(f.target)).toBe(true);
});

slowly('a change found only after the wait ran out still ends in another restart', async platform => {
  const f = await slowHost(platform, 42109);
  await f.ready();
  writeFileSync(join(f.source, 'notes.json'), '{}');
  let release!: () => void;
  expect(await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); }))
    .toEqual({ result: 'BUSY', seconds: 180 });
  f.after(20, async () => { await f.readProfile(); release(); });
  expect(await f.open(unexpectedStart)).toEqual({ result: 'REBOOT', seconds: 20 });
  expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
  f.restart();
  expect((await f.open(() => { f.after(1, () => f.admitAndServe(f.endpoint)); return running(f.endpoint.pid); })).result).toBe('CLIENT');
  expect(f.starts()).toBe(2);
});

slowly('a change found after the wait ran out is picked up by the next start', async platform => {
  const f = await slowHost(platform, 42110);
  await f.ready();
  writeFileSync(join(f.source, 'notes.json'), '{}');
  let release!: () => void;
  expect((await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).result).toBe('BUSY');
  release();
  await f.readProfile();
  expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
  f.restart();
  expect((await f.open(() => { f.after(1, () => f.admitAndServe(f.endpoint)); return running(f.endpoint.pid); })).result).toBe('CLIENT');
});

slowly('a change found after the wait ran out still needs a restart when the computer restarted before Cindy was opened', async platform => {
  const f = await slowHost(platform, 42112);
  await f.ready();
  writeFileSync(join(f.source, 'notes.json'), '{}');
  let release!: () => void;
  expect((await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).result).toBe('BUSY');
  await f.readProfile();
  release();
  f.restart();
  for (const _ of [1, 2]) {
    expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
    expect(recoveryStage(await managedRoute(f.context(), 'REBOOT').catch(error => error))).toBe('REBOOT');
  }
  f.restart();
  expect((await f.open(() => { f.after(1, () => f.admitAndServe(f.endpoint)); return running(f.endpoint.pid); })).result).toBe('CLIENT');
  expect(f.starts()).toBe(2);
});

slowly('a record rewritten after the restart never lets the Host start without another restart', async platform => {
  const f = await slowHost(platform, 42113);
  await f.ready();
  const first = readManagedReceipt(f.file, platform === 'win32').reboot!.boot;
  writeFileSync(join(f.source, 'notes.json'), '{}');
  await f.readProfile();
  const rewrite = (boot: string) => {
    const db = new DatabaseSync(f.file);
    try { db.prepare(`UPDATE ${platform === 'win32' ? 'windows_reboot' : 'reboot'} SET boot=?`).run(boot); }
    finally { db.close(); }
  };
  for (const boot of [first, `${platform}:not-a-restart`, `${platform}:00000000-0000-0000-0000-000000000000`]) {
    rewrite(boot);
    expect((await f.open(unexpectedStart).catch(() => ({ result: 'VERIFY' }))).result).toBe('VERIFY');
  }
  rewrite(`${platform}:${randomUUID()}`);
  for (const _ of [1, 2]) expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
  expect(f.starts()).toBe(0);
  f.restart();
  let release!: () => void;
  expect((await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).result).toBe('BUSY');
  f.after(20, () => {
    rewrite(`${platform}:${randomUUID()}`);
    release();
  });
  expect(await f.open(unexpectedStart)).toEqual({ result: 'REBOOT', seconds: 20 });
  expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
  f.restart();
  expect((await f.open(() => { f.after(1, () => f.admitAndServe(f.endpoint)); return running(f.endpoint.pid); })).result).toBe('CLIENT');
});

slowly('after takeover a Host that asked for a restart is not started again before it', async platform => {
  const f = await slowHost(platform, 42114);
  await f.ready();
  let host!: Awaited<ReturnType<typeof f.admitAndServe>>;
  const serve = () => { f.after(1, async () => { host = await f.admitAndServe(f.endpoint); }); return running(f.endpoint.pid); };
  for (const joins of [true, false]) {
    expect((await f.open(serve)).result).toBe('CLIENT');
    await host.crash();
    let release!: () => void;
    expect(await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).toEqual({ result: 'BUSY', seconds: 120 });
    const ends = async () => { await f.readProfile(); release(); };
    if (joins) f.after(20, ends); else await ends();
    const starts = f.starts();
    expect(await f.open(unexpectedStart)).toEqual({ result: 'REBOOT', seconds: joins ? 20 : 0 });
    expect(recoveryStage(await managedRoute(f.context(), 'REBOOT').catch(error => error))).toBe('REBOOT');
    expect((await f.open(unexpectedStart)).result).toBe('REBOOT');
    expect(f.starts()).toBe(starts);
    f.restart();
  }
  expect((await f.open(serve)).result).toBe('CLIENT');
});

slowly('after takeover, closing Cindy and opening it again needs no restart', async platform => {
  const f = await slowHost(platform, 42115);
  await f.ready();
  let host!: Awaited<ReturnType<typeof f.admitAndServe>>;
  const serve = () => { f.after(1, async () => { host = await f.admitAndServe(f.endpoint); }); return running(f.endpoint.pid); };
  expect((await f.open(serve)).result).toBe('CLIENT');
  await host.crash();
  await f.readProfile();
  const { transport, reboot } = readManagedReceipt(f.file, platform === 'win32');
  expect(reboot!.boot).toBe(f.state.boot);
  const db = new DatabaseSync(f.file);
  try {
    if (platform === 'win32') db.exec("UPDATE windows_reboot SET clean='ledger'");
    else {
      db.exec('CREATE TABLE clean_exit(id INTEGER PRIMARY KEY, boot TEXT, receipt TEXT)');
      db.prepare('INSERT INTO clean_exit VALUES(1,?,?)').run(f.state.boot, transport.id);
    }
  } finally { db.close(); }
  const starts = f.starts();
  await f.open(() => ({ ...running(f.endpoint.pid), exitCode: 1 }));
  expect(f.starts()).toBe(starts + 1);
});

for (const [reason, port, stop] of [
  ['a file changed', 42116, 'changed'],
  ['the Host crashed once the record was cleared', 42117, 'crashed'],
  ['the power went out once the record was cleared', 42118, 'power'],
] as const) slowly(`a takeover cut short because ${reason} asks for a restart and then finishes`, async platform => {
  const f = await slowHost(platform, port);
  await f.ready();
  expect((await f.open(async () => {
    await f.stopTakeoverEarly(stop === 'changed' ? () => { writeFileSync(join(f.source, 'notes.json'), '{}'); } : undefined);
    return { ...running(f.endpoint.pid), exitCode: stop === 'changed' ? 75 : 1 };
  })).result).toBe(stop === 'changed' ? 'VERIFY' : 'OFFLINE');
  if (stop !== 'changed') expect(readManagedReceipt(f.file, platform === 'win32').reboot).toBeNull();
  if (stop === 'power') f.restart();
  const start = async () => {
    try { await f.admitAndServe(f.endpoint); }
    catch (error) {
      expect(error).toMatchObject({ code: 'WRITER_RESTART_REQUIRED' });
      return { ...running(f.endpoint.pid), exitCode: 75 };
    }
    return running(f.endpoint.pid);
  };
  for (const opened of [start, unexpectedStart]) {
    expect((await f.open(opened)).result).toBe('REBOOT');
    expect(recoveryStage(await managedRoute(f.context(), 'REBOOT').catch(error => error))).toBe('REBOOT');
  }
  f.restart();
  expect((await f.open(start)).result).toBe('CLIENT');
  expect(f.starts()).toBe(3);
});

slowly('a new record is not followed before the Host that wrote it has stopped', async platform => {
  const f = await slowHost(platform, 42111);
  await f.ready();
  writeFileSync(join(f.source, 'notes.json'), '{}');
  let release!: () => void;
  expect((await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).result).toBe('BUSY');
  await f.readProfile();
  f.after(20, () => { release(); });
  expect(await f.open(unexpectedStart)).toEqual({ result: 'REBOOT', seconds: 20 });
  expect(f.starts()).toBe(1);
});
slowly('an address left by a Host that stopped is not taken for the one still starting', async platform => {
  const f = await slowHost(platform, 42107);
  await f.ready();
  let host!: Awaited<ReturnType<typeof f.admitAndServe>>;
  f.after(1, async () => { host = await f.admitAndServe(f.endpoint); });
  expect((await f.open(() => running(f.endpoint.pid))).result).toBe('CLIENT');
  await host.crash(true);
  await f.readProfile();
  f.restart();
  const release = holdService(f.target);
  expect((await f.open(unexpectedStart)).result).toBe('BUSY');
  expect(recoveryStage(await managedRoute(f.context()).catch(error => error))).toBe('BUSY');
  await f.admitAndServe({ ...f.endpoint, instanceId: randomUUID() });
  expect(await managedRoute(f.context())).toBe('attach');
  expect(f.starts()).toBe(1);
  release();
});

it('G2 negative matrix on win32: endpoint in flight, partial takeover, fingerprint drift and old writer', async () => {
  const retired = await exitedChild(0);
  const fEndpoint = await createCutoverFixture('win32');
  const bindEp = managedBinding(fEndpoint.context());
  expect(await fEndpoint.runPreflight(bindEp, retired.pid!)).toBe('REBOOT');
  fEndpoint.state.boot = 'win32:' + randomUUID();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  fEndpoint.state.started = Date.now() - 1_000;
  let epStarts = 0;
  expect(await runManagedCoordinator(fEndpoint.context(), retired.pid!, bindEp, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      epStarts++;
      writeFileSync(join(fEndpoint.target, 'host-endpoint.json'), JSON.stringify({
        instanceId: randomUUID(), pid: process.pid + 42061, baseUrl: 'http://127.0.0.1:42061',
      }));
      throw spawnNotStartedError(new Error('forged-with-endpoint'));
    },
  })).toBe('VERIFY');
  expect(await runManagedCoordinator(fEndpoint.context(), retired.pid!, bindEp, {
    async preflight() { throw new Error('unexpected'); },
    async start() { epStarts++; return await exitedChild(75); },
  })).toBe('VERIFY');
  expect(epStarts).toBe(1);

  const fPartial = await createCutoverFixture('win32');
  const bindPartial = managedBinding(fPartial.context());
  expect(await fPartial.runPreflight(bindPartial, retired.pid!)).toBe('REBOOT');
  fPartial.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  fPartial.state.started = Date.now() - 1_000;
  let partialStarts = 0;
  const exit75Partial = await exitedChild(75);
  expect(await runManagedCoordinator(fPartial.context(), retired.pid!, bindPartial, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      partialStarts++;
      await fPartial.stopTakeoverEarly(() => { writeFileSync(join(fPartial.source, 'notes.json'), '{}'); });
      return exit75Partial;
    },
  })).toBe('VERIFY');
  expect(isHostProfileAdopted(fPartial.target)).toBe(true);
  expect(partialStarts).toBe(1);
  const partialEndpoint = { instanceId: randomUUID(), pid: process.pid + 42063, baseUrl: 'http://127.0.0.1:42063' };
  const continuePartial = () => runManagedCoordinator(fPartial.context(), retired.pid!, bindPartial, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      partialStarts++;
      try { await fPartial.admitAndServe(partialEndpoint); }
      catch (error) {
        expect(error).toMatchObject({ code: 'WRITER_RESTART_REQUIRED' });
        return exit75Partial;
      }
      return { pid: partialEndpoint.pid, exitCode: null, signalCode: null };
    },
  });
  for (const _ of [1, 2]) {
    expect(await continuePartial()).toBe('REBOOT');
    const route = await managedRoute(fPartial.context(), 'REBOOT').catch(e => e);
    expect(recoveryMessage(route, k => k)).toContain('[PH-REBOOT]');
  }
  expect(partialStarts).toBe(2);
  fPartial.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  fPartial.state.started = Date.now() - 1_000;
  expect(await continuePartial()).toBe('CLIENT');

  const fDrift = await createCutoverFixture('win32');
  const bindDrift = managedBinding(fDrift.context());
  expect(await fDrift.runPreflight(bindDrift, retired.pid!)).toBe('REBOOT');
  fDrift.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  fDrift.state.started = Date.now() - 1_000;
  writeFileSync(join(fDrift.source, 'mutated.json'), '{}');
  let driftStarts = 0;
  const exit75Drift = await exitedChild(75);
  expect(await runManagedCoordinator(fDrift.context(), retired.pid!, bindDrift, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      driftStarts++;
      const gate = await fDrift.openGate();
      try { await gate.cutover.verifyRetirement(fDrift.target); } catch {} finally { await gate.release(); }
      return exit75Drift;
    },
  })).toBe('REBOOT');
  expect(await runManagedCoordinator(fDrift.context(), retired.pid!, bindDrift, {
    async preflight() { throw new Error('unexpected'); },
    async start() { driftStarts++; return exit75Drift; },
  })).toBe('REBOOT');
  expect(driftStarts).toBe(1);
  expect(isHostProfileAdopted(fDrift.target)).toBe(false);

  const fWriter = await createCutoverFixture('win32');
  const bindWriter = managedBinding(fWriter.context());
  expect(await fWriter.runPreflight(bindWriter, retired.pid!)).toBe('REBOOT');
  fWriter.state.boot = 'win32:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  fWriter.state.started = Date.now() - 1_000;
  fWriter.state.writers = [99999];
  const exit1Writer = await exitedChild(1);
  let writerStarts = 0;
  expect(await runManagedCoordinator(fWriter.context(), retired.pid!, bindWriter, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      writerStarts++;
      let code = 1;
      try {
        const gate = await fWriter.openGate();
        try { await gate.cutover.verifyRetirement(fWriter.target); }
        finally { await gate.release(); }
      } catch (err) {
        if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75;
      }
      expect(code).toBe(1);
      return exit1Writer;
    },
  })).toBe('OFFLINE');
  expect(await runManagedCoordinator(fWriter.context(), retired.pid!, bindWriter, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      writerStarts++;
      await expect(fWriter.admitAndServe({ instanceId: randomUUID(), pid: process.pid, baseUrl: 'http://127.0.0.1:42062' })).rejects.toThrow();
      return exit1Writer;
    },
  })).toBe('OFFLINE');
  expect(isHostProfileAdopted(fWriter.target)).toBe(false);
  fWriter.state.writers = [];
  const epWriter = { instanceId: randomUUID(), pid: process.pid + 42063, baseUrl: 'http://127.0.0.1:42063' };
  expect(await runManagedCoordinator(fWriter.context(), retired.pid!, bindWriter, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      writerStarts++;
      await fWriter.admitAndServe(epWriter);
      return { pid: epWriter.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(writerStarts).toBe(3);
});

const rebootedAfterPreflight = (f: Awaited<ReturnType<typeof createCutoverFixture>>, platform: 'win32' | 'darwin') => {
  f.state.boot = `${platform}:${randomUUID()}`;
  if (platform === 'win32') {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    f.state.started = Date.now() - 1_000;
  }
};

const concurrentDuplicateStartsOnce = async (platform: 'win32' | 'darwin') => {
  const retired = await exitedChild(0);
  const fConc = await createCutoverFixture(platform);
  const bindConc = managedBinding(fConc.context());
  expect(await fConc.runPreflight(bindConc, retired.pid!)).toBe('REBOOT');
  rebootedAfterPreflight(fConc, platform);
  let concStarts = 0;
  const epConc = { instanceId: randomUUID(), pid: process.pid + 42071, baseUrl: 'http://127.0.0.1:42071' };
  const blocker = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 250)'], { stdio: 'ignore' });
  await once(blocker, 'spawn');
  const firstRun = runManagedCoordinator(fConc.context(), blocker.pid!, bindConc, {
    async preflight() { throw new Error('unexpected'); },
    async start() {
      concStarts++;
      await fConc.admitAndServe(epConc);
      return { pid: epConc.pid, exitCode: null, signalCode: null };
    },
  });
  const secondRun = runManagedCoordinator(fConc.context(), blocker.pid!, bindConc, {
    async preflight() { throw new Error('unexpected'); },
    async start() { concStarts++; return { pid: epConc.pid + 1, exitCode: null, signalCode: null }; },
  });
  expect(await secondRun).toBeUndefined();
  expect(await firstRun).toBe('CLIENT');
  expect(concStarts).toBe(1);
  expect(isHostProfileAdopted(fConc.target)).toBe(true);
};
const concurrentDuplicateTitle = 'G2 fail-closed concurrent duplicate coordinator on %s starts the Host once';
it.each(['win32'] as const)(concurrentDuplicateTitle, concurrentDuplicateStartsOnce);
posixReceipt.each(['darwin'] as const)(concurrentDuplicateTitle, concurrentDuplicateStartsOnce);

const wrongBindingNeverStarts = async (platform: 'win32' | 'darwin') => {
  const retired = await exitedChild(0);
  const fWrong = await createCutoverFixture(platform);
  const bindWrong = managedBinding(fWrong.context());
  let starts = 0;
  const open = (binding: string) => runManagedCoordinator(fWrong.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected'); },
    async start() { starts++; return exitedChild(1); },
  });
  expect(await fWrong.runPreflight(bindWrong, retired.pid!)).toBe('REBOOT');
  expect(recoveryStage(await managedRoute(fWrong.context(), 'REBOOT').catch(e => e))).toBe('REBOOT');
  rebootedAfterPreflight(fWrong, platform);
  fWrong.state.version = '2.0.0';
  expect(await open(bindWrong)).toBe('VERIFY');
  fWrong.state.version = '1.2.3';
  renameSync(fWrong.source, fWrong.source + '-swapped');
  mkdirSync(fWrong.source);
  expect(await open(bindWrong)).toBe('VERIFY');
  rmSync(fWrong.source, { recursive: true });
  cpSync(fWrong.source + '-swapped', fWrong.source, { recursive: true });
  expect(await open(bindWrong)).toBe('VERIFY');
  expect(recoveryStage(await managedRoute(fWrong.context(), 'REBOOT').catch(e => e))).toBeUndefined();
  expect(starts).toBe(0);
  expect(isHostProfileAdopted(fWrong.target)).toBe(false);
};
const wrongBindingTitle = 'G2 fail-closed wrong binding on %s: another package or a swapped physical source never starts the Host';
it.each(['win32'] as const)(wrongBindingTitle, wrongBindingNeverStarts);
posixReceipt.each(['darwin'] as const)(wrongBindingTitle, wrongBindingNeverStarts);

const otherVersions = [['an update', '1.2.4'], ['a downgrade', '1.2.2']] as const;
const shownFor = async (f: Awaited<ReturnType<typeof createCutoverFixture>>, result: string) =>
  managedRoute(f.context(), result).catch((error: unknown) => recoveryStage(error));

const versionStops = {
  'before the restart': { restarts: true, starts: [0, 0, 1] },
  'after the restart': { restarts: false, starts: [1] },
  'after a start that failed': { restarts: false, starts: [1] },
  'together with a changed file': { restarts: true, starts: [1, 1, 2] },
  'after a second restart was asked for': { restarts: true, starts: [0, 0, 1] },
  'in the middle of the takeover': { restarts: false, starts: [1] },
  'after the takeover when a restart was asked for': { restarts: true, starts: [0, 0, 1] },
  'after the takeover when the restart did not count': { restarts: true, starts: [1, 2, 3] },
} as const;
type VersionStop = keyof typeof versionStops;

async function changesVersion(platform: 'win32' | 'darwin' | 'linux', stop: VersionStop, version: string) {
  const f = await createCutoverFixture(platform);
  const retired = await exitedChild(0);
  let starts = 0;
  let host!: Awaited<ReturnType<typeof f.admitAndServe>>;
  const ended = (exitCode: number) => ({ ...running(process.pid + 42130), exitCode });
  const start = async () => {
    const endpoint = { instanceId: randomUUID(), pid: process.pid + 42130, baseUrl: 'http://127.0.0.1:42130' };
    try { host = await f.admitAndServe(endpoint); }
    catch (error) {
      expect(error).toMatchObject({ code: 'WRITER_RESTART_REQUIRED' });
      return ended(75);
    }
    return running(endpoint.pid);
  };
  const open = (run: () => Promise<ReturnType<typeof running>> = start) =>
    runManagedCoordinator(f.context(), retired.pid!, managedBinding(f.context()), {
      async preflight() { throw new Error('unexpected preflight'); },
      async start() { starts++; return run(); },
    });
  const restart = (counts = true) => {
    f.state.boot = `${platform}:${randomUUID()}`;
    vi.setSystemTime(Date.now() + 60_000);
    f.state.started = Date.now() - 1_000;
    f.state.bootType = counts ? 0 : 1;
    f.state.quietSinceBoot = counts;
  };
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  expect(await f.runPreflight(managedBinding(f.context()), retired.pid!)).toBe('REBOOT');
  if (stop !== 'before the restart') restart();
  if (stop === 'after a start that failed') expect(await open(async () => ended(1))).toBe('OFFLINE');
  if (stop === 'together with a changed file' || stop === 'after a second restart was asked for')
    writeFileSync(join(f.source, 'notes.json'), '{}');
  if (stop === 'after a second restart was asked for') expect(await open()).toBe('REBOOT');
  if (stop === 'in the middle of the takeover') {
    const gate = await f.openGate();
    try {
      await expect(acquireHostAdmission(f.target, {
        verifyRetirement: root => gate.cutover.verifyRetirement(root),
        fenceDatabases: async () => { throw new Error('the power went out'); },
      }, true)).rejects.toThrow(AdmissionError);
    } finally { await gate.release(); }
    expect(isHostProfileAdopted(f.target)).toBe(true);
  }
  if (stop.startsWith('after the takeover')) {
    expect(await open()).toBe('CLIENT');
    await host.crash();
    expect(await open()).toBe('REBOOT');
    if (stop === 'after the takeover when the restart did not count') restart(false);
  }

  f.state.version = version;
  starts = 0;
  const { restarts, starts: expected } = versionStops[stop];
  if (restarts) {
    for (const count of expected.slice(0, -1)) {
      expect(await open()).toBe('REBOOT');
      expect(await shownFor(f, 'REBOOT')).toBe('REBOOT');
      expect(starts).toBe(count);
    }
    restart();
  }
  expect(await open()).toBe('CLIENT');
  expect(await shownFor(f, 'CLIENT')).toBe('attach');
  expect(starts).toBe(expected.at(-1));
}

for (const [change, version] of otherVersions) {
  for (const stop of Object.keys(versionStops) as VersionStop[]) {
    const title = `${change} ${stop} still finishes the switch on`;
    it(`${title} win32`, () => changesVersion('win32', stop, version));
    posixReceipt(`${title} darwin`, () => changesVersion('darwin', stop, version));
    if (['before the restart', 'after the restart', 'after a start that failed', 'in the middle of the takeover'].includes(stop))
      linuxOwnedDirectory(`${title} linux`, () => changesVersion('linux', stop, version));
  }

  slowly(`${change} opened while the old Host is still reading says to try again and then replaces that Host`, async platform => {
    const f = await slowHost(platform, 42131);
    f.state.commit = 'a'.repeat(40);
    await f.ready();
    let release!: () => void;
    expect((await f.open(() => { release = holdService(f.target); return running(f.endpoint.pid); })).result).toBe('BUSY');
    const old = { ...f.endpoint, version: f.state.version, commit: f.state.commit, region: 'global' };
    f.state.version = version;
    f.state.commit = 'b'.repeat(40);
    let host: Awaited<ReturnType<typeof f.admitAndServe>> | undefined;
    f.after(20, async () => { host = await f.admitAndServe(old); });
    expect(await f.open(unexpectedStart)).toEqual({ result: 'CLIENT', seconds: 20 });
    expect(await shownFor(f, 'CLIENT')).toBe('BUSY');
    expect(await managedRoute(f.context())).toBe('coordinate');
    expect(host).toBeDefined();

    const replaced = { ...old, instanceId: randomUUID(), pid: old.pid + 1, version, commit: f.state.commit };
    expect((await f.open(async () => {
      expect(host).toBeUndefined();
      await f.startLiveServer(replaced);
      return running(replaced.pid);
    }, undefined, async endpoint => {
      expect(endpoint).toEqual(old);
      await host!.crash();
      host = undefined;
      release();
      return { status: 'stopped', alreadyStopped: false };
    })).result).toBe('CLIENT');
    expect(await shownFor(f, 'CLIENT')).toBe('attach');
    expect(f.starts()).toBe(2);
  });
}

const otherComputerNeverStarts = async (platform: 'win32' | 'darwin' | 'linux') => {
  const f = await createCutoverFixture(platform);
  const retired = await exitedChild(0);
  expect(await f.runPreflight(managedBinding(f.context()), retired.pid!)).toBe('REBOOT');
  f.state.boot = `${platform}:${randomUUID()}`;
  let starts = 0;
  for (const version of ['1.2.3', '1.2.4', '1.2.2']) {
    f.state.version = version;
    const elsewhere = { ...f.context(), machine: 'd'.repeat(64) };
    expect(await runManagedCoordinator(elsewhere, retired.pid!, managedBinding(elsewhere), {
      async preflight() { throw new Error('unexpected preflight'); },
      async start() { starts++; return exitedChild(1); },
    })).toBe('VERIFY');
  }
  expect(starts).toBe(0);
  expect(isHostProfileAdopted(f.target)).toBe(false);
};
const otherComputerTitle = 'a switch started on another computer never starts the Host, whichever version opens it, on %s';
it.each(['win32'] as const)(otherComputerTitle, otherComputerNeverStarts);
posixReceipt.each(['darwin'] as const)(otherComputerTitle, otherComputerNeverStarts);
linuxOwnedDirectory.each(['linux'] as const)(otherComputerTitle, otherComputerNeverStarts);
