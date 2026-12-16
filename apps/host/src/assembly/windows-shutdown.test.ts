import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdmissionError, enterLegacyWriter, isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { publishWindowsTransportClose } from '../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { managedBinding, managedRoute, runManagedCoordinator } from '../../../desktop/src/main/profileHandoverLauncher.js';
import { recoveryMessage } from '../../../desktop/src/main/profileHandoverRecovery.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.ts';
import { captureCutoverStartup, startHostProfileCutover } from '../agent/production-cutover.js';
import {
  captureWindowsStartup,
  openWindowsCutover,
  type WindowsCutoverPorts,
} from '../agent/windows-production-cutover.js';
import {
  createWindowsShutdownCoordinator,
  parseWindowsShutdownSignal,
  type WindowsShutdownCommitGuard,
  type WindowsShutdownDispatchResult,
} from '../agent/windowsShutdownLifecycleCore.js';
import { publishHostEndpoint, readHostEndpoint } from '../control.mjs';
import { finishHostShutdown } from '../finish-host-shutdown.ts';
import {
  attachHostWindowsShutdown,
  createIpcWindowsShutdownSource,
  createManagedHostStop,
  probeWindowsNativeShutdownCapability,
  type ManagedHostStopOccupancy,
  type WindowsShutdownEventSource,
} from './windows-shutdown.js';

const PRODUCER_SCRIPT = [
  'process.on("message", (msg) => {',
  '  if (!msg || typeof msg !== "object") return;',
  '  if (msg.cmd === "emit") { process.send(msg.payload); return; }',
  '  if (msg.cmd === "crash") { process.exit(msg.code ?? 17); }',
  '  if (msg.cmd === "bye") { process.exit(0); }',
  '  if (msg.type === "ack") { process.send({ type: "observed-ack", replyId: msg.replyId, result: msg.result }); }',
  '});',
  'process.send({ type: "producer-ready", pid: process.pid });',
].join('\n');

const SUBPROCESS_TIMEOUT_MS = 5_000;
const TEARDOWN_TIMEOUT_MS = 2_000;

async function boundedWait<T>(promise: Promise<T>, label: string, timeoutMs = SUBPROCESS_TIMEOUT_MS): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function createManualShutdownTimer(startNowMs = 10_000) {
  let nowMs = startNowMs;
  const entries = new Map<number, { readonly ms: number; readonly callback: () => void }>();
  let nextId = 1;
  return {
    now: () => nowMs,
    pendingCount: () => entries.size,
    scheduleTimeout(onTimeout: () => void, ms: number): () => void {
      const id = nextId++;
      entries.set(id, { ms, callback: onTimeout });
      return () => { entries.delete(id); };
    },
    triggerNext(label = 'manual-shutdown-timer'): void {
      const first = entries.entries().next();
      assert.equal(first.done, false, `expected a pending timer for ${label}`);
      const [id, entry] = first.value;
      entries.delete(id);
      nowMs += entry.ms;
      entry.callback();
    },
  };
}

interface ControlledProducer {
  readonly child: ChildProcess;
  emitAndAwaitAck(payload: Record<string, unknown>, replyId: string): Promise<WindowsShutdownDispatchResult>;
  emitRaw(payload: unknown): void;
  crash(code?: number): Promise<void>;
  close(): Promise<void>;
}

async function spawnControlledProducer(t: TestContext): Promise<ControlledProducer> {
  const child = spawn(process.execPath, ['-e', PRODUCER_SCRIPT], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderrBuf = '';
  child.stderr?.on('data', (chunk: Buffer | string) => { stderrBuf = (stderrBuf + String(chunk)).slice(-4096); });
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  child.once('error', err => { spawnError = err; });
  const exitDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => { exited = true; exitCode = code; exitSignal = signal; resolve({ code, signal }); });
  });
  const diag = (): string =>
    `pid=${child.pid ?? 'none'} connected=${child.connected} exited=${exited} code=${exitCode} signal=${exitSignal} err=${spawnError?.message ?? 'none'} stderr=${JSON.stringify(stderrBuf.trim())}`;
  const waitExit = (label: string, ms = SUBPROCESS_TIMEOUT_MS) => boundedWait(exitDone, `${label} (${diag()})`, ms);
  const waitMessage = <T>(label: string, match: (msg: unknown) => T | undefined): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const deadline = AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS);
      const cleanup = () => {
        deadline.removeEventListener('abort', onTimeout);
        child.off('message', onMsg);
        child.off('exit', onExit);
        child.off('disconnect', onDisconnect);
        child.off('error', onErr);
      };
      const fail = (why: string) => { cleanup(); reject(new Error(`${why} for ${label} (${diag()})`)); };
      const onTimeout = () => fail('timed out');
      const onExit = () => fail('producer exited');
      const onDisconnect = () => fail('producer disconnected');
      const onErr = (err: Error) => fail(`producer error: ${err.message}`);
      const onMsg = (msg: unknown) => { const hit = match(msg); if (hit !== undefined) { cleanup(); resolve(hit); } };
      deadline.addEventListener('abort', onTimeout, { once: true });
      child.on('message', onMsg);
      child.once('exit', onExit);
      child.once('disconnect', onDisconnect);
      child.once('error', onErr);
    });

  t.after(async () => {
    if (exited) return;
    if (child.connected) { try { child.send({ cmd: 'bye' }); } catch {} }
    try { await waitExit('producer-teardown-bye', TEARDOWN_TIMEOUT_MS); return; } catch {}
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      if (exited) return;
      try { child.kill(sig); } catch {}
      try { await waitExit(`producer-teardown-${sig}`, TEARDOWN_TIMEOUT_MS); return; } catch {}
    }
  });

  await waitMessage('producer-ready', msg =>
    msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'producer-ready' ? true : undefined);

  return {
    child,
    emitAndAwaitAck(payload, replyId) {
      const p = waitMessage(`ack:${replyId}`, msg => {
        if (!msg || typeof msg !== 'object') return undefined;
        const rec = msg as { type?: unknown; replyId?: unknown; result?: WindowsShutdownDispatchResult };
        return rec.type === 'observed-ack' && rec.replyId === replyId && rec.result ? rec.result : undefined;
      });
      child.send({ cmd: 'emit', payload: { ...payload, replyId } });
      return p;
    },
    emitRaw(payload) {
      assert.equal(child.connected, true, `emitRaw requires connected producer (${diag()})`);
      child.send({ cmd: 'emit', payload });
    },
    async crash(code = 17) {
      if (!exited) {
        assert.equal(child.connected, true, `crash requires connected producer (${diag()})`);
        child.send({ cmd: 'crash', code });
      }
      const info = await waitExit(`producer-crash(${code})`);
      assert.equal(info.signal, null, `expected exit code ${code} (${diag()})`);
      assert.equal(info.code, code, `expected exit code ${code} (${diag()})`);
    },
    async close() {
      if (exited) return;
      if (child.connected) child.send({ cmd: 'bye' });
      const info = await waitExit('producer-close');
      assert.equal(info.signal, null, `expected clean exit 0 (${diag()})`);
      assert.equal(info.code, 0, `expected clean exit 0 (${diag()})`);
    },
  };
}

async function exitedChild(t: TestContext, code: number) {
  const child = spawn(process.execPath, ['-e', `process.exit(${code})`], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderrBuf = '';
  child.stderr?.on('data', (chunk: Buffer | string) => { stderrBuf = (stderrBuf + String(chunk)).slice(-4096); });
  let exited = false;
  t.after(() => { if (!exited) { try { child.kill('SIGKILL'); } catch {} } });
  const info = await boundedWait(
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('exit', (actualCode, signal) => { exited = true; resolve({ code: actualCode, signal }); });
      child.once('error', reject);
    }),
    `exitedChild(${code})`,
  );
  assert.equal(info.signal, null, `exitedChild(${code}) signal=${info.signal} stderr=${JSON.stringify(stderrBuf.trim())}`);
  assert.equal(info.code, code, `exitedChild(${code}) actual=${info.code} stderr=${JSON.stringify(stderrBuf.trim())}`);
  return child;
}

function createWindowsCutoverEnv(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'win-shutdown-cd2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = linuxCutoverPaths(root, 'global').source;
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const account = join(profile, 'cindy-sd.db');
  const db = new DatabaseSync(account);
  db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('ok')");
  db.close();
  const drizzle = join(root, 'drizzle');
  mkdirSync(drizzle, { recursive: true });
  writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  prepareMigrationRuntimeManifest(account, drizzle, 0);

  const state = {
    boot: 'win32:' + randomUUID(),
    machine: 'c'.repeat(64),
    started: Date.now() - 60_000,
    bootType: 0,
    singleton: '910001',
    writers: [] as number[],
    lock: new AbortController(),
  };
  publishWindowsTransportClose(profile, state.boot, 'owner-sd', 1, () => {});

  const ports: WindowsCutoverPorts = {
    async boot() { return { boot: state.boot, machine: state.machine }; },
    async acquire() {
      const ac = state.lock = new AbortController();
      return {
        singletonPid: 91,
        signal: ac.signal,
        assertCurrent() { if (ac.signal.aborted) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
        async release() { ac.abort(); },
      };
    },
    async inspect() {
      return { started: state.started, bootType: state.bootType, singleton: state.singleton, writers: [...state.writers] };
    },
  };

  const context = () => ({
    packaged: true, managed: true, platform: 'win32' as const, region: 'global' as const,
    version: '1.0.0', appData: root, source: profile, boot: state.boot, machine: state.machine, windowsEnabled: true,
  });

  const launchHost = async () => {
    const snap = await captureCutoverStartup(profile, true, { enabled: true, ports });
    return startHostProfileCutover(profile, snap, drizzle, () => false, () => {});
  };

  const openDirectWindowsCutover = async () => {
    const snap = await captureWindowsStartup(profile, ports);
    const regAc = new AbortController();
    const cutover = await openWindowsCutover(profile, snap, () => ({
      signal: regAc.signal,
      assertCurrent() { if (regAc.signal.aborted) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
      close() { regAc.abort(); },
    }));
    const occupancy = await admitHostProfile(profile, drizzle, cutover.cutover, () => false).catch(async err => {
      await cutover.release();
      throw err;
    });
    return { cutover, occupancy };
  };

  const readCleanColumn = (): { boot: string; clean: string | null } | null => {
    const reader = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
    try {
      return (reader.prepare('SELECT boot, clean FROM windows_reboot WHERE id=1').get() as
        | { boot: string; clean: string | null }
        | undefined) ?? null;
    } finally {
      reader.close();
    }
  };

  const admitInitialBoot = async () => {
    await assert.rejects(launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
    state.boot = 'win32:' + randomUUID();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
    state.started = Date.now() - 1_000;
    state.bootType = 0;
  };

  const nextBoot = (bootType: number) => {
    state.boot = 'win32:' + randomUUID();
    t.mock.timers.tick(60_000);
    state.started = Date.now() - 1_000;
    state.bootType = bootType;
  };

  const assertRebootRoute = async (st: TestContext) => {
    const retired = await exitedChild(st, 0);
    const binding = managedBinding(context());
    const exit75 = await exitedChild(st, 75);
    const route = await runManagedCoordinator(context(), retired.pid!, binding, {
      async preflight() { throw new Error('unexpected preflight'); },
      async start() {
        let code = 1;
        try { await launchHost(); }
        catch (err) { if (err instanceof AdmissionError && err.code === 'WRITER_RESTART_REQUIRED') code = 75; }
        assert.equal(code, 75);
        return exit75;
      },
    });
    assert.equal(route, 'REBOOT');
  };

  const assertCleanRestartable = async (extraCheck?: () => void) => {
    const restarted = await launchHost();
    try {
      restarted.admission!.assertCurrent();
      extraCheck?.();
      await restarted.finishCleanShutdown();
    } finally {
      await restarted.closeAfterShutdown(restarted.release);
    }
  };

  return {
    root, profile, state, context, launchHost, openDirectWindowsCutover,
    readCleanColumn, admitInitialBoot, nextBoot, assertRebootRoute, assertCleanRestartable,
  };
}

function trackUnhandled(t: TestContext): unknown[] {
  const list: unknown[] = [];
  const onUnhandled = (reason: unknown) => { list.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  return list;
}

function createSyntheticShutdownServer() {
  let accepting = true;
  let closedConnections = 0;
  const inflight = new Set<Promise<void>>();
  let drainResolvers: Array<() => void> = [];
  const checkIdle = () => {
    if (!accepting && inflight.size === 0) {
      const pending = drainResolvers;
      drainResolvers = [];
      for (const resolve of pending) resolve();
    }
  };
  return {
    get accepting() { return accepting; },
    get closedConnections() { return closedConnections; },
    runRequest<T>(handler: () => Promise<T>): Promise<T> {
      if (!accepting) return Promise.reject(new Error('SERVER_NOT_ACCEPTING'));
      const task = Promise.resolve().then(handler);
      const tracked = task.then(() => undefined, () => undefined);
      inflight.add(tracked);
      void tracked.finally(() => { inflight.delete(tracked); checkIdle(); });
      return task;
    },
    async stopAccepting(handoff: Promise<void>): Promise<void> {
      accepting = false;
      await handoff;
      if (inflight.size === 0) return;
      await new Promise<void>(resolve => { drainResolvers.push(resolve); });
    },
    closeAllConnections(): void { closedConnections++; },
  };
}

async function setupPendingDrainCase(t: TestContext, opts: {
  readonly useProducer: boolean;
  readonly useManualTimer: boolean;
  readonly drainTimeoutMs?: number;
}) {
  const f = createWindowsCutoverEnv(t);
  await f.admitInitialBoot();
  const host = await f.launchHost();
  const producer = opts.useProducer ? await spawnControlledProducer(t) : null;
  const drainEntered = Promise.withResolvers<void>();
  const releaseDrain = Promise.withResolvers<void>();
  const closeDone = Promise.withResolvers<void>();
  const firstError = Promise.withResolvers<void>();
  t.after(() => releaseDrain.resolve());
  const unhandled = trackUnhandled(t);
  const manualTimer = opts.useManualTimer ? createManualShutdownTimer() : null;
  const counts = { drain: 0, clean: 0, close: 0 };
  const errors: unknown[] = [];

  const attachment = attachHostWindowsShutdown({
    drainTimeoutMs: opts.drainTimeoutMs ?? (opts.useManualTimer ? 40 : 1_500),
    ...(manualTimer ? { now: manualTimer.now, scheduleTimeout: manualTimer.scheduleTimeout } : {}),
    ...(producer ? { source: createIpcWindowsShutdownSource(producer.child) } : {}),
    isBarrierCurrent: () => !host.signal?.aborted,
    drainHost: async () => { counts.drain++; drainEntered.resolve(); await releaseDrain.promise; },
    recordCleanExit: async guard => { guard.assertCanPublish(); counts.clean++; await host.finishCleanShutdown(); },
    closeHost: async () => {
      counts.close++;
      try { await host.closeAfterShutdown(host.release); }
      finally { closeDone.resolve(); }
    },
    onError(err) { errors.push(err); firstError.resolve(); },
  });

  return { f, host, producer, drainEntered, releaseDrain, closeDone, firstError, unhandled, manualTimer, counts, errors, attachment };
}

type PendingDrainHarness = Awaited<ReturnType<typeof setupPendingDrainCase>>;

async function assertHeldThenLateSettle(h: PendingDrainHarness, label: string, lateMode: 'resolve' | 'reject'): Promise<void> {
  assert.equal(h.attachment.canRecordCleanExitForHostStop(), false, label);
  assert.equal(h.counts.drain, 1, label);
  assert.equal(h.counts.clean, 0, label);
  assert.equal(h.counts.close, 0, label);
  assert.equal(h.host.signal?.aborted, false, label);
  assert.equal(h.errors.length, 1, label);
  assert.equal(h.f.readCleanColumn(), null, label);

  if (lateMode === 'resolve') h.releaseDrain.resolve();
  else h.releaseDrain.reject(new Error(`late-drain-failure:${label}`));
  await boundedWait(h.closeDone.promise, `closeDone:${label}`);
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(h.counts.drain, 1, label);
  assert.equal(h.counts.clean, 0, label);
  assert.equal(h.counts.close, 1, label);
  assert.equal(h.errors.length, 1, label);
  assert.equal(h.f.readCleanColumn(), null, label);
  assert.deepEqual(h.unhandled, [], label);

  await boundedWait(h.attachment.requestStop(), `post-settle-stop:${label}`);
  assert.equal(h.counts.close, 1, label);
  await assert.rejects(h.f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' }, label);
}

function wireSingleFlightManagedStop(
  host: ManagedHostStopOccupancy & { release(): void },
  extra: { readonly directoryPinBinary?: string; readonly drainTimeoutMs?: number; readonly source?: WindowsShutdownEventSource },
) {
  let drained = 0;
  let shuttingDown = false;
  let drainFlight: Promise<void> | undefined;
  const trigger = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    drainFlight = Promise.resolve().then(() => { drained++; });
    managedStop();
  };
  const managedStop = createManagedHostStop({
    ...extra,
    profileOccupancy: host,
    removeEndpoint() {},
    releaseService: host.release,
    drain: () => { trigger(); return drainFlight ?? Promise.resolve(); },
  });
  return { managedStop, trigger, getDrained: () => drained };
}

function assertDispatch(actual: WindowsShutdownDispatchResult, expected: Partial<WindowsShutdownDispatchResult>, label?: string): void {
  for (const [k, v] of Object.entries(expected)) assert.equal(actual[k as keyof WindowsShutdownDispatchResult], v, `${label ?? 'dispatch'}.${k}`);
}

test('S1: default mode stays disabled; opt-in native probe honestly reports missing export without faking availability', () => {
  const nonWin = probeWindowsNativeShutdownCapability({ platform: 'darwin', binaryPath: '/unused/directory_pin.node' });
  assert.equal(nonWin.available, false);
  assert.equal(nonWin.reason, 'non-win32');
  assert.ok(nonWin.missingNativeSpec.length >= 3);

  const currentPinExports = probeWindowsNativeShutdownCapability({
    platform: 'win32',
    binaryPath: 'C:\\Cindy\\resources\\tools\\windows-directory-pin\\directory_pin.node',
    loadAddon: () => ({ profileWindow: () => 1n, open: () => ({}), verify: () => {}, replaceSibling: () => {}, close: () => {} }),
  });
  assert.equal(currentPinExports.available, false);
  assert.equal(currentPinExports.reason, 'native-export-missing');
  assert.deepEqual(currentPinExports.missingExports, ['createShutdownWatcher']);
  assert.deepEqual(currentPinExports.presentExports, ['close', 'open', 'profileWindow', 'replaceSibling', 'verify']);

  let watcherCreated = 0;
  const noop = { isBarrierCurrent: () => true, drainHost: async () => {}, recordCleanExit: async () => {}, closeHost: async () => {} };
  const defaultDisabled = attachHostWindowsShutdown({
    platform: 'win32', directoryPinBinary: 'C:\\Cindy\\directory_pin.node',
    loadAddon: () => ({ createShutdownWatcher() { watcherCreated++; return { close() {} }; } }), ...noop,
  });
  assert.equal(defaultDisabled.mode, 'disabled');
  assert.equal(defaultDisabled.capability, null);
  assert.equal(watcherCreated, 0);
  defaultDisabled.dispose();

  const optInMissing = attachHostWindowsShutdown({
    enableNativeWatcher: true, platform: 'win32', directoryPinBinary: 'C:\\Cindy\\directory_pin.node',
    loadAddon: () => ({ profileWindow: () => 1n }), ...noop,
  });
  assert.equal(optInMissing.mode, 'unavailable');
  assert.equal(optInMissing.capability?.available, false);
  optInMissing.dispose();

  let closedWatchers = 0;
  let capturedReason = '';
  const nativeBound = attachHostWindowsShutdown({
    enableNativeWatcher: true, platform: 'win32', directoryPinBinary: 'C:\\Cindy\\directory_pin.node', blockReason: 'Drain Cindy Host',
    loadAddon: () => ({ createShutdownWatcher(opts: { blockReason: string }) { capturedReason = opts.blockReason; return { close() { closedWatchers++; } }; } }),
    ...noop,
  });
  assert.equal(nativeBound.mode, 'native-addon');
  assert.equal(capturedReason, 'Drain Cindy Host');
  nativeBound.dispose();
  nativeBound.dispose();
  assert.equal(closedWatchers, 1);
  assert.equal(nativeBound.coordinator.lifecycle.isSourceLossLatched(), false);
});

test('S2: coordinator strictly separates query, cancel, refuse, confirm, duplicate, malformed events and remaining-budget expiration', async () => {
  for (const bad of [null, { type: 'query', queryId: '   ' }, { type: 'query', queryId: 'q1', endsSession: true }, { type: 'unknown' }, { type: 'confirm', queryId: 'q'.repeat(200) }]) {
    assert.equal(parseWindowsShutdownSignal(bad), null);
  }
  let fakeNow = 1_000, allowPolicy = false, barrierCurrent = true, drainCalls = 0, cleanCalls = 0;
  const coord = createWindowsShutdownCoordinator({
    drainTimeoutMs: 120, now: () => fakeNow, isBarrierCurrent: () => barrierCurrent, shouldAllowEndSession: () => allowPolicy,
    drainAndShutdown: async () => { drainCalls++; },
    recordCleanExit: async guard => { guard.assertCanPublish(); cleanCalls++; },
  });

  const stopGuard = coord.createHostStopCommitGuard();
  assert.equal(stopGuard.remainingBudgetMs(), 120);
  fakeNow += 45;
  assert.equal(stopGuard.remainingBudgetMs(), 75);
  fakeNow += 100;
  assert.equal(stopGuard.remainingBudgetMs(), 0);

  assertDispatch(await coord.dispatch({ type: 'query', queryId: 'q0', endsSession: true }), { accepted: false, failureReason: 'invalid-event' }, 'malformed');
  assert.equal(coord.lifecycle.phase(), 'running');

  assertDispatch(await coord.dispatch({ type: 'query', queryId: 'q-refuse', endsSession: false }), { accepted: true, allowShutdown: false, phase: 'refused', failureReason: null }, 'refused');
  assert.equal(drainCalls, 0);
  assertDispatch(await coord.dispatch({ type: 'cancel', queryId: 'q-refuse' }), { accepted: true, phase: 'running', failureReason: null }, 'okCancel');

  allowPolicy = true;
  assertDispatch(await coord.dispatch({ type: 'query', queryId: 'q-ok', endsSession: false }), { accepted: true, allowShutdown: true, blockReasonRequired: true, phase: 'querying', failureReason: null }, 'q1');
  assert.equal((await coord.dispatch({ type: 'query', queryId: 'q-ok', endsSession: false })).accepted, true);
  assert.equal((await coord.dispatch({ type: 'query', queryId: 'q-other', endsSession: false })).accepted, false);
  assert.equal(coord.lifecycle.activeQueryId(), 'q-ok');

  assertDispatch(await coord.dispatch({ type: 'confirm', queryId: 'q-forged' }), { accepted: false, failureReason: 'invalid-event' }, 'wrongConfirm');
  assert.equal(coord.lifecycle.phase(), 'querying');

  const [c1, c2] = await Promise.all([coord.dispatch({ type: 'confirm', queryId: 'q-ok' }), coord.dispatch({ type: 'confirm', queryId: 'q-ok' })]);
  assertDispatch(c1, { accepted: true, cleanExitRecorded: true, phase: 'drained' }, 'c1');
  assert.equal(c2.accepted, true);
  assert.equal(drainCalls, 1);
  assert.equal(cleanCalls, 1);

  barrierCurrent = false;
  assert.equal(coord.lifecycle.canRecordCleanExit(), false);
  assert.equal(coord.shouldAllowCleanExitForHostStop(), false);

  let budgetNow = 5_000, budgetWrites = 0;
  const budgetCoord = createWindowsShutdownCoordinator({
    drainTimeoutMs: 100, now: () => budgetNow, isBarrierCurrent: () => true, drainAndShutdown: async () => {},
    recordCleanExit: async guard => {
      assert.equal(guard.remainingBudgetMs(), 100);
      budgetNow += 100;
      assert.equal(guard.remainingBudgetMs(), 0);
      assert.equal(guard.isCurrent(), false);
      guard.assertCanPublish();
      budgetWrites++;
    },
  });
  await budgetCoord.dispatch({ type: 'query', queryId: 'q-budget', endsSession: false });
  assertDispatch(await budgetCoord.dispatch({ type: 'confirm', queryId: 'q-budget' }), { accepted: false, phase: 'failed', failureReason: 'drain-timeout' }, 'budgetRes');
  assert.equal(budgetWrites, 0);
});

test('S3: windowless controlled multi-process normal shutdown drains live in-flight request, delivers IPC ack, and records windows_reboot.clean only after full drain', async t => {
  const f = createWindowsCutoverEnv(t);
  await f.admitInitialBoot();
  const host = await f.launchHost();
  const entered = Promise.withResolvers<void>(), releaseReq = Promise.withResolvers<void>(), drainEntered = Promise.withResolvers<void>();
  let requestFinished = false, closeCount = 0;

  const instanceId = 'sd-clean-' + randomUUID();
  const origin = 'http://127.0.0.1:43191';
  const server = createSyntheticShutdownServer();
  const withdrawEndpoint = publishHostEndpoint(f.profile, origin, instanceId);
  t.after(() => { releaseReq.resolve(); server.closeAllConnections(); });

  const producer = await spawnControlledProducer(t);
  attachHostWindowsShutdown({
    drainTimeoutMs: 2_000, source: createIpcWindowsShutdownSource(producer.child), isBarrierCurrent: () => !host.signal?.aborted,
    drainHost: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), server, {
      async handoff() { drainEntered.resolve(); }, async prepare() {}, async dispose() {}, async stopProxy() {}, closeResources() {}, releaseService() {},
    }),
    recordCleanExit: async guard => { guard.assertCanPublish(); await host.finishCleanShutdown(withdrawEndpoint); },
    closeHost: async () => { closeCount++; await host.closeAfterShutdown(host.release); },
  });

  assertDispatch(await producer.emitAndAwaitAck({ type: 'query', queryId: 'win-q1', endsSession: false }, 'r-q1'), { accepted: true, allowShutdown: true, phase: 'querying', cleanExitRecorded: false }, 'S3-qAck');
  assert.deepEqual(readHostEndpoint(f.profile), { instanceId, pid: process.pid, baseUrl: origin });
  assert.equal(f.readCleanColumn(), null);

  const inFlight = server.runRequest(async () => { entered.resolve(); await releaseReq.promise; requestFinished = true; return { sessions: [] as unknown[] }; });
  await entered.promise;

  const confirmPromise = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'win-q1' }, 'r-c1');
  await drainEntered.promise;
  assert.equal(server.accepting, false);
  await assert.rejects(server.runRequest(async () => ({ sessions: [] })), /SERVER_NOT_ACCEPTING/);
  assert.equal(requestFinished, false);
  assert.equal(f.readCleanColumn(), null);

  releaseReq.resolve();
  assert.deepEqual(await inFlight, { sessions: [] });

  assertDispatch(await confirmPromise, { accepted: true, allowShutdown: true, cleanExitRecorded: true, phase: 'drained', failureReason: null }, 'S3-cAck');
  assert.equal(requestFinished, true);
  assert.equal(server.closedConnections, 1);
  assert.equal(readHostEndpoint(f.profile), null);
  assert.equal(closeCount, 1);

  const cleanRow = f.readCleanColumn();
  assert.ok(cleanRow && cleanRow.boot === f.state.boot && typeof cleanRow.clean === 'string');
  await f.assertCleanRestartable();
  await producer.close();
});

test('S4: post-query source-lost permanently latches clean-exit revocation so ordinary requestStop and replaceSource cannot sign clean exit', async t => {
  const f = createWindowsCutoverEnv(t);
  await f.admitInitialBoot();
  const host = await f.launchHost();
  let allowEndSession = false, drainCalls = 0, cleanCalls = 0;
  const server = createSyntheticShutdownServer();
  const withdrawEndpoint = publishHostEndpoint(f.profile, 'http://127.0.0.1:43192', 'sd-cancel-' + randomUUID());
  t.after(() => { server.closeAllConnections(); });

  const producer = await spawnControlledProducer(t);
  const attachment = attachHostWindowsShutdown({
    drainTimeoutMs: 1_000, source: createIpcWindowsShutdownSource(producer.child), shouldAllowEndSession: () => allowEndSession,
    isBarrierCurrent: () => !host.signal?.aborted,
    drainHost: async () => { drainCalls++; withdrawEndpoint(); await server.stopAccepting(Promise.resolve()); server.closeAllConnections(); },
    recordCleanExit: async guard => { guard.assertCanPublish(); cleanCalls++; await host.finishCleanShutdown(withdrawEndpoint); },
    closeHost: () => host.closeAfterShutdown(host.release),
  });

  assertDispatch(await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-ref', endsSession: false }, 'r-ref'), { phase: 'refused', allowShutdown: false }, 'S4-ref');
  assert.equal((await producer.emitAndAwaitAck({ type: 'cancel', queryId: 'q-ref' }, 'r-ref-c')).phase, 'running');
  allowEndSession = true;
  assert.equal((await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-can', endsSession: false }, 'r-can-q')).phase, 'querying');
  assert.equal((await producer.emitAndAwaitAck({ type: 'cancel', queryId: 'q-can' }, 'r-can-c')).phase, 'running');
  assert.deepEqual(await server.runRequest(async () => ({ sessions: [] })), { sessions: [] });

  assert.equal((await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-die', endsSession: false }, 'r-die-q')).phase, 'querying');
  await producer.crash(42);
  for (let i = 0; i < 200 && !attachment.coordinator.lifecycle.isSourceLossLatched(); i++) await new Promise<void>(r => setImmediate(r));

  const lc = attachment.coordinator.lifecycle;
  assert.deepEqual([lc.phase(), lc.sourceLostReason(), lc.isSourceLossLatched(), lc.isPostQuerySourceLossLatched(), attachment.canRecordCleanExitForHostStop(), drainCalls, f.readCleanColumn()], ['running', 'source-closed', true, true, false, 0, null]);
  assert.equal(attachment.replaceSource({ subscribe: () => () => {} }), false);
  assert.equal(attachment.canRecordCleanExitForHostStop(), false);

  await attachment.requestStop();
  assert.deepEqual([drainCalls, cleanCalls, f.readCleanColumn(), isHostProfileAdopted(f.profile)], [1, 0, null, true]);

  await f.assertRebootRoute(t);
  const rebootErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  assert.match(recoveryMessage(rebootErr as AdmissionError, k => k), /\[PH-REBOOT\]/);
  assert.equal(f.readCleanColumn()?.clean, null);
  f.nextBoot(0);
  await f.assertCleanRestartable();
});

test('S5: already-entered recordCleanExit and Windows finishClean abort synchronously at publish boundary with single deduplicated onError', async t => {
  for (const mode of ['late-write-after-source-lost', 'late-write-while-cutover-open', 'late-write-after-timeout', 'late-write-after-barrier-abort'] as const) {
    await t.test(mode, async st => {
      const f = createWindowsCutoverEnv(st);
      await f.admitInitialBoot();
      const host = await f.launchHost();
      const writeEntered = Promise.withResolvers<void>(), releaseLateWrite = Promise.withResolvers<void>(), allowClose = Promise.withResolvers<void>();
      const lateWriteDone = Promise.withResolvers<void>(), firstError = Promise.withResolvers<void>(), closeDone = Promise.withResolvers<void>();
      const errors: unknown[] = [];
      let closeCount = 0, publishedAfterAwait = false, caughtAbort: unknown = null;

      const manualTimer = mode === 'late-write-after-timeout' ? createManualShutdownTimer() : null;
      const producer = await spawnControlledProducer(st);
      const attachment = attachHostWindowsShutdown({
        drainTimeoutMs: mode === 'late-write-after-timeout' ? 40 : 1_500,
        ...(manualTimer ? { now: manualTimer.now, scheduleTimeout: manualTimer.scheduleTimeout } : {}),
        source: createIpcWindowsShutdownSource(producer.child),
        isBarrierCurrent: () => !host.signal?.aborted,
        drainHost: async () => {},
        recordCleanExit: async (guard: WindowsShutdownCommitGuard) => {
          writeEntered.resolve();
          await releaseLateWrite.promise;
          try { guard.assertCanPublish(); await host.finishCleanShutdown(); publishedAfterAwait = true; }
          catch (error) { caughtAbort = error; throw error; }
          finally { lateWriteDone.resolve(); }
        },
        closeHost: async () => {
          if (mode === 'late-write-while-cutover-open') await allowClose.promise;
          closeCount++;
          try { await host.closeAfterShutdown(host.release); } finally { closeDone.resolve(); }
        },
        onError(error) { errors.push(error); firstError.resolve(); },
      });

      await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-' + mode, endsSession: false }, 'rq-' + mode);
      if (mode === 'late-write-after-source-lost' || mode === 'late-write-while-cutover-open') {
        producer.emitRaw({ type: 'confirm', queryId: 'q-' + mode });
        await boundedWait(writeEntered.promise, 'S5-writeEntered:' + mode);
        await producer.crash(99);
        await boundedWait(firstError.promise, 'S5-firstError:' + mode);
        if (mode === 'late-write-while-cutover-open') assert.equal(host.signal?.aborted, false);
      } else {
        const confirmAckPromise = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-' + mode }, 'rc-' + mode);
        await boundedWait(writeEntered.promise, 'S5-writeEntered:' + mode);
        if (mode === 'late-write-after-barrier-abort') { f.state.lock.abort(new AdmissionError('HANDOVER_UNVERIFIED')); releaseLateWrite.resolve(); }
        else manualTimer!.triggerNext('S5-late-write-timeout');
        assertDispatch(await boundedWait(confirmAckPromise, 'S5-confirmAck:' + mode), { accepted: false, cleanExitRecorded: false, phase: 'failed', failureReason: mode === 'late-write-after-barrier-abort' ? 'barrier-aborted' : 'drain-timeout' }, mode);
      }

      releaseLateWrite.resolve();
      await boundedWait(lateWriteDone.promise, 'S5-lateWriteDone:' + mode);
      allowClose.resolve();
      await boundedWait(closeDone.promise, 'S5-closeDone:' + mode);
      await boundedWait(attachment.requestStop(), 'S5-requestStop:' + mode);

      assert.equal(publishedAfterAwait, false, mode);
      assert.ok(caughtAbort instanceof Error, mode);
      assert.deepEqual([attachment.coordinator.lifecycle.phase(), attachment.coordinator.lifecycle.cleanExitRecorded(), attachment.canRecordCleanExitForHostStop(), errors.length, closeCount, f.readCleanColumn()], ['failed', false, false, 1, 1, null], mode);
      await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' }, mode);
      await producer.close();
    });
  }

  for (const failOnCheck of [1, 2] as const) {
    await t.test(`windows-adapter-finishClean-aborts-synchronously-at-check-${failOnCheck}`, async st => {
      const f = createWindowsCutoverEnv(st);
      await f.admitInitialBoot();
      const { cutover, occupancy } = await f.openDirectWindowsCutover();
      let checks = 0, releasedLocks = 0;
      try {
        await cutover.checkpoint();
        await assert.rejects(
          cutover.finishClean(() => { releasedLocks++; occupancy.release(); }, () => { if (++checks === failOnCheck) throw new Error(`publish-aborted-at-check-${failOnCheck}`); }),
          new RegExp(`publish-aborted-at-check-${failOnCheck}`),
        );
        assert.deepEqual([checks, releasedLocks, f.readCleanColumn()?.clean ?? null], [failOnCheck, 0, null]);
      } finally {
        try { await cutover.release(); } finally { occupancy.release(); }
      }
      await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
    });
  }
});

test('S6: generation replacement isolates stale old-generation events and re-arms clean exit only after pre-query loss with live barrier', async t => {
  const f = createWindowsCutoverEnv(t);
  await f.admitInitialBoot();
  const host = await f.launchHost();

  let emitGen1!: (raw: unknown) => Promise<WindowsShutdownDispatchResult>, detachGen1Calls = 0;
  let emitGen2!: (raw: unknown) => Promise<WindowsShutdownDispatchResult>, detachGen2Calls = 0;
  const sourceGen1: WindowsShutdownEventSource = { subscribe(onEvent) { emitGen1 = onEvent; return () => { detachGen1Calls++; }; } };
  const sourceGen2: WindowsShutdownEventSource = { subscribe(onEvent) { emitGen2 = onEvent; return () => { detachGen2Calls++; }; } };

  const drainEntered = Promise.withResolvers<void>(), releaseDrain = Promise.withResolvers<void>();
  const order: string[] = [];
  const attachment = attachHostWindowsShutdown({
    drainTimeoutMs: 1_500, source: sourceGen1, isBarrierCurrent: () => !host.signal?.aborted,
    drainHost: async () => { order.push('drain-start'); drainEntered.resolve(); await releaseDrain.promise; order.push('drain-end'); },
    recordCleanExit: async guard => { guard.assertCanPublish(); order.push('record-start'); await host.finishCleanShutdown(); order.push('record-end'); },
    closeHost: async () => { order.push('close'); await host.closeAfterShutdown(host.release); },
  });

  const lc = attachment.coordinator.lifecycle;
  assert.equal(lc.sourceGeneration(), 1);
  await emitGen1({ type: 'source-error', code: 'idle-hwnd-lost' });
  assert.deepEqual([lc.isSourceLossLatched(), lc.isPostQuerySourceLossLatched(), attachment.canRecordCleanExitForHostStop()], [true, false, false]);

  assert.equal(attachment.replaceSource(sourceGen2), true);
  assert.deepEqual([detachGen1Calls, lc.sourceGeneration(), lc.isSourceLossLatched(), attachment.canRecordCleanExitForHostStop()], [1, 2, false, true]);

  assertDispatch(await emitGen1({ type: 'query', queryId: 'q-stale', endsSession: false }), { accepted: false, failureReason: 'invalid-event' }, 'staleQuery');
  assert.equal((await emitGen1({ type: 'source-closed' })).accepted, false);
  assert.equal(lc.isSourceLossLatched(), false);

  assertDispatch(await emitGen2({ type: 'query', queryId: 'q-gen2', endsSession: false }), { accepted: true, phase: 'querying' }, 'q2');
  const c2Promise = emitGen2({ type: 'confirm', queryId: 'q-gen2' });
  await drainEntered.promise;
  assert.equal((await emitGen2({ type: 'confirm', queryId: 'q-wrong' })).accepted, false);
  const stopPromise = attachment.requestStop();
  releaseDrain.resolve();
  const [c2] = await Promise.all([c2Promise, stopPromise]);
  assertDispatch(c2, { accepted: true, cleanExitRecorded: true, phase: 'drained' }, 'c2');
  assert.equal(detachGen2Calls, 1);
  assert.deepEqual(order, ['drain-start', 'drain-end', 'record-start', 'record-end', 'close']);
  assert.ok(typeof f.readCleanColumn()?.clean === 'string');
});

test('S7: Fast Startup (BootType=1) vs crash vs confirmed clean shutdown and createManagedHostStop default-off production path', async t => {
  const f = createWindowsCutoverEnv(t);
  await f.admitInitialBoot();

  const host0 = await f.launchHost();
  const w0 = wireSingleFlightManagedStop(host0, { directoryPinBinary: 'C:\\Cindy\\directory_pin.node' });
  assert.equal(w0.managedStop.attachment.mode, 'disabled');
  w0.trigger();
  await w0.managedStop.attachment.requestStop();
  assert.equal(w0.getDrained(), 1);
  assert.ok(typeof f.readCleanColumn()?.clean === 'string');

  const host1 = await f.launchHost();
  const producer = await spawnControlledProducer(t);
  const w1 = wireSingleFlightManagedStop(host1, {
    drainTimeoutMs: 1_500,
    source: createIpcWindowsShutdownSource(producer.child),
  });
  await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-fs', endsSession: false }, 'rq-fs');
  const cAck = await producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-fs' }, 'rc-fs');
  assert.equal(cAck.cleanExitRecorded, true);
  assert.equal(w1.getDrained(), 1);
  assert.equal(w1.managedStop.attachment.coordinator.lifecycle.phase(), 'drained');
  const cleanBoot = f.state.boot;
  assert.ok(typeof f.readCleanColumn()?.clean === 'string');

  const host2 = await f.launchHost();
  await host2.closeAfterShutdown(host2.release);
  assert.equal(f.readCleanColumn(), null);
  await f.assertRebootRoute(t);
  assert.equal(f.readCleanColumn()?.clean, null);

  f.nextBoot(1);
  await f.assertRebootRoute(t);
  assert.equal(f.readCleanColumn()?.boot, cleanBoot);
  assert.equal(f.readCleanColumn()?.clean, null);

  f.nextBoot(0);
  await f.assertCleanRestartable(() => {
    assert.throws(() => enterLegacyWriter(f.profile), { code: 'WRITER_STILL_RUNNING' });
  });
  const coldCleanBoot = f.state.boot;
  assert.ok(typeof f.readCleanColumn()?.clean === 'string');

  f.nextBoot(1);
  await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
  assert.equal(f.readCleanColumn()?.boot, coldCleanBoot);

  f.nextBoot(0);
  await f.assertCleanRestartable();
  await producer.close();

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = (globalThis as Record<symbol, { first: number[]; seed: number }>)[Symbol.for('cindy.testSlowFs')];
    assert.ok(slow.first.some(n => n > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('S9: pending Windows querying/refused blocks ordinary requestStop clean exit, matching cancel restores it, and concurrent confirm failure never mis-signs', async t => {
  const setupPendingQuery = async (st: TestContext, pendingMode: 'querying' | 'refused') => {
    const f = createWindowsCutoverEnv(st);
    await f.admitInitialBoot();
    const host = await f.launchHost();
    const producer = await spawnControlledProducer(st);
    const counts = { drain: 0, clean: 0, close: 0 };
    const attachment = attachHostWindowsShutdown({
      drainTimeoutMs: 1_000,
      source: createIpcWindowsShutdownSource(producer.child),
      shouldAllowEndSession: () => pendingMode === 'querying',
      isBarrierCurrent: () => !host.signal?.aborted,
      drainHost: async () => { counts.drain++; },
      recordCleanExit: async guard => { guard.assertCanPublish(); counts.clean++; await host.finishCleanShutdown(); },
      closeHost: async () => { counts.close++; await host.closeAfterShutdown(host.release); },
    });
    return { f, producer, counts, attachment };
  };

  for (const pendingMode of ['querying', 'refused'] as const) {
    await t.test(`pending-${pendingMode}-blocks-requestStop`, async st => {
      const { f, producer, counts, attachment } = await setupPendingQuery(st, pendingMode);
      assert.equal((await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-' + pendingMode, endsSession: false }, 'rq-' + pendingMode)).phase, pendingMode);
      assert.equal(attachment.canRecordCleanExitForHostStop(), false);

      const wrongCancel = await producer.emitAndAwaitAck({ type: 'cancel', queryId: 'q-wrong' }, 'rwc-' + pendingMode);
      assertDispatch(wrongCancel, { accepted: false, phase: pendingMode }, 'S9-wrongCancel');
      assert.equal(attachment.canRecordCleanExitForHostStop(), false);

      await attachment.requestStop();
      assert.deepEqual([counts.drain, counts.clean, counts.close, f.readCleanColumn()], [1, 0, 1, null]);
      await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
      await producer.close();
    });

    await t.test(`cancel-from-${pendingMode}-restores-normal-requestStop`, async st => {
      const { f, producer, counts, attachment } = await setupPendingQuery(st, pendingMode);
      assert.equal((await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-ok-' + pendingMode, endsSession: false }, 'rq-ok-' + pendingMode)).phase, pendingMode);
      assert.equal(attachment.canRecordCleanExitForHostStop(), false);

      assertDispatch(await producer.emitAndAwaitAck({ type: 'cancel', queryId: 'q-ok-' + pendingMode }, 'rc-ok-' + pendingMode), { accepted: true, phase: 'running' }, 'S9-cAck');
      assert.equal(attachment.canRecordCleanExitForHostStop(), true);

      await attachment.requestStop();
      assert.equal(counts.clean, 1);
      assert.ok(typeof f.readCleanColumn()?.clean === 'string');
      await f.assertCleanRestartable();
      await producer.close();
    });
  }

  for (const failureMode of ['timeout', 'source-lost'] as const) {
    await t.test(`concurrent-confirm-${failureMode}-with-requestStop-never-signs`, async st => {
      const h = await setupPendingDrainCase(st, { useProducer: true, useManualTimer: failureMode === 'timeout' });
      const producer = h.producer!;
      await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-conc-' + failureMode, endsSession: false }, 'rq-conc-' + failureMode);
      const confirmPromise = failureMode === 'timeout'
        ? producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-conc-' + failureMode }, 'rc-conc-' + failureMode)
        : (producer.emitRaw({ type: 'confirm', queryId: 'q-conc-' + failureMode }), Promise.resolve(null));
      await boundedWait(h.drainEntered.promise, 'S9-drainEntered:' + failureMode);

      const expectedReason = failureMode === 'timeout' ? 'drain-timeout' : 'source-lost';
      const stopExp = assert.rejects(boundedWait(h.attachment.requestStop(), 'S9-concurrentStop:' + failureMode), new RegExp(`WINDOWS_SHUTDOWN_DRAIN_PENDING:${expectedReason}`));
      if (failureMode === 'timeout') h.manualTimer!.triggerNext('S9-concurrent-timeout');
      else await producer.crash(88);

      const [confirmAck] = await Promise.all([boundedWait(confirmPromise, 'S9-confirmAck:' + failureMode), stopExp]);
      if (confirmAck) assertDispatch(confirmAck, { accepted: false, phase: 'failed', failureReason: 'drain-timeout' }, 'S9-confirmAck');
      assert.equal(h.attachment.coordinator.lifecycle.phase(), 'failed');
      await assertHeldThenLateSettle(h, `S9-conc-${failureMode}`, 'resolve');
      await producer.close();
    });
  }
});

test('S10: post-timeout, post-source-lost, reentrant, ordinary-stop bounded pending drain, and custom-scheduler microtask race never mis-sign or unlock early', async t => {
  for (const scenario of [
    { name: 'sequential-after-confirm-timeout-late-resolve', failureMode: 'timeout' as const, lateMode: 'resolve' as const },
    { name: 'sequential-after-confirm-source-lost-late-reject', failureMode: 'source-lost' as const, lateMode: 'reject' as const },
  ]) {
    await t.test(scenario.name, async st => {
      const h = await setupPendingDrainCase(st, { useProducer: true, useManualTimer: scenario.failureMode === 'timeout' });
      const producer = h.producer!;
      await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-' + scenario.name, endsSession: false }, 'rq-' + scenario.name);
      if (scenario.failureMode === 'timeout') {
        const confirmAckPromise = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-' + scenario.name }, 'rc-' + scenario.name);
        await boundedWait(h.drainEntered.promise, 'S10-drainEntered:' + scenario.name);
        h.manualTimer!.triggerNext('S10-timeout');
        assertDispatch(await boundedWait(confirmAckPromise, 'S10-confirmAck:' + scenario.name), { accepted: false, phase: 'failed', failureReason: 'drain-timeout' }, scenario.name);
      } else {
        producer.emitRaw({ type: 'confirm', queryId: 'q-' + scenario.name });
        await boundedWait(h.drainEntered.promise, 'S10-drainEntered:' + scenario.name);
        await producer.crash(91);
        await boundedWait(h.firstError.promise, 'S10-firstError:' + scenario.name);
      }

      assert.deepEqual([h.counts.close, h.host.signal?.aborted], [0, false]);
      const expectedReason = scenario.failureMode === 'timeout' ? 'drain-timeout' : 'source-lost';
      const [r1, r2] = await Promise.allSettled([
        boundedWait(h.attachment.requestStop(), 'S10-seq-stop-1:' + scenario.name),
        boundedWait(h.attachment.requestStop(), 'S10-seq-stop-2:' + scenario.name),
      ]);
      assert.equal(r1.status, 'rejected');
      assert.equal(r2.status, 'rejected');
      assert.match(String(r1.reason), new RegExp(`WINDOWS_SHUTDOWN_DRAIN_PENDING:${expectedReason}`));
      assert.match(String(r2.reason), new RegExp(`WINDOWS_SHUTDOWN_DRAIN_PENDING:${expectedReason}`));
      await assertHeldThenLateSettle(h, scenario.name, scenario.lateMode);
      await producer.close();
    });
  }

  await t.test('reentrant-and-concurrent-managed-stop-during-confirm-timeout-never-unlocks-early', async st => {
    const f = createWindowsCutoverEnv(st);
    await f.admitInitialBoot();
    const host = await f.launchHost();
    const producer = await spawnControlledProducer(st);
    const drainEntered = Promise.withResolvers<void>(), releaseDrain = Promise.withResolvers<void>(), closeDone = Promise.withResolvers<void>();
    st.after(() => releaseDrain.resolve());
    const unhandled = trackUnhandled(st);
    const manualTimer = createManualShutdownTimer();
    let drainCalls = 0, closeCalls = 0;
    const errors: unknown[] = [];
    let reentrantStopPromise!: Promise<void>;

    const managedStop = createManagedHostStop({
      source: createIpcWindowsShutdownSource(producer.child), drainTimeoutMs: 40,
      now: manualTimer.now, scheduleTimeout: manualTimer.scheduleTimeout,
      profileOccupancy: {
        signal: host.signal,
        finishCleanShutdown: remove => host.finishCleanShutdown(remove),
        closeAfterShutdown: async release => { closeCalls++; try { await host.closeAfterShutdown(release); } finally { closeDone.resolve(); } },
      },
      removeEndpoint() {}, releaseService: host.release,
      drain: async () => {
        drainCalls++; managedStop(); reentrantStopPromise = managedStop.attachment.requestStop();
        drainEntered.resolve(); await releaseDrain.promise;
      },
      onError(err) { errors.push(err); },
    });

    await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-reentrant', endsSession: false }, 'rq-reentrant');
    const confirmPromise = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-reentrant' }, 'rc-reentrant');
    await boundedWait(drainEntered.promise, 'S10-reentrant-drainEntered');
    const reentrantExp = assert.rejects(boundedWait(reentrantStopPromise, 'S10-reentrantStop'), /WINDOWS_SHUTDOWN_DRAIN_PENDING:drain-timeout/);
    const externalExp = assert.rejects(boundedWait(managedStop.attachment.requestStop(), 'S10-externalStop'), /WINDOWS_SHUTDOWN_DRAIN_PENDING:drain-timeout/);
    manualTimer.triggerNext('S10-reentrant-timeout');

    const [confirmAck] = await Promise.all([boundedWait(confirmPromise, 'S10-reentrant-confirmAck'), reentrantExp, externalExp]);
    assertDispatch(confirmAck, { accepted: false, failureReason: 'drain-timeout' }, 'S10-reentrant');
    assert.deepEqual([drainCalls, closeCalls, host.signal?.aborted, errors.length, f.readCleanColumn()], [1, 0, false, 1, null]);

    releaseDrain.resolve();
    await boundedWait(closeDone.promise, 'S10-reentrant-closeDone');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual([closeCalls, f.readCleanColumn(), unhandled], [1, null, []]);
    await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
    await producer.close();
  });

  for (const lateMode of ['resolve', 'reject'] as const) {
    await t.test(`ordinary-requestStop-hanging-drain-bounded-timeout-late-${lateMode}`, async st => {
      const h = await setupPendingDrainCase(st, { useProducer: false, useManualTimer: true });
      const s1 = h.attachment.requestStop();
      const s2 = h.attachment.requestStop();
      await boundedWait(h.drainEntered.promise, 'S10-ord-drainEntered:' + lateMode);
      const s1Exp = assert.rejects(boundedWait(s1, 'S10-ord-s1:' + lateMode), /WINDOWS_SHUTDOWN_DRAIN_PENDING:drain-timeout/);
      const s2Exp = assert.rejects(boundedWait(s2, 'S10-ord-s2:' + lateMode), /WINDOWS_SHUTDOWN_DRAIN_PENDING:drain-timeout/);
      h.manualTimer!.triggerNext('S10-ord-timeout:' + lateMode);
      await Promise.all([s1Exp, s2Exp]);
      await assertHeldThenLateSettle(h, `S10-ord-${lateMode}`, lateMode);
    });
  }

  await t.test('custom-scheduler-microtask-race-after-drain-rejection-never-signs-clean', async st => {
    const f = createWindowsCutoverEnv(st);
    await f.admitInitialBoot();
    const host = await f.launchHost();
    const unhandled = trackUnhandled(st);
    let cleanCalls = 0, closeCalls = 0;
    const errors: unknown[] = [];
    let fireTimeout!: () => void;

    const attachment = attachHostWindowsShutdown({
      drainTimeoutMs: 40, scheduleTimeout(onTimeout) { fireTimeout = onTimeout; return () => {}; },
      isBarrierCurrent: () => !host.signal?.aborted,
      drainHost: () => {
        const rejected = Promise.reject(new Error('DRAIN_REJECTED_BEFORE_MICROTASK_TIMER'));
        void rejected.catch(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => { fireTimeout(); }))));
        return rejected;
      },
      recordCleanExit: async guard => { guard.assertCanPublish(); cleanCalls++; await host.finishCleanShutdown(); },
      closeHost: async () => { closeCalls++; await host.closeAfterShutdown(host.release); },
      onError(err) { errors.push(err); },
    });

    await boundedWait(attachment.requestStop(), 'S10-microtask-race');
    assert.deepEqual([cleanCalls, closeCalls, errors.length, f.readCleanColumn(), unhandled], [0, 1, 1, null, []]);
    assert.match(String(errors[0]), /DRAIN_REJECTED_BEFORE_MICROTASK_TIMER/);
    await assert.rejects(f.launchHost(), { code: 'WRITER_RESTART_REQUIRED' });
  });
});
