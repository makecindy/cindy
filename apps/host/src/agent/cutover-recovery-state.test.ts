import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {
  AdmissionError, enterLegacyWriter, isHostProfileAdopted, WRITER_ADMISSION_LEDGER_FILE,
} from '@cindy/maker-core/handover-gate';
import {
  cutoverProof, cutoverScope, cutoverSocket, proofMatches, publishWindowsTransportClose,
  retireDesktopTransports, retirementFileIdentity,
} from '../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { managedBinding, managedRoute, readManagedReceipt, runManagedCoordinator } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { recoveryMessage, recoveryStage } from '../../../desktop/src/main/profileHandoverRecovery.js';
import { managedCutoverExitCode, spawnNotStartedError } from '../../../desktop/src/main/profileHandoverRecoveryCore.js';
import { finishHostShutdown } from '../finish-host-shutdown.ts';
import { admitHostProfile } from './handover-admission.js';
import { createOwnerBoundaryStop } from './owner-boundary.ts';
import { captureCutoverStartup, monitorOriginalRegistration, openProductionCutover, startHostProfileCutover } from './production-cutover.js';
import { openRebootWitness } from './reboot-witness.js';
import { localWriterBoot } from './retirement-coordinator.js';
import type { WindowsCutoverPorts } from './windows-production-cutover.js';
import { createWindowsShutdownLifecycle } from './windowsShutdownLifecycleCore.js';

const linuxDedicatedTargetOnly = process.platform === 'linux'
  && 'Linux Host admission requires importSource and the dedicated CindyHost target before any Windows reboot decision';

function profileSnapshot(profile: string) {
  const entries = new Map<string, string>();
  const walk = (relative: string) => {
    for (const entry of readdirSync(join(profile, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) {
        entries.set(path + '/', 'directory');
        walk(path);
      } else {
        entries.set(path, entry.isFile() ? createHash('sha256').update(readFileSync(join(profile, path))).digest('hex') : 'special');
      }
    }
  };
  walk('');
  return entries;
}

async function exitedChild(code: number) {
  const child = spawn(process.execPath, ['-e', `process.exit(${code})`], { stdio: 'ignore' });
  await once(child, 'exit');
  return child;
}

function createWindowsHostCutoverFixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'host-cutover-rec-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = linuxCutoverPaths(root, 'global');
  const profile = paths.source;
  const staging = join(root, 'staging');
  mkdirSync(join(staging, '.dev-instances'), { recursive: true, mode: 0o700 });
  renameSync(staging, profile);
  const account = join(profile, 'cindy-rec.db');
  const accountDb = new DatabaseSync(account);
  accountDb.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('ok')");
  accountDb.close();
  const drizzle = join(root, 'drizzle');
  mkdirSync(drizzle, { recursive: true });
  writeFileSync(join(drizzle, '0000_init.sql'), 'SELECT 1');
  prepareMigrationRuntimeManifest(account, drizzle, 0);

  const boot1 = 'win32:v2:' + randomUUID();
  const machine = 'd'.repeat(64);
  publishWindowsTransportClose(profile, boot1, 'owner-host', 2, () => {});
  const state = {
    boot: boot1,
    bootType: 0,
    started: Date.now() - 1_000,
    writers: [] as number[],
    lock: new AbortController(),
    held: true,
    services: 0,
    inspections: 0,
  };
  const ports: WindowsCutoverPorts = {
    async boot() { return { boot: state.boot, machine }; },
    async acquire(dir) {
      assert.equal(dir, profile);
      const ctrl = state.lock = new AbortController();
      return {
        singletonPid: 77,
        signal: ctrl.signal,
        assertCurrent() { if (!state.held) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
        async release() { ctrl.abort(); },
      };
    },
    async inspect(dir, pid) {
      assert.equal(dir, profile);
      assert.equal(pid, 77);
      state.inspections++;
      return { bootType: state.bootType, started: state.started, singleton: '98765', writers: [...state.writers] };
    },
  };
  const launchHost = async () => {
    const snap = await captureCutoverStartup(profile, true, { enabled: true, ports });
    return startHostProfileCutover(profile, snap, drizzle, () => false, () => { state.services++; });
  };
  const context = () => ({
    packaged: true, managed: true, windowsEnabled: true, platform: 'win32' as const,
    version: '1.2.3', region: 'global' as const, appData: root, source: profile, boot: state.boot, machine,
  });
  const startServer = async (endpoint: { instanceId: string; pid: number; baseUrl: string }) => {
    const token = randomUUID();
    const scope = cutoverScope(profile);
    writeFileSync(join(profile, 'host-api-token'), token);
    const server = createServer((req, res) => {
      const nonce = String(req.headers['x-cindy-challenge']);
      if (!proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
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
    t.after(close);
    writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    return close;
  };
  return { root, profile, drizzle, state, context, launchHost, startServer };
}

test('H1: managedCutoverExitCode maps WRITER_RESTART_REQUIRED to exit 75 in both preflight and start without mapping other failures or unmanaged phase', () => {
  assert.equal(managedCutoverExitCode('preflight', new AdmissionError('WRITER_RESTART_REQUIRED')), 75);
  assert.equal(managedCutoverExitCode('start', new AdmissionError('WRITER_RESTART_REQUIRED')), 75);
  assert.equal(managedCutoverExitCode(undefined, new AdmissionError('WRITER_RESTART_REQUIRED')), undefined);
  assert.equal(managedCutoverExitCode('preflight', new AdmissionError('WRITER_STILL_RUNNING')), undefined);
  assert.equal(managedCutoverExitCode('start', new AdmissionError('WRITER_STILL_RUNNING')), undefined);
  assert.equal(managedCutoverExitCode('start', new AdmissionError('HANDOVER_UNVERIFIED')), undefined);
  assert.equal(managedCutoverExitCode('start', new Error('WRITER_RESTART_REQUIRED')), undefined);
});

test('H2: finishHostShutdown + finishCleanShutdown only record clean exit after error-free un-aborted drain', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;

  const first = await f.launchHost();
  let removed = 0;
  try {
    const boundary = createOwnerBoundaryStop({ beginStop() {} });
    await assert.rejects(finishHostShutdown(boundary, {
      stopAccepting: async h => { await h; return { drained: true }; },
      closeAllConnections() {},
    }, {
      handoff: async () => {},
      prepare: async errors => { errors.push(new Error('drain-failed')); },
      dispose: async () => {},
      stopProxy: async () => {},
      closeResources() {},
      releaseService() {},
    }).then(() => first.finishCleanShutdown(() => { removed++; })), AggregateError);
    assert.equal(removed, 0);
  } finally {
    await first.closeAfterShutdown(first.release);
  }
  const dbAfterFail = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    assert.equal(dbAfterFail.prepare('SELECT * FROM windows_reboot WHERE id=1').get(), undefined);
  } finally { dbAfterFail.close(); }

  await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.tick(60_000);
  f.state.started = Date.now() - 1_000;

  const second = await f.launchHost();
  try {
    f.state.lock.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
    await second.finishCleanShutdown(() => { removed++; });
    assert.equal(removed, 0);
  } finally {
    await second.closeAfterShutdown(second.release);
  }
  const dbAfterAbort = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    assert.equal(dbAfterAbort.prepare('SELECT * FROM windows_reboot WHERE id=1').get(), undefined);
  } finally { dbAfterAbort.close(); }

  await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.tick(60_000);
  f.state.started = Date.now() - 1_000;

  const third = await f.launchHost();
  try {
    const boundary = createOwnerBoundaryStop({ beginStop() {} });
    await finishHostShutdown(boundary, {
      stopAccepting: async h => { await h; return { drained: true }; },
      closeAllConnections() {},
    }, {
      handoff: async () => {},
      prepare: async () => {},
      dispose: async () => {},
      stopProxy: async () => {},
      closeResources() {},
      releaseService() {},
    }).then(() => third.finishCleanShutdown(() => { removed++; }));
    assert.equal(removed, 1);
  } finally {
    await third.closeAfterShutdown(third.release);
  }
  const dbAfterClean = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    const row = dbAfterClean.prepare('SELECT clean, boot FROM windows_reboot WHERE id=1').get() as { clean: string | null; boot: string };
    assert.equal(typeof row.clean, 'string');
    assert.ok(row.clean && row.clean.length > 0);
    assert.equal(row.boot, f.state.boot);
  } finally { dbAfterClean.close(); }
});

test('a proxy helper that writes at every Host start neither repeats the restart nor blocks a normal reopen', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  let starts = 0;
  const startWithHelper = () => {
    const folder = join(f.profile, 'proxy-helper', 'Local Storage', 'leveldb');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'LOG'), `start ${++starts}`);
    return f.launchHost();
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await assert.rejects(startWithHelper(), { code: 'WRITER_RESTART_REQUIRED' });
  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.tick(60_000);
  f.state.started = Date.now() - 1_000;

  for (const opening of ['after the one restart', 'after a normal close', 'after another normal close']) {
    const host = await startWithHelper().catch((error: unknown) => assert.fail(`${opening}: ${String(error)}`));
    try { await host.finishCleanShutdown(() => {}); }
    finally { await host.closeAfterShutdown(host.release); }
  }
  assert.equal(starts, 4);
  writeFileSync(join(f.profile, 'settings.json'), '{}');
  await assert.rejects(startWithHelper(), { code: 'WRITER_RESTART_REQUIRED' }, 'any other change still needs a restart');
});

test('H3: windowsShutdownLifecycleCore distinguishes query, cancel, confirm, timeout, drain error and barrier abort', async () => {
  let barrier = true;
  let drains = 0;
  let resolveDrain!: () => void;
  let rejectDrain!: (err: Error) => void;
  const life = createWindowsShutdownLifecycle({
    drainTimeoutMs: 80,
    isBarrierCurrent: () => barrier,
    drainAndShutdown: () => new Promise<void>((res, rej) => { drains++; resolveDrain = res; rejectDrain = rej; }),
  });

  assert.equal(life.phase(), 'running');
  assert.equal(life.canRecordCleanExit(), false);

  assert.equal(life.onQueryEndSession('q1'), true);
  assert.equal(life.phase(), 'querying');
  assert.equal(life.activeQueryId(), 'q1');
  assert.equal(drains, 0);
  assert.equal(life.canRecordCleanExit(), false);

  assert.equal(life.onCancelEndSession('wrong-id'), false);
  assert.equal(life.phase(), 'querying');
  assert.equal(life.onCancelEndSession('q1'), true);
  assert.equal(life.phase(), 'running');
  assert.equal(life.activeQueryId(), null);
  assert.equal(drains, 0);
  assert.equal(life.canRecordCleanExit(), false);

  assert.equal(life.onQueryEndSession('q2'), true);
  assert.equal(await life.onConfirmEndSession('wrong-id'), false);
  assert.equal(drains, 0);
  const p1 = life.onConfirmEndSession('q2');
  const p2 = life.onConfirmEndSession('q2');
  assert.equal(drains, 1);
  assert.equal(life.phase(), 'draining');
  assert.equal(life.canRecordCleanExit(), false);
  resolveDrain();
  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(life.phase(), 'drained');
  assert.equal(life.canRecordCleanExit(), true);
  barrier = false;
  assert.equal(life.canRecordCleanExit(), false);

  const timeoutLife = createWindowsShutdownLifecycle({
    drainTimeoutMs: 30,
    isBarrierCurrent: () => true,
    drainAndShutdown: () => new Promise<void>(() => {}),
  });
  assert.equal(await timeoutLife.onConfirmEndSession(), false);
  assert.equal(timeoutLife.phase(), 'failed');
  assert.equal(timeoutLife.failureReason(), 'drain-timeout');
  assert.equal(timeoutLife.canRecordCleanExit(), false);

  const errLife = createWindowsShutdownLifecycle({
    drainTimeoutMs: 100,
    isBarrierCurrent: () => true,
    drainAndShutdown: () => new Promise<void>((_, rej) => { rejectDrain = rej; }),
  });
  const pe = errLife.onConfirmEndSession();
  rejectDrain(new Error('flush-failed'));
  assert.equal(await pe, false);
  assert.equal(errLife.phase(), 'failed');
  assert.equal(errLife.failureReason(), 'drain-error');
  assert.equal(errLife.canRecordCleanExit(), false);

  let barrierMid = true;
  const abortedLife = createWindowsShutdownLifecycle({
    drainTimeoutMs: 100,
    isBarrierCurrent: () => barrierMid,
    drainAndShutdown: async () => { barrierMid = false; },
  });
  assert.equal(await abortedLife.onConfirmEndSession(), false);
  assert.equal(abortedLife.phase(), 'failed');
  assert.equal(abortedLife.failureReason(), 'barrier-aborted');
  assert.equal(abortedLife.canRecordCleanExit(), false);
});

test('H4: end-to-end real Host cutover + coordinator G2 Fast Startup recovery, spawn retry, and G1 abnormal-exit reboot recovery', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  const pre = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() {
      try { await f.launchHost(); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() { throw new Error('unexpected start'); },
  });
  assert.equal(pre, 'REBOOT');

  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 1;

  const exit75Fast = await exitedChild(75);
  const fastRes = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      let code = 1;
      try { await f.launchHost(); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      assert.equal(code, 75);
      return exit75Fast;
    },
  });
  assert.equal(fastRes, 'REBOOT');
  assert.equal(isHostProfileAdopted(f.profile), false);
  const fastRoute = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  assert.match(recoveryMessage(fastRoute as AdmissionError, k => k), /\[PH-REBOOT\]/);

  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.tick(60_000);
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 0;

  const spawnErrRes = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      const bad = spawn(join(f.root, 'no-such-binary'), [], { stdio: 'ignore' });
      try { await once(bad, 'spawn'); }
      catch (err) {
        assert.equal(bad.pid, undefined);
        throw spawnNotStartedError(err);
      }
      throw new Error('unreachable');
    },
  });
  assert.equal(spawnErrRes, 'OFFLINE');
  assert.equal(isHostProfileAdopted(f.profile), false);

  const ep1 = { instanceId: randomUUID(), pid: process.pid + 43001, baseUrl: 'http://127.0.0.1:43001' };
  let host1: Awaited<ReturnType<typeof f.launchHost>> | undefined;
  let close1: (() => Promise<void>) | undefined;
  const admitRes = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      host1 = await f.launchHost();
      t.after(() => host1?.closeAfterShutdown(host1.release));
      close1 = await f.startServer(ep1);
      return { pid: ep1.pid, exitCode: null, signalCode: null };
    },
  });
  assert.equal(admitRes, 'CLIENT');
  assert.equal(isHostProfileAdopted(f.profile), true);

  await close1!();
  await host1!.closeAfterShutdown(host1!.release);
  host1 = undefined;

  const exit75Crash = await exitedChild(75);
  const crashRes = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      let code = 1;
      try { await f.launchHost(); }
      catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
      assert.equal(code, 75);
      return exit75Crash;
    },
  });
  assert.equal(crashRes, 'REBOOT');
  const adoptedRebootErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  assert.match(recoveryMessage(adoptedRebootErr as AdmissionError, k => k), /\[PH-REBOOT\]/);

  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.tick(60_000);
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 0;
  const ep2 = { instanceId: randomUUID(), pid: process.pid + 43002, baseUrl: 'http://127.0.0.1:43002' };
  let host2: Awaited<ReturnType<typeof f.launchHost>> | undefined;
  const recoveredRes = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      host2 = await f.launchHost();
      t.after(() => host2?.closeAfterShutdown(host2.release));
      await f.startServer(ep2);
      return { pid: ep2.pid, exitCode: null, signalCode: null };
    },
  });
  assert.equal(recoveredRes, 'CLIENT');
  assert.equal(await managedRoute(f.context()), 'attach');
  host2!.admission!.assertCurrent();

  const forgedLive = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  assert.ok(forgedLive instanceof Error);
  assert.equal(forgedLive.message, 'HANDOVER_UNVERIFIED');
  assert.equal(recoveryStage(forgedLive), undefined);

  await host2!.closeAfterShutdown(host2!.release);
  host2 = undefined;
  const ledgerCheck = new DatabaseSync(join(f.profile, WRITER_ADMISSION_LEDGER_FILE), { readOnly: true });
  try {
    const row = ledgerCheck.prepare('SELECT state FROM handover').get() as { state: string };
    assert.equal(row.state, 'host');
  } finally { ledgerCheck.close(); }

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = (globalThis as Record<symbol, { first: number[]; seed: number }>)[Symbol.for('cindy.testSlowFs')];
    assert.ok(slow.first.some(n => n > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('H5: after adopted clean exit, external client write allows clean restart while in-profile client late-write and legacy business write both fail closed into verified G1 REBOOT', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());

  const pre = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() {
      try { await f.launchHost(); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() { throw new Error('unexpected start'); },
  });
  assert.equal(pre, 'REBOOT');

  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;

  const cleanCycle = async (port: number) => {
    const ep = { instanceId: randomUUID(), pid: process.pid + port, baseUrl: `http://127.0.0.1:${port}` };
    let live: Awaited<ReturnType<typeof f.launchHost>> | undefined;
    let closeServer: (() => Promise<void>) | undefined;
    const res = await runManagedCoordinator(f.context(), retired.pid!, binding, {
      async preflight() { throw new Error('unexpected'); },
      async start() {
        live = await f.launchHost();
        closeServer = await f.startServer(ep);
        return { pid: ep.pid, exitCode: null, signalCode: null };
      },
    });
    assert.equal(res, 'CLIENT');
    await closeServer!();
    try {
      await live!.finishCleanShutdown(() => rmSync(join(f.profile, 'host-endpoint.json'), { force: true }));
    } finally {
      await live!.closeAfterShutdown(live!.release);
    }
  };

  await cleanCycle(43101);
  const isolatedClientDir = join(f.root, 'isolated-client-data');
  mkdirSync(isolatedClientDir, { recursive: true });
  writeFileSync(join(isolatedClientDir, 'window-state.json'), '{"width":1200}');
  await cleanCycle(43102);

  for (const [kind, mutate] of [
    ['in-profile client late-write (G3 scenario without G3 stacked)', () => {
      writeFileSync(join(f.profile, 'window-state.json'), '{"width":1440}');
      writeFileSync(join(f.profile, 'Preferences'), '{"browser":{}}');
    }],
    ['in-profile legacy business write', () => {
      const ownerDir = join(f.profile, 'owners', 'owner-host');
      mkdirSync(ownerDir, { recursive: true });
      writeFileSync(join(ownerDir, 'settings.json'), '{"theme":"dark"}');
    }],
  ] as const) {
    mutate();
    assert.throws(() => enterLegacyWriter(f.profile), { code: 'HOST_PROFILE_ADOPTED' }, kind);
    const exit75 = await exitedChild(75);
    const recRes = await runManagedCoordinator(f.context(), retired.pid!, binding, {
      async preflight() { throw new Error('unexpected'); },
      async start() {
        let code = 1;
        try { await f.launchHost(); }
        catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
        assert.equal(code, 75, kind);
        return exit75;
      },
    });
    assert.equal(recRes, 'REBOOT', kind);
    const routeErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
    assert.match(recoveryMessage(routeErr as AdmissionError, k => k), /\[PH-REBOOT\]/, kind);
    const witnessRow = (() => {
      const db = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT boot, clean FROM windows_reboot WHERE id=1').get() as { boot: string; clean: string | null }; }
      finally { db.close(); }
    })();
    assert.equal(witnessRow.boot, f.state.boot, kind);
    assert.equal(witnessRow.clean, null, kind);

    if (kind.includes('client')) {
      rmSync(join(f.profile, 'window-state.json'), { force: true });
      rmSync(join(f.profile, 'Preferences'), { force: true });
      await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' }, 'same-boot revert must not bypass invalidated clean marker');
    }

    f.state.boot = 'win32:v2:' + randomUUID();
    t.mock.timers.tick(60_000);
    f.state.started = Date.now() - 1_000;
    if (!kind.includes('client')) {
      writeFileSync(join(f.profile, 'owners', 'owner-host', 'settings.json'), '{"theme":"light"}');
      await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' }, 'post-reboot business write must still fail closed');
      f.state.boot = 'win32:v2:' + randomUUID();
      t.mock.timers.tick(60_000);
      f.state.started = Date.now() - 1_000;
    }
    await cleanCycle(kind.includes('client') ? 43103 : 43104);
  }
});

test('H6: macOS clean_exit invalidates on post-clean in-profile write, blocks same-boot revert, and recovers in one cold reboot', {
  skip: process.platform !== 'darwin',
}, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'macos-clean-exit-rec-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile, { recursive: true });
  mkdirSync(drizzle, { recursive: true });
  writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  const account = join(profile, 'cindy-owner.db');
  const accountDb = new DatabaseSync(account);
  accountDb.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('ok')");
  accountDb.close();
  prepareMigrationRuntimeManifest(account, drizzle, 0);

  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  const witnessFile = join(profile, 'handover-reboot.sqlite');
  const links = lstatSync(witnessFile, { bigint: true }).nlink;
  const retired = (() => {
    const db = new DatabaseSync(witnessFile, { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM transport_close').get() as {
        id: string; boot: string; owner: string; generation: number; shared: SQLOutputValue;
      };
      return {
        unpublished: undefined,
        id: row.id,
        boot: row.boot,
        identity: retirementFileIdentity(witnessFile, links),
        owner: row.owner,
        generation: Number(row.generation),
        shared: row.shared,
      };
    } finally { db.close(); }
  })();
  const initialBoot = await localWriterBoot();
  const monitorRegistration = () => {
    const registration = monitorOriginalRegistration(profile);
    try { return registration.initial; } finally { registration.close(); }
  };
  const makeSnapshot = (bootId: string) => ({
    scope: cutoverScope(profile),
    before: new Map(),
    boot: { machine: initialBoot.machine, boot: bootId },
    retired,
    registered: monitorRegistration(),
    quietSinceBoot: true,
    revision: String(lstatSync(profile, { bigint: true }).ctimeNs),
  });
  const barrier = async () => {
    const ac = new AbortController();
    return { signal: ac.signal, assertCurrent: () => ac.signal.throwIfAborted(), async release() { ac.abort(); } };
  };
  const open = async (bootId: string) => (await openProductionCutover(profile, makeSnapshot(bootId), barrier, async () => new Map()))!;

  const boot0 = initialBoot.boot;
  const prior = await open(boot0);
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally { await prior.release(); }

  const runClean = async (bootId: string) => {
    const session = await open(bootId);
    try {
      const occ = await admitHostProfile(profile, drizzle, session.cutover);
      try {
        occ.admission!.assertCurrent();
        await session.checkpoint();
        await session.finishClean(() => occ.release());
      } finally { occ.release(); }
    } finally { await session.release(); }
  };

  const boot1 = 'darwin:' + randomUUID();
  await runClean(boot1);
  writeFileSync(join(root, 'external-client-window-state.json'), '{"width":1200}');
  await runClean(boot1);
  assert.equal(readManagedReceipt(witnessFile, false).cleanExit, true);

  const lateFile = join(profile, 'window-state.json');
  writeFileSync(lateFile, '{"width":1440}');
  const rejected = await open(boot1);
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, rejected.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally { await rejected.release(); }
  assert.equal(readManagedReceipt(witnessFile, false).cleanExit, false);

  const cleanRows = (() => {
    const db = new DatabaseSync(witnessFile, { readOnly: true });
    try { return (db.prepare('SELECT count(*) AS n FROM clean_exit').get() as { n: number }).n; }
    finally { db.close(); }
  })();
  assert.equal(cleanRows, 0);

  rmSync(lateFile, { force: true });
  const reverted = await open(boot1);
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, reverted.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally { await reverted.release(); }

  const boot2 = 'darwin:' + randomUUID();
  await runClean(boot2);
});

test('H7: Linux refuses the same-directory Windows ports fixture at the dedicated-target admission check before any Windows reboot decision and writes nothing', {
  skip: process.platform !== 'linux',
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  const before = profileSnapshot(f.profile);
  assert.equal(isHostProfileAdopted(f.profile), false);

  await assert.rejects(f.launchHost(), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(f.state.inspections, 1);
  assert.equal(f.state.services, 1);

  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());
  let preflights = 0;
  const route = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() {
      preflights++;
      try { await f.launchHost(); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() { throw new Error('unexpected start'); },
  });
  assert.equal(route, 'VERIFY');
  assert.equal(preflights, 1);
  assert.equal(f.state.inspections, 2);
  assert.equal(f.state.services, 2);
  assert.equal(isHostProfileAdopted(f.profile), false);

  const after = profileSnapshot(f.profile);
  for (const [path, digest] of before) assert.equal(after.get(path), digest, path);
  assert.deepEqual([...after.keys()].filter(path => !before.has(path)), [WRITER_ADMISSION_LEDGER_FILE]);
  const ledger = new DatabaseSync(join(f.profile, WRITER_ADMISSION_LEDGER_FILE), { readOnly: true });
  try {
    assert.deepEqual(ledger.prepare('SELECT name FROM sqlite_schema').all(), []);
  } finally { ledger.close(); }
  const witness = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    assert.equal(witness.prepare("SELECT name FROM sqlite_schema WHERE name='windows_reboot'").get(), undefined);
  } finally { witness.close(); }
});

async function startSqliteLockHolder(
  dbPath: string,
  mode: 'exclusive' | 'shared',
  holdMs: number | 'until-stdin',
) {
  const script = mode === 'exclusive'
    ? `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      db.exec('PRAGMA synchronous=FULL; BEGIN EXCLUSIVE');
      process.stdout.write('LOCKED\\n');
      const finish = () => {
        try { if (db.isTransaction) db.exec('COMMIT'); } finally { db.close(); process.exit(0); }
      };
      ${holdMs === 'until-stdin'
        ? 'process.stdin.resume(); process.stdin.once("end", finish);'
        : `setTimeout(finish, ${holdMs});`}
    `
    : `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
      db.prepare('SELECT id FROM transport_close LIMIT 2').all();
      process.stdout.write('LOCKED\\n');
      const finish = () => {
        try { if (db.isTransaction) db.exec('COMMIT'); } finally { db.close(); process.exit(0); }
      };
      ${holdMs === 'until-stdin'
        ? 'process.stdin.resume(); process.stdin.once("end", finish);'
        : `setTimeout(finish, ${holdMs});`}
    `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    const onData = (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('LOCKED')) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`lock holder exited early (${code}): ${stderr}`));
    };
    const cleanup = () => {
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    };
    child.stdout.setEncoding('utf8').on('data', onData);
    child.once('exit', onExit);
  });
  return {
    async release() {
      if (child.exitCode === null && child.signalCode === null) {
        if (holdMs === 'until-stdin') {
          child.stdin.end();
        }
        try {
          await once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
        } catch {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await once(child, 'exit');
          }
        }
      }
    },
  };
}

async function createMacAdoptedReceiptFixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'host-cutover-busy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = linuxCutoverPaths(root, 'global');
  const profile = paths.source;
  const staging = join(root, 'staging');
  mkdirSync(join(staging, '.dev-instances'), { recursive: true, mode: 0o700 });
  renameSync(staging, profile);
  const account = join(profile, 'cindy-busy.db');
  const accountDb = new DatabaseSync(account);
  accountDb.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0')");
  accountDb.close();
  const drizzle = join(root, 'drizzle');
  mkdirSync(drizzle, { recursive: true });
  writeFileSync(join(drizzle, '0000_init.sql'), 'SELECT 1');
  prepareMigrationRuntimeManifest(account, drizzle, 0);

  const initialBoot = await localWriterBoot();
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'owner-busy', generation: 1 }), () => true, async () => {});
  const receiptFile = join(profile, 'handover-reboot.sqlite');
  const ledgerFile = join(profile, WRITER_ADMISSION_LEDGER_FILE);
  const ledger = new DatabaseSync(ledgerFile);
  try {
    ledger.exec('PRAGMA journal_mode=DELETE; CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
    ledger.prepare("INSERT INTO handover VALUES(1, 'host', ?)").run(profile);
  } finally { ledger.close(); }
  writeFileSync(join(profile, 'writer-admission.adopted.json'), JSON.stringify({ version: 1, profile }));

  const nextBoot = 'darwin:' + randomUUID();
  const context = {
    packaged: true, managed: true, windowsEnabled: false, platform: 'darwin' as const,
    version: '1.2.3', region: 'global' as const, appData: root, source: profile, boot: nextBoot, machine: initialBoot.machine,
  };
  const startServer = async (endpoint: { instanceId: string; pid: number; baseUrl: string }) => {
    const token = randomUUID();
    const scope = cutoverScope(profile);
    writeFileSync(join(profile, 'host-api-token'), token);
    const server = createServer((req, res) => {
      const nonce = String(req.headers['x-cindy-challenge']);
      if (!proofMatches(req.headers['x-cindy-proof'], cutoverProof(token, 'client', scope, endpoint, nonce))) {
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
    t.after(close);
    writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    return close;
  };
  return { root, profile, drizzle, receiptFile, initialBoot, nextBoot, context, startServer };
}

test('H8: two-process transient writer lock on handover-reboot.sqlite waits cleanly instead of failing readManagedReceipt or coordinator to VERIFY', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = await createMacAdoptedReceiptFixture(t);
  const directHolder = await startSqliteLockHolder(f.receiptFile, 'exclusive', 80);
  try {
    const snap = readManagedReceipt(f.receiptFile, false);
    assert.equal(snap.transport.owner, 'owner-busy');
  } finally {
    await directHolder.release();
  }

  const retired = await exitedChild(0);
  const binding = managedBinding(f.context);
  const endpoint = { instanceId: randomUUID(), pid: process.pid, baseUrl: 'http://127.0.0.1:41901' };
  let holder: Awaited<ReturnType<typeof startSqliteLockHolder>> | undefined;
  const route = await runManagedCoordinator(f.context, retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() {
      holder = await startSqliteLockHolder(f.receiptFile, 'exclusive', 150);
      await f.startServer(endpoint);
      return { pid: process.pid, exitCode: null, signalCode: null };
    },
  });
  await holder?.release();
  assert.equal(route, 'CLIENT');
});

test('H9: two-process transient reader lock on handover-reboot.sqlite lets openRebootWitness.consume commit cleanly', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'host-witness-busy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const receiptFile = join(root, 'handover-reboot.sqlite');
  const seed = new DatabaseSync(receiptFile);
  try {
    seed.exec('PRAGMA synchronous=FULL; CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    seed.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run('a'.repeat(48), 'darwin:' + randomUUID(), 'scope', 'id', 'owner', 0);
  } finally { seed.close(); }
  if (process.platform !== 'win32') chmodSync(receiptFile, 0o600);

  const witness = openRebootWitness(root);
  try {
    const scope = '1'.repeat(64);
    const machine = '2'.repeat(64);
    const priorBoot = 'darwin:' + randomUUID();
    const nextBoot = 'darwin:' + randomUUID();
    witness.remember({ scope, machine, boot: priorBoot, fingerprint: '3'.repeat(64) });

    const readerHolder = await startSqliteLockHolder(receiptFile, 'shared', 80);
    try {
      witness.consume({ scope, machine, boot: nextBoot });
    } finally {
      await readerHolder.release();
    }
    assert.equal(witness.read(), null);
    assert.deepEqual(witness.opened?.(), { scope, machine, boot: nextBoot });
  } finally {
    witness.close();
  }
});

test('H10: persistent exclusive lock on handover-reboot.sqlite maps to BUSY rather than VERIFY', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = await createMacAdoptedReceiptFixture(t);
  const binding = managedBinding(f.context);
  const retired = await exitedChild(0);

  const holder = await startSqliteLockHolder(f.receiptFile, 'exclusive', 'until-stdin');
  try {
    assert.throws(
      () => readManagedReceipt(f.receiptFile, false),
      error => error instanceof AdmissionError && recoveryStage(error) === 'BUSY',
    );
    const route = await runManagedCoordinator(f.context, retired.pid!, binding, {
      async preflight() { throw new Error('unexpected preflight'); },
      async start() { throw new Error('unexpected start'); },
    });
    assert.equal(route, 'BUSY');
  } finally {
    await holder.release();
  }
});

test('H11: corrupted or wrong-permission handover-reboot.sqlite still fails closed to VERIFY', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = await createMacAdoptedReceiptFixture(t);
  const binding = managedBinding(f.context);
  const retired = await exitedChild(0);

  chmodSync(f.receiptFile, 0o644);
  assert.throws(
    () => readManagedReceipt(f.receiptFile, false),
    error => recoveryStage(error) !== 'BUSY',
  );
  assert.equal(await runManagedCoordinator(f.context, retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { throw new Error('unexpected start'); },
  }), 'VERIFY');

  chmodSync(f.receiptFile, 0o600);
  writeFileSync(f.receiptFile, 'corrupted-not-a-sqlite-file');
  assert.throws(
    () => readManagedReceipt(f.receiptFile, false),
    error => recoveryStage(error) !== 'BUSY',
  );
  assert.equal(await runManagedCoordinator(f.context, retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight'); },
    async start() { throw new Error('unexpected start'); },
  }), 'VERIFY');
});

test('H12: macOS production cutover shutdown checkpoint bounds SQLite busy wait within shutdown budget while tolerating brief readers', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = await createMacAdoptedReceiptFixture(t);
  const snap = await captureCutoverStartup(f.profile, true);
  assert.ok(snap && !('linux' in snap) && !('windows' in snap));
  const barrier = async () => {
    const ac = new AbortController();
    return { signal: ac.signal, assertCurrent: () => ac.signal.throwIfAborted(), async release() { ac.abort(); } };
  };
  const preflightSession = (await openProductionCutover(f.profile, snap, barrier, async () => new Map()))!;
  try {
    await assert.rejects(admitHostProfile(f.profile, f.drizzle, preflightSession.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally { await preflightSession.release(); }

  const nextSnap = { ...snap, boot: { ...snap.boot, boot: f.nextBoot }, quietSinceBoot: true };
  const session = (await openProductionCutover(f.profile, nextSnap, barrier, async () => new Map()))!;
  t.after(() => session.release());
  const occ = await admitHostProfile(f.profile, f.drizzle, session.cutover);
  t.after(() => occ.release());

  const briefReader = await startSqliteLockHolder(f.receiptFile, 'shared', 60);
  try {
    await session.checkpoint();
  } finally {
    await briefReader.release();
  }

  const stuckWriter = await startSqliteLockHolder(f.receiptFile, 'exclusive', 'until-stdin');
  try {
    const startedAt = performance.now();
    await assert.rejects(
      session.checkpoint(),
      error => error instanceof AdmissionError && error.code === 'WRITER_STILL_RUNNING',
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 1_500, `expected bounded shutdown busy wait (<1500ms), got ${Math.round(elapsedMs)}ms`);
  } finally {
    await stuckWriter.release();
  }
});

test('H13: Windows cutover receipt readers and openWindowsCutover tolerate transient locks and fail BUSY on persistent lock', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  const receiptFile = join(f.profile, 'handover-reboot.sqlite');
  const briefWriter = await startSqliteLockHolder(receiptFile, 'exclusive', 80);
  try {
    assert.equal(readManagedReceipt(receiptFile, true).transport.owner, 'owner-host');
  } finally {
    await briefWriter.release();
  }

  const briefReader = await startSqliteLockHolder(receiptFile, 'shared', 80);
  try {
    await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
  } finally {
    await briefReader.release();
  }

  const stuckWriter = await startSqliteLockHolder(receiptFile, 'exclusive', 'until-stdin');
  try {
    assert.throws(
      () => readManagedReceipt(receiptFile, true),
      error => error instanceof AdmissionError && recoveryStage(error) === 'BUSY',
    );
  } finally {
    await stuckWriter.release();
  }
});

test('H14: managed coordinator upgrades a legacy win32 witness via preflight to win32:v2 and admits after one real cold reboot', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  const legacyBoot = 'win32:d0cd612f-ecf6-11f1-bddc-b08027d179ae';
  const receiptFile = join(f.profile, 'handover-reboot.sqlite');
  const db = new DatabaseSync(receiptFile);
  try {
    db.prepare('UPDATE transport_close SET boot=?').run(legacyBoot);
  } finally { db.close(); }

  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());
  let preflights = 0;
  const firstUpgrade = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() {
      preflights++;
      try { await f.launchHost(); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() { throw new Error('unexpected start on legacy upgrade boot'); },
  });
  assert.equal(firstUpgrade, 'REBOOT');
  assert.equal(preflights, 1);
  assert.equal(isHostProfileAdopted(f.profile), false);

  const db2 = new DatabaseSync(receiptFile);
  try {
    const row = db2.prepare('SELECT boot FROM windows_reboot WHERE id=1').get() as { boot: string };
    assert.equal(row.boot, f.state.boot);
    db2.prepare('UPDATE windows_reboot SET boot=? WHERE id=1').run(legacyBoot);
  } finally { db2.close(); }

  const checkpointFiles = readdirSync(f.root).filter(name => name.startsWith('.cindy-handover-') && name.endsWith('.json'));
  assert.equal(checkpointFiles.length, 1);
  const checkpointPath = join(f.root, checkpointFiles[0]);
  const savedCheckpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'));
  savedCheckpoint.witnessBoot = legacyBoot;
  writeFileSync(checkpointPath, JSON.stringify(savedCheckpoint));

  const secondUpgrade = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() {
      preflights++;
      try { await f.launchHost(); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() { throw new Error('unexpected start while upgrading legacy checkpoint'); },
  });
  assert.equal(secondUpgrade, 'REBOOT');
  assert.equal(preflights, 2);
  assert.equal(JSON.parse(readFileSync(checkpointPath, 'utf8')).witnessBoot, f.state.boot);
  assert.equal(isHostProfileAdopted(f.profile), false);

  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 0;

  const endpoint = { instanceId: randomUUID(), pid: process.pid + 43010, baseUrl: 'http://127.0.0.1:43010' };
  let hostLive: Awaited<ReturnType<typeof f.launchHost>> | undefined;
  let serverClose: (() => Promise<void>) | undefined;
  const admitted = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight after v2 cold reboot'); },
    async start() {
      hostLive = await f.launchHost();
      t.after(() => hostLive?.closeAfterShutdown(hostLive.release));
      serverClose = await f.startServer(endpoint);
      return { pid: endpoint.pid, exitCode: null, signalCode: null };
    },
  });
  try {
    assert.equal(admitted, 'CLIENT');
    assert.equal(isHostProfileAdopted(f.profile), true);
  } finally {
    await serverClose?.();
    if (hostLive) {
      await hostLive.closeAfterShutdown(hostLive.release);
      hostLive = undefined;
    }
  }
});

test('H14b: managed coordinator reconciles a legacy win32 checkpoint when interrupted after preflight already wrote a win32:v2 witness', {
  skip: linuxDedicatedTargetOnly,
}, async t => {
  const f = createWindowsHostCutoverFixture(t);
  const legacyBoot = 'win32:d0cd612f-ecf6-11f1-bddc-b08027d179ae';
  const receiptFile = join(f.profile, 'handover-reboot.sqlite');
  const db = new DatabaseSync(receiptFile);
  try {
    db.prepare('UPDATE transport_close SET boot=?').run(legacyBoot);
  } finally { db.close(); }

  const retired = await exitedChild(0);
  const binding = managedBinding(f.context());
  const seeded = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() {
      try { await f.launchHost(); return 1; }
      catch (err) { return err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED' ? 75 : 1; }
    },
    async start() { throw new Error('unexpected start during seed'); },
  });
  assert.equal(seeded, 'REBOOT');

  const checkpointFiles = readdirSync(f.root).filter(name => name.startsWith('.cindy-handover-') && name.endsWith('.json'));
  assert.equal(checkpointFiles.length, 1);
  const checkpointPath = join(f.root, checkpointFiles[0]);
  const staleCheckpoint = JSON.parse(readFileSync(checkpointPath, 'utf8'));
  staleCheckpoint.witnessBoot = legacyBoot;
  writeFileSync(checkpointPath, JSON.stringify(staleCheckpoint));

  const sameBoot = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight when v2 witness already persisted'); },
    async start() { throw new Error('unexpected start on same v2 boot'); },
  });
  assert.equal(sameBoot, 'REBOOT');
  assert.equal(JSON.parse(readFileSync(checkpointPath, 'utf8')).witnessBoot, f.state.boot);
  assert.equal(isHostProfileAdopted(f.profile), false);

  writeFileSync(checkpointPath, JSON.stringify(staleCheckpoint));
  f.state.boot = 'win32:v2:' + randomUUID();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  f.state.started = Date.now() - 1_000;
  f.state.bootType = 0;

  const endpoint = { instanceId: randomUUID(), pid: process.pid + 43011, baseUrl: 'http://127.0.0.1:43011' };
  let hostLive: Awaited<ReturnType<typeof f.launchHost>> | undefined;
  let serverClose: (() => Promise<void>) | undefined;
  const postReboot = await runManagedCoordinator(f.context(), retired.pid!, binding, {
    async preflight() { throw new Error('unexpected preflight after v2 cold reboot'); },
    async start() {
      hostLive = await f.launchHost();
      t.after(() => hostLive?.closeAfterShutdown(hostLive.release));
      serverClose = await f.startServer(endpoint);
      return { pid: endpoint.pid, exitCode: null, signalCode: null };
    },
  });
  try {
    assert.equal(postReboot, 'CLIENT');
    assert.equal(isHostProfileAdopted(f.profile), true);
  } finally {
    await serverClose?.();
    if (hostLive) {
      await hostLive.closeAfterShutdown(hostLive.release);
      hostLive = undefined;
    }
  }
});
