import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import {
  acquireHostAdmission,
  AdmissionError,
  type HandoverGate,
} from '@cindy/maker-core/handover-gate';
import {
  cutoverProof,
  cutoverScope,
  cutoverSocket,
  proofMatches,
  publishWindowsTransportClose,
  type CutoverEndpoint,
} from '../host-cutover-launch';
import { cutoverProofV2, type CutoverReleaseIdentity } from '../hostReleaseIdentityCore';
import { linuxCutoverPaths } from '../linuxCutoverBinding';
import { managedBinding, managedRoute, runManagedCoordinator } from '../profileHandoverLauncher';
import { recoveryMessage, recoveryStage } from '../profileHandoverRecovery';
import { evaluateAdoptedReboot, profileWitnessScope, verifyAdoptedRebootRoute } from '../profileHandoverRecoveryCore';

const COMMIT_V1 = '1'.repeat(40);
const COMMIT_V2 = '2'.repeat(40);
const COMMIT_V2_ALT = '3'.repeat(40);

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of dispose.splice(0).reverse()) await close();
});

async function exitedChild(code: number) {
  const child = spawn(process.execPath, ['-e', `process.exit(${code})`], { stdio: 'ignore' });
  await once(child, 'exit');
  return child;
}

async function startCutoverSocketServer(
  profile: string,
  token: string,
  endpoint: CutoverEndpoint,
  release: CutoverReleaseIdentity | null,
  onBeforeReply?: () => void,
) {
  const scope = cutoverScope(profile);
  writeFileSync(join(profile, 'host-api-token'), token, { mode: 0o600 });
  const server = createServer((req, res) => {
    onBeforeReply?.();
    const nonce = String(req.headers['x-cindy-challenge'] ?? '');
    if (release) {
      if (req.headers['x-cindy-cutover-version'] !== '2' ||
        !proofMatches(req.headers['x-cindy-proof'], cutoverProofV2(token, 'client', scope, endpoint, release, nonce))) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(204, {
        'x-cindy-cutover-version': '2',
        'x-cindy-proof': cutoverProofV2(token, 'host', scope, endpoint, release, nonce),
      }).end();
      return;
    }
    if (req.headers['x-cindy-cutover-version'] !== undefined ||
      !proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(204, { 'x-cindy-proof': cutoverProof(token, 'host', scope, endpoint, nonce) }).end();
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
  dispose.push(close);
  writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint), { mode: 0o600 });
  return close;
}

it('verifyAdoptedRebootRoute strictly allows only absent/stale and fails closed on live, incompatible, unknown, or incomplete evidence', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'reboot-route-unit-')));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const scope = profileWitnessScope(dir);
  const fp = randomBytes(32).toString('hex');
  const binding = createHash('sha256').update('desktop-binding').digest('hex');
  const machine = 'a'.repeat(64);
  const transport = {
    id: randomBytes(24).toString('hex'),
    boot: 'win32:v2:' + randomUUID(),
    owner: 'owner-desktop',
    generation: 1,
  };
  const recoveryBoot = 'win32:v2:' + randomUUID();
  const base = {
    platform: 'win32' as const,
    endpointStatus: 'absent' as const,
    ledgerStage: 'OFFLINE',
    expectedScope: scope,
    expectedBinding: binding,
    transport,
    witness: { scope, machine, boot: recoveryBoot, fingerprint: fp, clean: null },
    checkpoint: {
      ...transport,
      binding,
      fingerprint: fp,
      started: true,
      recovery: { boot: recoveryBoot, fingerprint: fp, binding },
    },
  };

  for (const ledgerStage of ['BUSY', 'LEDGER', 'DIRECTORY', undefined]) expect(verifyAdoptedRebootRoute({ ...base, ledgerStage })).toBe(false);
  for (const ledgerStage of ['OFFLINE', 'PENDING']) {
    const route = { ...base, ledgerStage };
    expect(verifyAdoptedRebootRoute({ ...route, endpointStatus: 'absent' })).toBe(true);
    expect(verifyAdoptedRebootRoute({ ...route, endpointStatus: 'stale' })).toBe(true);
    expect(verifyAdoptedRebootRoute({ ...route, endpointStatus: 'live' })).toBe(false);
    expect(verifyAdoptedRebootRoute({ ...route, endpointStatus: 'incompatible' })).toBe(false);
    expect(Boolean(Reflect.apply(verifyAdoptedRebootRoute, undefined, [{ ...route, endpointStatus: 'unknown' }]))).toBe(false);
    expect(Boolean(Reflect.apply(verifyAdoptedRebootRoute, undefined, [{ ...route, endpointStatus: undefined }]))).toBe(false);
    expect(verifyAdoptedRebootRoute({ ...route, witness: { ...route.witness, clean: undefined } })).toBe(false);
    expect(verifyAdoptedRebootRoute({ ...route, checkpoint: { ...route.checkpoint, binding: 'other' } })).toBe(false);
  }
});

it.each(['OFFLINE', 'PENDING'])('a restart is recorded on a %s ledger only when the Host asked for it in this start', ledgerStage => {
  const scope = randomBytes(32).toString('hex');
  const fingerprint = randomBytes(32).toString('hex');
  const machine = 'a'.repeat(64);
  const currentBoot = 'win32:' + randomUUID();
  const witness = { scope, machine, boot: currentBoot, fingerprint, clean: null };
  const base = {
    platform: 'win32' as const, adopted: true, hostState: 'absent' as const, ledgerStage, exitCode: 75, signalCode: null,
    currentBoot, machine, expectedScope: scope, expectedBinding: 'desktop',
    transport: { id: 'receipt', boot: 'win32:' + randomUUID(), owner: 'owner', generation: 1 },
    witness, existingCheckpoint: null,
  };
  expect(evaluateAdoptedReboot(base)).toEqual({ allow: true, recovery: { boot: currentBoot, fingerprint, binding: 'desktop' } });
  for (const changed of [
    { ledgerStage: 'BUSY' }, { ledgerStage: 'LEDGER' }, { ledgerStage: undefined },
    { adopted: false }, { hostState: 'running' as const }, { hostState: 'starting' as const },
    { exitCode: 1 }, { exitCode: null }, { signalCode: 'SIGKILL' as const },
    { witness: null }, { witness: { ...witness, boot: 'win32:' + randomUUID() } }, { witness: { ...witness, scope: 'other' } },
    { witness: { ...witness, machine: 'other' } }, { witness: { ...witness, clean: 'closed' } },
  ]) expect(evaluateAdoptedReboot({ ...base, ...changed }), JSON.stringify(changed)).toEqual({ allow: false });
});

it('managedRoute(REBOOT) binds expectedReleaseFor(input) and blocks incompatible live host, mid-probe replacement, and old writer lock before allowing Fast Startup and cold reboot recovery', async () => {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'reboot-route-win-')));
  dispose.push(() => rmSync(appData, { recursive: true, force: true }));
  const paths = linuxCutoverPaths(appData, 'global');
  const { source } = paths;
  mkdirSync(join(source, '.dev-instances'), { recursive: true, mode: 0o700 });

  const boot1 = 'win32:v2:' + randomUUID();
  const machine = 'b'.repeat(64);
  publishWindowsTransportClose(source, boot1, 'owner-win-route', 2, () => {});
  const state = {
    boot: boot1,
    bootType: 0,
    started: Date.now() - 1_000,
    writers: [] as number[],
    held: true,
  };

  async function openGate() {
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
        cutover: Pick<HandoverGate, 'verifyRetirement' | 'sealRetirement'>;
      }>;
    }>('../../../../host/src/agent/windows-production-cutover');
    return openWindowsCutover(source, await captureWindowsStartup(source, probes),
      () => ({ assertCurrent, signal: alive.signal, close() { alive.abort(); } }));
  }

  const context = (overrides?: Partial<{ version: string; commit: string }>) => ({
    packaged: true,
    managed: true,
    windowsEnabled: true,
    platform: 'win32' as const,
    version: overrides?.version ?? '2.0.0',
    commit: overrides?.commit ?? COMMIT_V2,
    region: 'global' as const,
    appData,
    source,
    boot: state.boot,
    machine,
  });

  const retired = await exitedChild(0);
  const binding = managedBinding(context());
  expect(await runManagedCoordinator(context(), retired.pid!, binding, {
    async preflight() {
      const gate = await openGate();
      try { await gate.cutover.verifyRetirement(source); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
      finally { await gate.release(); }
    },
    async start() { throw new Error('unexpected start'); },
  })).toBe('REBOOT');

  state.boot = 'win32:v2:' + randomUUID();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  state.started = Date.now() - 1_000;
  const token = randomUUID();
  const epV2: CutoverEndpoint = {
    instanceId: randomUUID(),
    pid: process.pid + 45001,
    baseUrl: 'http://127.0.0.1:45001',
    version: '2.0.0',
    commit: COMMIT_V2,
    region: 'global',
  };
  let closeV2: (() => Promise<void>) | undefined;
  let leaseV2: { release(): void } | undefined;
  expect(await runManagedCoordinator(context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await openGate();
      try {
        leaseV2 = await acquireHostAdmission(source, {
          verifyRetirement: p => gate.cutover.verifyRetirement(p),
          fenceDatabases: async () => {},
          sealRetirement: () => gate.cutover.sealRetirement?.(),
        }, true);
        dispose.push(() => leaseV2?.release());
      } finally { await gate.release(); }
      closeV2 = await startCutoverSocketServer(source, token, epV2, { version: '2.0.0', commit: COMMIT_V2, region: 'global' });
      return { pid: epV2.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');

  await closeV2!();
  leaseV2!.release();
  rmSync(join(source, 'host-endpoint.json'), { force: true });

  const exit75 = await exitedChild(75);
  expect(await runManagedCoordinator(context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await openGate();
      let code = 1;
      try { await gate.cutover.verifyRetirement(source); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      finally { await gate.release(); }
      expect(code).toBe(75);
      return exit75;
    },
  })).toBe('REBOOT');

  const okAbsent = await managedRoute(context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(okAbsent, k => k)).toContain('[PH-REBOOT]');

  const epMismatch: CutoverEndpoint = {
    instanceId: randomUUID(),
    pid: process.pid + 45002,
    baseUrl: 'http://127.0.0.1:45002',
    version: '2.0.0',
    commit: COMMIT_V2_ALT,
    region: 'global',
  };
  const closeMismatch = await startCutoverSocketServer(source, token, epMismatch, { version: '2.0.0', commit: COMMIT_V2_ALT, region: 'global' });
  const liveMismatchErr = await managedRoute(context(), 'REBOOT').catch(e => e);
  expect(liveMismatchErr).toBeInstanceOf(Error);
  expect(recoveryStage(liveMismatchErr)).not.toBe('REBOOT');
  await closeMismatch();
  rmSync(join(source, 'host-endpoint.json'), { force: true });

  const epSwapped: CutoverEndpoint = {
    instanceId: randomUUID(),
    pid: process.pid + 45003,
    baseUrl: 'http://127.0.0.1:45003',
    version: '1.9.0',
    commit: COMMIT_V1,
    region: 'global',
  };
  const closeSwap = await startCutoverSocketServer(
    source,
    token,
    epSwapped,
    { version: '1.9.0', commit: COMMIT_V1, region: 'global' },
    () => writeFileSync(join(source, 'host-endpoint.json'), JSON.stringify(epV2), { mode: 0o600 }),
  );
  const swapErr = await managedRoute(context(), 'REBOOT').catch(e => e);
  expect(swapErr).toBeInstanceOf(Error);
  expect(recoveryStage(swapErr)).not.toBe('REBOOT');
  await closeSwap();
  rmSync(join(source, 'host-endpoint.json'), { force: true });

  const lockDb = new DatabaseSync(join(source, 'cindy-host-service.lock.db'));
  lockDb.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  try {
    const busyErr = await managedRoute(context(), 'REBOOT').catch(e => e);
    expect(busyErr).toBeInstanceOf(Error);
    expect(recoveryStage(busyErr)).not.toBe('REBOOT');
  } finally {
    lockDb.exec('COMMIT');
    lockDb.close();
  }

  state.boot = 'win32:v2:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  state.started = Date.now() - 1_000;
  state.bootType = 1;
  const exit75Fast = await exitedChild(75);
  expect(await runManagedCoordinator(context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await openGate();
      let code = 1;
      try { await gate.cutover.verifyRetirement(source); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      finally { await gate.release(); }
      expect(code).toBe(75);
      return exit75Fast;
    },
  })).toBe('REBOOT');
  const fastRouteErr = await managedRoute(context(), 'REBOOT').catch(e => e);
  expect(recoveryMessage(fastRouteErr, k => k)).toContain('[PH-REBOOT]');

  state.boot = 'win32:v2:' + randomUUID();
  vi.setSystemTime(Date.now() + 60_000);
  state.started = Date.now() - 1_000;
  state.bootType = 0;
  const epCold: CutoverEndpoint = {
    instanceId: randomUUID(),
    pid: process.pid + 45004,
    baseUrl: 'http://127.0.0.1:45004',
    version: '2.0.0',
    commit: COMMIT_V2,
    region: 'global',
  };
  expect(await runManagedCoordinator(context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const gate = await openGate();
      try {
        const occ = await acquireHostAdmission(source, {
          verifyRetirement: p => gate.cutover.verifyRetirement(p),
          fenceDatabases: async () => {},
          sealRetirement: () => gate.cutover.sealRetirement?.(),
        }, true);
        dispose.push(() => occ.release());
      } finally { await gate.release(); }
      await startCutoverSocketServer(source, token, epCold, { version: '2.0.0', commit: COMMIT_V2, region: 'global' });
      return { pid: epCold.pid, exitCode: null, signalCode: null };
    },
  })).toBe('CLIENT');
  expect(await managedRoute(context())).toBe('attach');
  const afterCold = await managedRoute(context(), 'REBOOT').catch(e => e);
  expect(recoveryStage(afterCold)).not.toBe('REBOOT');
});
