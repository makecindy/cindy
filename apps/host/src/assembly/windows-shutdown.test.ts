import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
import { captureWindowsStartup, openWindowsCutover, type WindowsCutoverPorts } from '../agent/windows-production-cutover.js';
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
  type WindowsShutdownIpcChannel,
} from './windows-shutdown.js';

const PRODUCER_SCRIPT = [
  'process.on("message", (m) => {',
  '  if (!m || typeof m !== "object") return;',
  '  if (m.cmd === "emit") process.send(m.payload);',
  '  else if (m.cmd === "crash") process.exit(m.code ?? 17);',
  '  else if (m.cmd === "bye") process.exit(0);',
  '  else if (m.type === "ack") process.send({ type: "observed-ack", replyId: m.replyId, result: m.result });',
  '});',
  'process.send({ type: "producer-ready", pid: process.pid });',
].join('\n');

const SUBPROCESS_TIMEOUT_MS = 5_000;
const TEARDOWN_TIMEOUT_MS = 2_000;
const inPlace = { skip: process.platform === 'linux' && 'Linux admission permits dedicated imports only' };
const CLEAN_ACK: Partial<WindowsShutdownDispatchResult> = {
  accepted: true, allowShutdown: true, cleanExitRecorded: true, phase: 'drained', failureReason: null,
};
const LOSS_ACK: Partial<WindowsShutdownDispatchResult> = {
  accepted: false, allowShutdown: false, cleanExitRecorded: false, phase: 'failed', failureReason: 'source-lost',
};
const TIMEOUT_ACK: Partial<WindowsShutdownDispatchResult> = {
  accepted: false, cleanExitRecorded: false, phase: 'failed', failureReason: 'drain-timeout',
};
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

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
  let nowMs = startNowMs, nextId = 1;
  const entries = new Map<number, { readonly ms: number; readonly callback: () => void }>();
  return {
    now: () => nowMs,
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

function assertDispatch(actual: WindowsShutdownDispatchResult, expected: Partial<WindowsShutdownDispatchResult>, label?: string): void {
  for (const [k, v] of Object.entries(expected)) {
    assert.equal(actual[k as keyof WindowsShutdownDispatchResult], v, `${label ?? 'dispatch'}.${k}`);
  }
}

function expectPendingStop(promise: Promise<void>, reason: string, label: string): Promise<void> {
  return assert.rejects(boundedWait(promise, label), new RegExp(`WINDOWS_SHUTDOWN_DRAIN_PENDING:${reason}`));
}

function lossPayloadFor(lossKind: 'source-error' | 'source-closed', replyId: string): Record<string, unknown> {
  return lossKind === 'source-error'
    ? { type: 'source-error', code: 'watcher-lost', detail: 'hwnd-destroyed', replyId }
    : { type: 'source-closed', replyId };
}

function trackUnhandled(t: TestContext): unknown[] {
  const list: unknown[] = [];
  const onUnhandled = (reason: unknown) => { list.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  return list;
}

function trackChildExit(child: ChildProcess) {
  let stderrBuf = '', exited = false, spawnError: Error | null = null;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
  child.stderr?.on('data', (chunk: Buffer | string) => { stderrBuf = (stderrBuf + String(chunk)).slice(-4096); });
  child.once('error', err => { spawnError = err; });
  const exitDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('exit', (code, signal) => { exited = true; exitInfo = { code, signal }; resolve(exitInfo); });
    child.once('error', reject);
  });
  void exitDone.catch(() => {});
  const diag = () =>
    `pid=${child.pid ?? 'none'} connected=${child.connected} exited=${exited}`
    + ` code=${exitInfo.code} signal=${exitInfo.signal} err=${spawnError?.message ?? 'none'}`
    + ` stderr=${JSON.stringify(stderrBuf.trim())}`;
  const waitExit = (label: string, ms = SUBPROCESS_TIMEOUT_MS) => boundedWait(exitDone, `${label} (${diag()})`, ms);
  const expectCode = async (label: string, expected: number) => {
    const info = await waitExit(label);
    assert.deepEqual([info.signal, info.code], [null, expected], `expected exit code ${expected} (${diag()})`);
  };
  return { isExited: () => exited, diag, waitExit, expectCode };
}

async function spawnControlledProducer(t: TestContext) {
  const child = spawn(process.execPath, ['-e', PRODUCER_SCRIPT], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const proc = trackChildExit(child);
  const waitMessage = <T>(label: string, match: (msg: unknown) => T | undefined): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const deadline = AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS);
      const listeners: Array<[string, (...args: any[]) => void]> = [
        ['message', (msg: unknown) => { const hit = match(msg); if (hit !== undefined) { cleanup(); resolve(hit); } }],
        ['exit', () => fail('producer exited')],
        ['disconnect', () => fail('producer disconnected')],
        ['error', (err: Error) => fail(`producer error: ${err.message}`)],
      ];
      const onTimeout = () => fail('timed out');
      const cleanup = () => {
        deadline.removeEventListener('abort', onTimeout);
        for (const [ev, fn] of listeners) child.off(ev, fn);
      };
      const fail = (why: string) => { cleanup(); reject(new Error(`${why} for ${label} (${proc.diag()})`)); };
      deadline.addEventListener('abort', onTimeout, { once: true });
      for (const [ev, fn] of listeners) ev === 'message' ? child.on(ev, fn) : child.once(ev, fn);
    });

  t.after(async () => {
    if (proc.isExited()) return;
    if (child.connected) { try { child.send({ cmd: 'bye' }); } catch {} }
    try { await proc.waitExit('producer-teardown-bye', TEARDOWN_TIMEOUT_MS); return; } catch {}
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      if (proc.isExited()) return;
      try { child.kill(sig); } catch {}
      try { await proc.waitExit(`producer-teardown-${sig}`, TEARDOWN_TIMEOUT_MS); return; } catch {}
    }
  });

  await waitMessage('producer-ready', msg =>
    msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'producer-ready' ? true : undefined);

  return {
    child,
    emitAndAwaitAck(payload: Record<string, unknown>, replyId: string): Promise<WindowsShutdownDispatchResult> {
      const p = waitMessage(`ack:${replyId}`, msg => {
        const rec = msg && typeof msg === 'object'
          ? (msg as { type?: unknown; replyId?: unknown; result?: WindowsShutdownDispatchResult })
          : null;
        return rec?.type === 'observed-ack' && rec.replyId === replyId && rec.result ? rec.result : undefined;
      });
      child.send({ cmd: 'emit', payload: { ...payload, replyId } });
      return p;
    },
    emitRaw(payload: unknown) {
      assert.equal(child.connected, true, `emitRaw requires connected producer (${proc.diag()})`);
      child.send({ cmd: 'emit', payload });
    },
    async crash(code = 17) {
      if (!proc.isExited()) {
        assert.equal(child.connected, true, `crash requires connected producer (${proc.diag()})`);
        child.send({ cmd: 'crash', code });
      }
      await proc.expectCode(`producer-crash(${code})`, code);
    },
    async close() {
      if (proc.isExited()) return;
      if (child.connected) child.send({ cmd: 'bye' });
      await proc.expectCode('producer-close', 0);
    },
  };
}

async function exitedChild(t: TestContext, code: number) {
  const child = spawn(process.execPath, ['-e', `process.exit(${code})`], { stdio: ['ignore', 'ignore', 'pipe'] });
  const proc = trackChildExit(child);
  t.after(() => { if (!proc.isExited()) { try { child.kill('SIGKILL'); } catch {} } });
  await proc.expectCode(`exitedChild(${code})`, code);
  return child;
}

function createWindowsCutoverEnv(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'win-shutdown-cd2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = linuxCutoverPaths(root, 'global').source;
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const account = join(profile, 'cindy-sd.db');
  const db = new DatabaseSync(account);
  db.exec(
    "CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0');"
    + " CREATE TABLE messages(text); INSERT INTO messages VALUES('ok')",
  );
  db.close();
  const drizzle = join(root, 'drizzle');
  mkdirSync(drizzle, { recursive: true });
  writeFileSync(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  prepareMigrationRuntimeManifest(account, drizzle, 0);

  const state = {
    boot: 'win32:v2:' + randomUUID(), machine: 'c'.repeat(64), started: Date.now() - 60_000,
    bootType: 0, singleton: '910001', writers: [] as number[], lock: new AbortController(),
  };
  publishWindowsTransportClose(profile, state.boot, 'owner-sd', 1, () => {});

  const ports: WindowsCutoverPorts = {
    async boot() { return { boot: state.boot, machine: state.machine }; },
    async acquire() {
      const ac = state.lock = new AbortController();
      return {
        singletonPid: 91, signal: ac.signal,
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
      if (!reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='windows_reboot'").get()) return null;
      return (reader.prepare('SELECT boot, clean FROM windows_reboot WHERE id=1').get() as
        | { boot: string; clean: string | null } | undefined) ?? null;
    } finally {
      reader.close();
    }
  };

  const advanceBoot = (bootType: number, initTimers = false) => {
    state.boot = 'win32:v2:' + randomUUID();
    if (initTimers) t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
    else t.mock.timers.tick(60_000);
    state.started = Date.now() - 1_000;
    state.bootType = bootType;
  };

  const assertRestartRequired = (label?: string) =>
    assert.rejects(launchHost(), { code: 'WRITER_RESTART_REQUIRED' }, label);

  const admitInitialBoot = async () => { await assertRestartRequired(); advanceBoot(0, true); };

  const assertRebootRoute = async (st: TestContext) => {
    const [retired, exit75] = [await exitedChild(st, 0), await exitedChild(st, 75)];
    const route = await runManagedCoordinator(context(), retired.pid!, managedBinding(context()), {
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
    root, profile, state, context, launchHost, openDirectWindowsCutover, readCleanColumn,
    admitInitialBoot, nextBoot: (bt: number) => advanceBoot(bt),
    assertRebootRoute, assertCleanRestartable, assertRestartRequired,
  };
}

async function bootCutoverHost(t: TestContext) {
  const f = createWindowsCutoverEnv(t);
  await f.admitInitialBoot();
  return { f, host: await f.launchHost() };
}

function createSyntheticShutdownServer() {
  let accepting = true, closedConnections = 0;
  const inflight = new Set<Promise<void>>();
  const drainResolvers: Array<() => void> = [];
  return {
    get accepting() { return accepting; },
    get closedConnections() { return closedConnections; },
    runRequest<T>(handler: () => Promise<T>): Promise<T> {
      if (!accepting) return Promise.reject(new Error('SERVER_NOT_ACCEPTING'));
      const task = Promise.resolve().then(handler);
      const tracked = task.then(() => undefined, () => undefined);
      inflight.add(tracked);
      void tracked.finally(() => {
        inflight.delete(tracked);
        if (!accepting && inflight.size === 0) for (const r of drainResolvers.splice(0)) r();
      });
      return task;
    },
    async stopAccepting(handoff: Promise<void>): Promise<{ drained: boolean }> {
      accepting = false;
      await handoff;
      if (inflight.size > 0) await new Promise<void>(r => { drainResolvers.push(r); });
      return { drained: true };
    },
    closeAllConnections(): void { closedConnections++; },
  };
}

class MemoryShutdownIpcChannel extends EventEmitter implements WindowsShutdownIpcChannel {
  connected = true;
  readonly acks = new Map<string, WindowsShutdownDispatchResult[]>();
  private readonly ackWaiters = new Map<string, Array<(res: WindowsShutdownDispatchResult) => void>>();

  send(message: unknown): boolean {
    if (!this.connected) return false;
    const rec = message && typeof message === 'object'
      ? (message as { type?: unknown; replyId?: unknown; result?: WindowsShutdownDispatchResult })
      : null;
    if (rec?.type === 'ack' && typeof rec.replyId === 'string' && rec.result) {
      const list = this.acks.get(rec.replyId) ?? [];
      list.push(rec.result);
      this.acks.set(rec.replyId, list);
      for (const resolve of this.ackWaiters.get(rec.replyId) ?? []) resolve(rec.result);
      this.ackWaiters.delete(rec.replyId);
    }
    return true;
  }

  ackCount(replyId: string): number { return this.acks.get(replyId)?.length ?? 0; }

  waitAck(replyId: string): Promise<WindowsShutdownDispatchResult> {
    const existing = this.acks.get(replyId);
    if (existing?.length) return Promise.resolve(existing[0]!);
    return new Promise(resolve => {
      const list = this.ackWaiters.get(replyId) ?? [];
      list.push(resolve);
      this.ackWaiters.set(replyId, list);
    });
  }

  emitAndAwaitAck(payload: Record<string, unknown>, replyId: string, label: string): Promise<WindowsShutdownDispatchResult> {
    const ackP = this.waitAck(replyId);
    this.emit('message', { ...payload, replyId });
    return boundedWait(ackP, label);
  }

  totalListenerCount(): number {
    return this.listenerCount('message') + this.listenerCount('disconnect')
      + this.listenerCount('exit') + this.listenerCount('error');
  }
}

function createManualSource() {
  let emit!: (raw: unknown) => Promise<WindowsShutdownDispatchResult>;
  let detaches = 0;
  const source: WindowsShutdownEventSource = { subscribe(onEvent) { emit = onEvent; return () => { detaches++; }; } };
  return { source, emit: (raw: unknown) => emit(raw), detaches: () => detaches };
}

async function createShutdownHarness(t: TestContext, opts: {
  readonly mode: 'in-place' | 'cross-platform';
  readonly transport?: 'none' | 'producer' | 'memory';
  readonly source?: WindowsShutdownEventSource;
  readonly useManualTimer?: boolean;
  readonly scheduleTimeout?: (onTimeout: () => void, ms: number) => () => void;
  readonly drainTimeoutMs?: number;
  readonly blockDrain?: boolean;
  readonly shouldAllowEndSession?: () => boolean;
  readonly onDrain?: () => Promise<void> | void;
  readonly onRecordCleanExit?: (guard: WindowsShutdownCommitGuard) => Promise<void>;
  readonly beforeClose?: () => Promise<void>;
}) {
  const cutover = opts.mode === 'in-place' ? await bootCutoverHost(t) : null;
  const producer = opts.transport === 'producer' ? await spawnControlledProducer(t) : null;
  const channel = opts.transport === 'memory' ? new MemoryShutdownIpcChannel() : null;
  const drainEntered = Promise.withResolvers<void>();
  const releaseDrain = Promise.withResolvers<void>();
  const closeDone = Promise.withResolvers<void>();
  const firstError = Promise.withResolvers<void>();
  t.after(() => releaseDrain.resolve());
  const unhandled = trackUnhandled(t);
  const manualTimer = opts.useManualTimer ? createManualShutdownTimer() : null;
  const counts = { drain: 0, clean: 0, close: 0 };
  const errors: unknown[] = [];
  const events: string[] = [];
  let barrierCurrent = true, cleanCommitted = false;

  const source = opts.source ?? (producer
    ? createIpcWindowsShutdownSource(producer.child)
    : channel ? createIpcWindowsShutdownSource(channel) : undefined);

  const attachment = attachHostWindowsShutdown({
    drainTimeoutMs: opts.drainTimeoutMs ?? (opts.useManualTimer || opts.scheduleTimeout ? 40 : opts.transport === 'memory' ? 4_000 : 1_500),
    ...(manualTimer ? { now: manualTimer.now, scheduleTimeout: manualTimer.scheduleTimeout } : {}),
    ...(opts.scheduleTimeout ? { scheduleTimeout: opts.scheduleTimeout } : {}),
    ...(source ? { source } : {}),
    ...(opts.shouldAllowEndSession ? { shouldAllowEndSession: opts.shouldAllowEndSession } : {}),
    isBarrierCurrent: () => (cutover ? !cutover.host.signal?.aborted : barrierCurrent),
    drainHost: async () => {
      counts.drain++;
      events.push('drain-entered');
      drainEntered.resolve();
      if (opts.onDrain) await opts.onDrain();
      if (opts.blockDrain !== false) await releaseDrain.promise;
      events.push('drain-released');
    },
    recordCleanExit: async guard => {
      if (opts.onRecordCleanExit) { await opts.onRecordCleanExit(guard); return; }
      guard.assertCanPublish();
      counts.clean++;
      events.push('record-clean-exit');
      if (cutover) await cutover.host.finishCleanShutdown(undefined, guard.assertCanPublish);
      else cleanCommitted = true;
      events.push('record-clean-exit-done');
    },
    closeHost: async () => {
      if (opts.beforeClose) await opts.beforeClose();
      counts.close++;
      events.push('close-host');
      try {
        if (cutover) await cutover.host.closeAfterShutdown(cutover.host.release);
        else barrierCurrent = false;
      } finally {
        closeDone.resolve();
      }
    },
    onError(err) { errors.push(err); firstError.resolve(); },
  });

  return {
    f: cutover?.f ?? null, host: cutover?.host ?? null, producer, channel,
    drainEntered, releaseDrain, closeDone, firstError, unhandled, manualTimer,
    counts, errors, events, attachment, lc: attachment.coordinator.lifecycle,
    isBarrierCurrent: () => (cutover ? !cutover.host.signal?.aborted : barrierCurrent),
    isCleanCommitted: () => cleanCommitted,
  };
}

type ShutdownHarness = Awaited<ReturnType<typeof createShutdownHarness>>;

async function createMemoryHarness(t: TestContext, opts?: { readonly useManualTimer?: boolean; readonly drainTimeoutMs?: number }) {
  const h = await createShutdownHarness(t, { mode: 'cross-platform', transport: 'memory', ...opts });
  return { ...h, ch: h.channel! };
}

async function emitMessagesAndTick(ch: MemoryShutdownIpcChannel, payloads: unknown[]) {
  for (const p of payloads) ch.emit('message', p);
  await tick();
}

async function enterBlockedMemoryDrain(
  ch: MemoryShutdownIpcChannel,
  drainEntered: Promise<void>,
  queryId: string,
  qReply: string,
  cReply: string,
  label: string,
): Promise<{ readonly cAckP: Promise<WindowsShutdownDispatchResult> }> {
  assertDispatch(
    await ch.emitAndAwaitAck({ type: 'query', queryId, endsSession: false }, qReply, `${label}-q`),
    { accepted: true, allowShutdown: true, phase: 'querying' },
    `${label}-q`,
  );
  const cAckP = ch.waitAck(cReply);
  ch.emit('message', { type: 'confirm', queryId, replyId: cReply });
  await boundedWait(drainEntered, `${label}-drain`);
  return { cAckP };
}

async function releaseAndAwaitClose(h: ShutdownHarness, label: string) {
  h.releaseDrain.resolve();
  await boundedWait(h.closeDone.promise, `${label}-close`);
  await tick();
}

async function finishCleanMemoryDrain(h: ShutdownHarness, cAckP: Promise<WindowsShutdownDispatchResult>, label: string) {
  h.releaseDrain.resolve();
  assertDispatch(await boundedWait(cAckP, `${label}-c`), CLEAN_ACK, `${label}-c`);
  await boundedWait(h.closeDone.promise, `${label}-close`);
  await tick();
}

async function verifyBlockedDrainMessageLoss(opts: {
  readonly st: TestContext;
  readonly mode: 'in-place' | 'cross-platform';
  readonly lossKind: 'source-error' | 'source-closed';
  readonly queryId: string;
  readonly label: string;
  readonly queuedCancelReplyId?: string;
  readonly emitLateDup?: boolean;
}) {
  const h = await createShutdownHarness(opts.st, { mode: opts.mode, transport: 'memory' });
  const ch = h.channel!;
  const { cAckP } = await enterBlockedMemoryDrain(ch, h.drainEntered.promise, opts.queryId, 'r-q', 'r-c', opts.label);

  if (opts.queuedCancelReplyId) ch.emit('message', { type: 'cancel', queryId: opts.queryId, replyId: opts.queuedCancelReplyId });
  h.events.push(`emit-${opts.lossKind}`);
  ch.emit('message', lossPayloadFor(opts.lossKind, 'r-loss'));
  await tick();

  const beforeRelease = {
    phase: h.lc.phase(), failureReason: h.lc.failureReason(), postQueryLatched: h.lc.isPostQuerySourceLossLatched(),
    canRecord: h.attachment.canRecordCleanExitForHostStop(), lossAckCount: ch.ackCount('r-loss'),
    confirmAckCount: ch.ackCount('r-c'), queuedCancelAckCount: opts.queuedCancelReplyId ? ch.ackCount(opts.queuedCancelReplyId) : 0,
    cleanCalls: h.counts.clean, closeCalls: h.counts.close, barrierCurrent: h.isBarrierCurrent(),
    cleanPresent: h.f ? h.f.readCleanColumn() !== null : h.isCleanCommitted(), listeners: ch.totalListenerCount(),
  };
  h.events.push('before-drain-release');
  if (opts.emitLateDup) ch.emit('message', { type: 'source-error', code: 'late-dup', replyId: 'r-dup' });

  h.releaseDrain.resolve();
  const cAck = await boundedWait(cAckP, `${opts.label}-cAck`);
  await boundedWait(h.closeDone.promise, `${opts.label}-closeDone`);
  await tick();

  assert.deepEqual(beforeRelease, {
    phase: 'failed', failureReason: 'source-lost', postQueryLatched: true, canRecord: false,
    lossAckCount: 1, confirmAckCount: 1, queuedCancelAckCount: 0,
    cleanCalls: 0, closeCalls: 0, barrierCurrent: true, cleanPresent: false, listeners: 0,
  }, `${opts.label}:beforeRelease`);
  assertDispatch(ch.acks.get('r-loss')![0]!, LOSS_ACK, `${opts.label}-loss`);
  assertDispatch(cAck, LOSS_ACK, `${opts.label}-confirm`);
  assert.deepEqual(
    [h.counts.drain, h.counts.clean, h.counts.close, h.f ? h.f.readCleanColumn() !== null : h.isCleanCommitted(),
      h.errors.length, h.isBarrierCurrent(), h.unhandled, ch.ackCount('r-loss'),
      opts.queuedCancelReplyId ? ch.ackCount(opts.queuedCancelReplyId) : 0],
    [1, 0, 1, false, 1, false, [], 1, 0],
    `${opts.label}:afterRelease`,
  );
  if (opts.emitLateDup) {
    assert.deepEqual([ch.ackCount('r-q'), ch.ackCount('r-c'), ch.ackCount('r-loss'), ch.ackCount('r-dup')], [1, 1, 1, 0], opts.label);
    assert.deepEqual(
      h.events,
      ['drain-entered', `emit-${opts.lossKind}`, 'before-drain-release', 'drain-released', 'close-host'],
      opts.label,
    );
  }
  if (h.f) await h.f.assertRestartRequired(opts.label);
}

async function verifyNormalMemoryConfirm(st: TestContext, mode: 'in-place' | 'cross-platform', label: string) {
  const h = await createShutdownHarness(st, { mode, transport: 'memory' });
  const ch = h.channel!;
  const { cAckP } = await enterBlockedMemoryDrain(ch, h.drainEntered.promise, `q-${label}`, 'r-q-ok', 'r-c-ok', label);
  assert.equal(ch.ackCount('r-c-ok'), 0);
  await finishCleanMemoryDrain(h, cAckP, label);
  assert.deepEqual([h.counts.drain, h.counts.clean, h.counts.close, h.errors.length, h.unhandled], [1, 1, 1, 0, []], label);
  assert.deepEqual([ch.ackCount('r-q-ok'), ch.ackCount('r-c-ok')], [1, 1], label);
  if (h.f) {
    assert.equal(typeof h.f.readCleanColumn()?.clean, 'string');
    await h.f.assertCleanRestartable();
  } else {
    assert.equal(h.isCleanCommitted(), true);
  }
}

async function assertHeldThenLateSettle(
  h: Pick<ShutdownHarness, 'attachment' | 'counts' | 'errors' | 'unhandled' | 'f' | 'host' | 'releaseDrain' | 'closeDone'>,
  label: string,
  lateMode: 'resolve' | 'reject',
): Promise<void> {
  const f = h.f!;
  assert.deepEqual(
    [h.attachment.canRecordCleanExitForHostStop(), h.counts.drain, h.counts.clean, h.counts.close,
      h.host!.signal?.aborted, h.errors.length, f.readCleanColumn()],
    [false, 1, 0, 0, false, 1, null],
    `${label}:held`,
  );
  if (lateMode === 'resolve') h.releaseDrain.resolve();
  else h.releaseDrain.reject(new Error(`late-drain-failure:${label}`));
  await boundedWait(h.closeDone.promise, `closeDone:${label}`);
  await tick();
  assert.deepEqual(
    [h.counts.drain, h.counts.clean, h.counts.close, h.errors.length, f.readCleanColumn(), h.unhandled],
    [1, 0, 1, 1, null, []],
    `${label}:settled`,
  );
  await boundedWait(h.attachment.requestStop(), `post-settle-stop:${label}`);
  assert.equal(h.counts.close, 1, label);
  await f.assertRestartRequired(label);
}

async function triggerProducerConfirmFailure(
  h: ShutdownHarness,
  queryId: string,
  failureMode: 'timeout' | 'source-lost',
  label: string,
  crashCode: number,
  beforeTrigger?: () => void,
) {
  const producer = h.producer!;
  await producer.emitAndAwaitAck({ type: 'query', queryId, endsSession: false }, `rq-${label}`);
  let confirmP: Promise<WindowsShutdownDispatchResult> | null = null;
  if (failureMode === 'timeout') confirmP = producer.emitAndAwaitAck({ type: 'confirm', queryId }, `rc-${label}`);
  else producer.emitRaw({ type: 'confirm', queryId });
  await boundedWait(h.drainEntered.promise, `drainEntered:${label}`);
  beforeTrigger?.();
  if (confirmP) {
    h.manualTimer!.triggerNext(`timeout:${label}`);
    assertDispatch(await boundedWait(confirmP, `confirmAck:${label}`), TIMEOUT_ACK, label);
  } else {
    await producer.crash(crashCode);
    await boundedWait(h.firstError.promise, `firstError:${label}`);
  }
}

function wireSingleFlightManagedStop(
  host: ManagedHostStopOccupancy & { release(): void },
  extra: { readonly directoryPinBinary?: string; readonly drainTimeoutMs?: number; readonly source?: WindowsShutdownEventSource },
) {
  let drained = 0, shuttingDown = false;
  let drainFlight: Promise<void> | undefined;
  const trigger = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    drainFlight = Promise.resolve().then(() => { drained++; });
    managedStop();
  };
  const managedStop = createManagedHostStop({
    ...extra, profileOccupancy: host, removeEndpoint() {}, releaseService: host.release,
    drain: () => { trigger(); return drainFlight ?? Promise.resolve(); },
  });
  return { managedStop, trigger, getDrained: () => drained };
}

test('S1: default mode stays disabled; opt-in native probe honestly reports missing export without faking availability', () => {
  const nonWin = probeWindowsNativeShutdownCapability({ platform: 'darwin', binaryPath: '/unused/directory_pin.node' });
  assert.equal(nonWin.available, false);
  assert.equal(nonWin.reason, 'non-win32');
  assert.ok(nonWin.missingNativeSpec.length >= 3);

  const pin = probeWindowsNativeShutdownCapability({
    platform: 'win32',
    binaryPath: 'C:\\Cindy\\resources\\tools\\windows-directory-pin\\directory_pin.node',
    loadAddon: () => ({ profileWindow: () => 1n, open: () => ({}), verify: () => {}, replaceSibling: () => {}, close: () => {} }),
  });
  assert.equal(pin.available, false);
  assert.equal(pin.reason, 'native-export-missing');
  assert.deepEqual(
    [pin.missingExports, pin.presentExports],
    [['createShutdownWatcher'], ['close', 'open', 'profileWindow', 'replaceSibling', 'verify']],
  );

  const winBase = {
    platform: 'win32' as const, directoryPinBinary: 'C:\\Cindy\\directory_pin.node',
    isBarrierCurrent: () => true, drainHost: async () => {}, recordCleanExit: async () => {}, closeHost: async () => {},
  };
  let watcherCreated = 0, closedWatchers = 0, capturedReason = '';
  const defaultDisabled = attachHostWindowsShutdown({
    ...winBase,
    loadAddon: () => ({ createShutdownWatcher() { watcherCreated++; return { close() {} }; } }),
  });
  assert.deepEqual([defaultDisabled.mode, defaultDisabled.capability, watcherCreated], ['disabled', null, 0]);
  defaultDisabled.dispose();

  const optInMissing = attachHostWindowsShutdown({
    ...winBase, enableNativeWatcher: true, loadAddon: () => ({ profileWindow: () => 1n }),
  });
  assert.deepEqual([optInMissing.mode, optInMissing.capability?.available], ['unavailable', false]);
  optInMissing.dispose();

  const nativeBound = attachHostWindowsShutdown({
    ...winBase, enableNativeWatcher: true, blockReason: 'Drain Cindy Host',
    loadAddon: () => ({
      createShutdownWatcher(o: { blockReason: string }) {
        capturedReason = o.blockReason;
        return { close() { closedWatchers++; } };
      },
    }),
  });
  assert.deepEqual([nativeBound.mode, capturedReason], ['native-addon', 'Drain Cindy Host']);
  nativeBound.dispose();
  nativeBound.dispose();
  assert.deepEqual([closedWatchers, nativeBound.coordinator.lifecycle.isSourceLossLatched()], [1, false]);
});

test('S2: coordinator strictly separates query, cancel, refuse, confirm, duplicate, malformed events and remaining-budget expiration', async () => {
  for (const bad of [
    null, { type: 'query', queryId: '   ' }, { type: 'query', queryId: 'q1', endsSession: true },
    { type: 'unknown' }, { type: 'confirm', queryId: 'q'.repeat(200) },
  ]) assert.equal(parseWindowsShutdownSignal(bad), null);

  let fakeNow = 1_000, allowPolicy = false, barrierCurrent = true, drainCalls = 0, cleanCalls = 0;
  const coord = createWindowsShutdownCoordinator({
    drainTimeoutMs: 120, now: () => fakeNow, isBarrierCurrent: () => barrierCurrent, shouldAllowEndSession: () => allowPolicy,
    drainAndShutdown: async () => { drainCalls++; },
    recordCleanExit: async guard => { guard.assertCanPublish(); cleanCalls++; },
  });
  const expect = async (raw: unknown, exp: Partial<WindowsShutdownDispatchResult>, lbl: string) =>
    assertDispatch(await coord.dispatch(raw), exp, lbl);

  const stopGuard = coord.createHostStopCommitGuard();
  assert.equal(stopGuard.remainingBudgetMs(), 120);
  fakeNow += 45;
  assert.equal(stopGuard.remainingBudgetMs(), 75);
  fakeNow += 100;
  assert.equal(stopGuard.remainingBudgetMs(), 0);

  await expect({ type: 'query', queryId: 'q0', endsSession: true }, { accepted: false, failureReason: 'invalid-event' }, 'malformed');
  assert.equal(coord.lifecycle.phase(), 'running');
  await expect(
    { type: 'query', queryId: 'q-refuse', endsSession: false },
    { accepted: true, allowShutdown: false, phase: 'refused', failureReason: null },
    'refused',
  );
  assert.equal(drainCalls, 0);
  await expect({ type: 'cancel', queryId: 'q-refuse' }, { accepted: true, phase: 'running', failureReason: null }, 'okCancel');

  allowPolicy = true;
  await expect(
    { type: 'query', queryId: 'q-ok', endsSession: false },
    { accepted: true, allowShutdown: true, blockReasonRequired: true, phase: 'querying', failureReason: null },
    'q1',
  );
  await expect({ type: 'query', queryId: 'q-ok', endsSession: false }, { accepted: true }, 'dupQ');
  await expect({ type: 'query', queryId: 'q-other', endsSession: false }, { accepted: false }, 'otherQ');
  assert.equal(coord.lifecycle.activeQueryId(), 'q-ok');
  await expect({ type: 'confirm', queryId: 'q-forged' }, { accepted: false, failureReason: 'invalid-event' }, 'wrongConfirm');
  assert.equal(coord.lifecycle.phase(), 'querying');

  const [c1, c2] = await Promise.all([coord.dispatch({ type: 'confirm', queryId: 'q-ok' }), coord.dispatch({ type: 'confirm', queryId: 'q-ok' })]);
  assertDispatch(c1, { accepted: true, cleanExitRecorded: true, phase: 'drained' }, 'c1');
  assert.deepEqual([c2.accepted, drainCalls, cleanCalls], [true, 1, 1]);

  barrierCurrent = false;
  assert.deepEqual([coord.lifecycle.canRecordCleanExit(), coord.shouldAllowCleanExitForHostStop()], [false, false]);

  let budgetNow = 5_000, budgetWrites = 0;
  const budgetCoord = createWindowsShutdownCoordinator({
    drainTimeoutMs: 100, now: () => budgetNow, isBarrierCurrent: () => true, drainAndShutdown: async () => {},
    recordCleanExit: async guard => {
      assert.equal(guard.remainingBudgetMs(), 100);
      budgetNow += 100;
      assert.deepEqual([guard.remainingBudgetMs(), guard.isCurrent()], [0, false]);
      guard.assertCanPublish();
      budgetWrites++;
    },
  });
  await budgetCoord.dispatch({ type: 'query', queryId: 'q-budget', endsSession: false });
  assertDispatch(await budgetCoord.dispatch({ type: 'confirm', queryId: 'q-budget' }), TIMEOUT_ACK, 'budgetRes');
  assert.equal(budgetWrites, 0);
});

test('S3: windowless controlled multi-process normal shutdown drains live in-flight request, delivers IPC ack, and records windows_reboot.clean only after full drain', inPlace, async t => {
  const entered = Promise.withResolvers<void>();
  const releaseReq = Promise.withResolvers<void>();
  const handoffEntered = Promise.withResolvers<void>();
  let requestFinished = false;
  const instanceId = 'sd-clean-' + randomUUID();
  const origin = 'http://127.0.0.1:43191';
  const server = createSyntheticShutdownServer();
  let withdrawEndpoint!: () => void;
  t.after(() => { releaseReq.resolve(); server.closeAllConnections(); });

  const h = await createShutdownHarness(t, {
    mode: 'in-place', transport: 'producer', drainTimeoutMs: 2_000, blockDrain: false,
    onDrain: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), server, {
      async handoff() { handoffEntered.resolve(); },
      async prepare() {}, async dispose() {}, async stopProxy() {}, closeResources() {}, releaseService() {},
    }),
    onRecordCleanExit: async guard => { guard.assertCanPublish(); await h.host!.finishCleanShutdown(withdrawEndpoint); },
  });
  const f = h.f!, producer = h.producer!;
  withdrawEndpoint = publishHostEndpoint(f.profile, origin, instanceId);

  assertDispatch(
    await producer.emitAndAwaitAck({ type: 'query', queryId: 'win-q1', endsSession: false }, 'r-q1'),
    { accepted: true, allowShutdown: true, phase: 'querying', cleanExitRecorded: false },
    'S3-qAck',
  );
  assert.deepEqual([readHostEndpoint(f.profile), f.readCleanColumn()], [{ instanceId, pid: process.pid, baseUrl: origin }, null]);

  const inFlight = server.runRequest(async () => {
    entered.resolve();
    await releaseReq.promise;
    requestFinished = true;
    return { sessions: [] as unknown[] };
  });
  await entered.promise;

  const confirmPromise = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'win-q1' }, 'r-c1');
  await handoffEntered.promise;
  assert.equal(server.accepting, false);
  await assert.rejects(server.runRequest(async () => ({ sessions: [] })), /SERVER_NOT_ACCEPTING/);
  assert.deepEqual([requestFinished, f.readCleanColumn()], [false, null]);

  releaseReq.resolve();
  assert.deepEqual(await inFlight, { sessions: [] });
  assertDispatch(await confirmPromise, CLEAN_ACK, 'S3-cAck');
  assert.deepEqual([requestFinished, server.closedConnections, readHostEndpoint(f.profile), h.counts.close], [true, 1, null, 1]);

  const cleanRow = f.readCleanColumn();
  assert.ok(cleanRow && cleanRow.boot === f.state.boot && typeof cleanRow.clean === 'string');
  await f.assertCleanRestartable();
  await producer.close();
});

test('S4: post-query source-lost permanently latches clean-exit revocation so ordinary requestStop and replaceSource cannot sign clean exit', inPlace, async t => {
  let allowEndSession = false;
  const server = createSyntheticShutdownServer();
  let withdrawEndpoint!: () => void;
  t.after(() => { server.closeAllConnections(); });
  const h = await createShutdownHarness(t, {
    mode: 'in-place', transport: 'producer', drainTimeoutMs: 1_000, blockDrain: false,
    shouldAllowEndSession: () => allowEndSession,
    onDrain: async () => { withdrawEndpoint(); await server.stopAccepting(Promise.resolve()); server.closeAllConnections(); },
    onRecordCleanExit: async guard => { guard.assertCanPublish(); h.counts.clean++; await h.host!.finishCleanShutdown(withdrawEndpoint); },
  });
  const f = h.f!, producer = h.producer!;
  withdrawEndpoint = publishHostEndpoint(f.profile, 'http://127.0.0.1:43192', 'sd-cancel-' + randomUUID());
  const step = async (p: Record<string, unknown>, id: string, exp: Partial<WindowsShutdownDispatchResult>) =>
    assertDispatch(await producer.emitAndAwaitAck(p, id), exp, `S4-${id}`);

  await step({ type: 'query', queryId: 'q-ref', endsSession: false }, 'r-ref', { phase: 'refused', allowShutdown: false });
  await step({ type: 'cancel', queryId: 'q-ref' }, 'r-ref-c', { phase: 'running' });
  allowEndSession = true;
  await step({ type: 'query', queryId: 'q-can', endsSession: false }, 'r-can-q', { phase: 'querying' });
  await step({ type: 'cancel', queryId: 'q-can' }, 'r-can-c', { phase: 'running' });
  assert.deepEqual(await server.runRequest(async () => ({ sessions: [] })), { sessions: [] });

  await step({ type: 'query', queryId: 'q-die', endsSession: false }, 'r-die-q', { phase: 'querying' });
  await producer.crash(42);
  for (let i = 0; i < 200 && !h.lc.isSourceLossLatched(); i++) await tick();

  assert.deepEqual(
    [h.lc.phase(), h.lc.sourceLostReason(), h.lc.isSourceLossLatched(), h.lc.isPostQuerySourceLossLatched(),
      h.attachment.canRecordCleanExitForHostStop(), h.counts.drain, f.readCleanColumn()],
    ['running', 'source-closed', true, true, false, 0, null],
  );
  assert.deepEqual([h.attachment.replaceSource({ subscribe: () => () => {} }), h.attachment.canRecordCleanExitForHostStop()], [false, false]);

  await h.attachment.requestStop();
  assert.deepEqual([h.counts.drain, h.counts.clean, f.readCleanColumn(), isHostProfileAdopted(f.profile)], [1, 0, null, true]);

  await f.assertRebootRoute(t);
  const rebootErr = await managedRoute(f.context(), 'REBOOT').catch(e => e);
  assert.match(recoveryMessage(rebootErr as AdmissionError, k => k), /\[PH-REBOOT\]/);
  assert.equal(f.readCleanColumn()?.clean, null);
  f.nextBoot(0);
  await f.assertCleanRestartable();
});

test('S5: already-entered recordCleanExit and Windows finishClean abort synchronously at publish boundary with single deduplicated onError', inPlace, async t => {
  for (const cfg of [
    { mode: 'late-write-after-source-lost', kind: 'crash' as const, holdClose: false, reason: 'source-lost' as const },
    { mode: 'late-write-while-cutover-open', kind: 'crash' as const, holdClose: true, reason: 'source-lost' as const },
    { mode: 'late-write-after-timeout', kind: 'timeout' as const, holdClose: false, reason: 'drain-timeout' as const },
    { mode: 'late-write-after-barrier-abort', kind: 'barrier' as const, holdClose: false, reason: 'barrier-aborted' as const },
  ]) {
    await t.test(cfg.mode, async st => {
      const writeEntered = Promise.withResolvers<void>();
      const releaseLateWrite = Promise.withResolvers<void>();
      const allowClose = Promise.withResolvers<void>();
      const lateWriteDone = Promise.withResolvers<void>();
      let publishedAfterAwait = false, caughtAbort: unknown = null;
      const h = await createShutdownHarness(st, {
        mode: 'in-place', transport: 'producer', useManualTimer: cfg.kind === 'timeout', blockDrain: false,
        onRecordCleanExit: async guard => {
          writeEntered.resolve();
          await releaseLateWrite.promise;
          try { guard.assertCanPublish(); await h.host!.finishCleanShutdown(); publishedAfterAwait = true; }
          catch (error) { caughtAbort = error; throw error; }
          finally { lateWriteDone.resolve(); }
        },
        beforeClose: cfg.holdClose ? () => allowClose.promise : undefined,
      });
      const f = h.f!, producer = h.producer!;
      await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-' + cfg.mode, endsSession: false }, 'rq-' + cfg.mode);

      if (cfg.kind === 'crash') {
        producer.emitRaw({ type: 'confirm', queryId: 'q-' + cfg.mode });
        await boundedWait(writeEntered.promise, 'S5-writeEntered:' + cfg.mode);
        await producer.crash(99);
        await boundedWait(h.firstError.promise, 'S5-firstError:' + cfg.mode);
        if (cfg.holdClose) assert.equal(h.host!.signal?.aborted, false);
      } else {
        const confirmAckP = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-' + cfg.mode }, 'rc-' + cfg.mode);
        await boundedWait(writeEntered.promise, 'S5-writeEntered:' + cfg.mode);
        if (cfg.kind === 'barrier') { f.state.lock.abort(new AdmissionError('HANDOVER_UNVERIFIED')); releaseLateWrite.resolve(); }
        else h.manualTimer!.triggerNext('S5-late-write-timeout');
        assertDispatch(
          await boundedWait(confirmAckP, 'S5-confirmAck:' + cfg.mode),
          { accepted: false, cleanExitRecorded: false, phase: 'failed', failureReason: cfg.reason },
          cfg.mode,
        );
      }

      releaseLateWrite.resolve();
      await boundedWait(lateWriteDone.promise, 'S5-lateWriteDone:' + cfg.mode);
      allowClose.resolve();
      await boundedWait(h.closeDone.promise, 'S5-closeDone:' + cfg.mode);
      await boundedWait(h.attachment.requestStop(), 'S5-requestStop:' + cfg.mode);
      assert.deepEqual(
        [publishedAfterAwait, caughtAbort instanceof Error, h.lc.phase(), h.lc.cleanExitRecorded(),
          h.attachment.canRecordCleanExitForHostStop(), h.errors.length, h.counts.close, f.readCleanColumn()],
        [false, true, 'failed', false, false, 1, 1, null],
        cfg.mode,
      );
      await f.assertRestartRequired(cfg.mode);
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
          cutover.finishClean(
            () => { releasedLocks++; occupancy.release(); },
            () => { if (++checks === failOnCheck) throw new Error(`publish-aborted-at-check-${failOnCheck}`); },
          ),
          new RegExp(`publish-aborted-at-check-${failOnCheck}`),
        );
        assert.deepEqual([checks, releasedLocks, f.readCleanColumn()?.clean ?? null], [failOnCheck, 0, null]);
      } finally {
        try { await cutover.release(); } finally { occupancy.release(); }
      }
      await f.assertRestartRequired();
    });
  }
});

test('S6: generation replacement isolates stale old-generation events and re-arms clean exit only after pre-query loss with live barrier', inPlace, async t => {
  const g1 = createManualSource();
  const g2 = createManualSource();
  const h = await createShutdownHarness(t, { mode: 'in-place', source: g1.source });

  assert.equal(h.lc.sourceGeneration(), 1);
  await g1.emit({ type: 'source-error', code: 'idle-hwnd-lost' });
  assert.deepEqual(
    [h.lc.isSourceLossLatched(), h.lc.isPostQuerySourceLossLatched(), h.attachment.canRecordCleanExitForHostStop()],
    [true, false, false],
  );

  assert.equal(h.attachment.replaceSource(g2.source), true);
  assert.deepEqual(
    [g1.detaches(), h.lc.sourceGeneration(), h.lc.isSourceLossLatched(), h.attachment.canRecordCleanExitForHostStop()],
    [1, 2, false, true],
  );

  assertDispatch(await g1.emit({ type: 'query', queryId: 'q-stale', endsSession: false }), { accepted: false, failureReason: 'invalid-event' }, 'staleQuery');
  assert.deepEqual([(await g1.emit({ type: 'source-closed' })).accepted, h.lc.isSourceLossLatched()], [false, false]);

  assertDispatch(await g2.emit({ type: 'query', queryId: 'q-gen2', endsSession: false }), { accepted: true, phase: 'querying' }, 'q2');
  const c2Promise = g2.emit({ type: 'confirm', queryId: 'q-gen2' });
  await h.drainEntered.promise;
  assert.equal((await g2.emit({ type: 'confirm', queryId: 'q-wrong' })).accepted, false);
  const stopPromise = h.attachment.requestStop();
  h.releaseDrain.resolve();
  const [c2] = await Promise.all([c2Promise, stopPromise]);
  assertDispatch(c2, { accepted: true, cleanExitRecorded: true, phase: 'drained' }, 'c2');
  assert.deepEqual(
    [g2.detaches(), h.events, typeof h.f!.readCleanColumn()?.clean],
    [1, ['drain-entered', 'drain-released', 'record-clean-exit', 'record-clean-exit-done', 'close-host'], 'string'],
  );
});

test('S7: Fast Startup (BootType=1) vs crash vs confirmed clean shutdown and createManagedHostStop default-off production path', inPlace, async t => {
  const { f, host: host0 } = await bootCutoverHost(t);
  const w0 = wireSingleFlightManagedStop(host0, { directoryPinBinary: 'C:\\Cindy\\directory_pin.node' });
  assert.equal(w0.managedStop.attachment.mode, 'disabled');
  w0.trigger();
  await w0.managedStop.attachment.requestStop();
  assert.deepEqual([w0.getDrained(), typeof f.readCleanColumn()?.clean], [1, 'string']);

  const host1 = await f.launchHost();
  const producer = await spawnControlledProducer(t);
  const w1 = wireSingleFlightManagedStop(host1, { drainTimeoutMs: 1_500, source: createIpcWindowsShutdownSource(producer.child) });
  await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-fs', endsSession: false }, 'rq-fs');
  const cAck = await producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-fs' }, 'rc-fs');
  assert.deepEqual(
    [cAck.cleanExitRecorded, w1.getDrained(), w1.managedStop.attachment.coordinator.lifecycle.phase(), typeof f.readCleanColumn()?.clean],
    [true, 1, 'drained', 'string'],
  );
  const cleanBoot = f.state.boot;

  const host2 = await f.launchHost();
  await host2.closeAfterShutdown(host2.release);
  assert.equal(f.readCleanColumn(), null);
  await f.assertRebootRoute(t);
  assert.equal(f.readCleanColumn()?.clean, null);

  f.nextBoot(1);
  await f.assertRebootRoute(t);
  assert.deepEqual([f.readCleanColumn()?.boot, f.readCleanColumn()?.clean], [cleanBoot, null]);

  f.nextBoot(0);
  await f.assertCleanRestartable(() => { assert.throws(() => enterLegacyWriter(f.profile), { code: 'WRITER_STILL_RUNNING' }); });
  assert.equal(typeof f.readCleanColumn()?.clean, 'string');

  f.nextBoot(1);
  await f.assertCleanRestartable();
  assert.equal(typeof f.readCleanColumn()?.clean, 'string');

  const host3 = await f.launchHost();
  await host3.closeAfterShutdown(host3.release);
  assert.equal(f.readCleanColumn(), null);
  await f.assertRebootRoute(t);
  f.nextBoot(1);
  await f.assertRestartRequired();

  f.nextBoot(0);
  await f.assertCleanRestartable();
  await producer.close();

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = (globalThis as Record<symbol, { first: number[]; seed: number }>)[Symbol.for('cindy.testSlowFs')];
    assert.ok(slow.first.some(n => n > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

test('S9: pending Windows querying/refused blocks ordinary requestStop clean exit, matching cancel restores it, and concurrent confirm failure never mis-signs', inPlace, async t => {
  const startPending = async (st: TestContext, pendingMode: 'querying' | 'refused', qid: string) => {
    const h = await createShutdownHarness(st, {
      mode: 'in-place', transport: 'producer', drainTimeoutMs: 1_000, blockDrain: false,
      shouldAllowEndSession: () => pendingMode === 'querying',
    });
    assert.equal((await h.producer!.emitAndAwaitAck({ type: 'query', queryId: qid, endsSession: false }, `rq-${qid}`)).phase, pendingMode);
    assert.equal(h.attachment.canRecordCleanExitForHostStop(), false);
    return h;
  };

  for (const pendingMode of ['querying', 'refused'] as const) {
    await t.test(`pending-${pendingMode}-blocks-requestStop`, async st => {
      const h = await startPending(st, pendingMode, `q-${pendingMode}`);
      const wrongCancel = await h.producer!.emitAndAwaitAck({ type: 'cancel', queryId: 'q-wrong' }, `rwc-${pendingMode}`);
      assertDispatch(wrongCancel, { accepted: false, phase: pendingMode }, 'S9-wrongCancel');
      assert.equal(h.attachment.canRecordCleanExitForHostStop(), false);
      await h.attachment.requestStop();
      assert.deepEqual([h.counts.drain, h.counts.clean, h.counts.close, h.f!.readCleanColumn()], [1, 0, 1, null]);
      await h.f!.assertRestartRequired();
      await h.producer!.close();
    });

    await t.test(`cancel-from-${pendingMode}-restores-normal-requestStop`, async st => {
      const h = await startPending(st, pendingMode, `q-ok-${pendingMode}`);
      const okCancel = await h.producer!.emitAndAwaitAck({ type: 'cancel', queryId: `q-ok-${pendingMode}` }, `rc-ok-${pendingMode}`);
      assertDispatch(okCancel, { accepted: true, phase: 'running' }, 'S9-cAck');
      assert.equal(h.attachment.canRecordCleanExitForHostStop(), true);
      await h.attachment.requestStop();
      assert.deepEqual([h.counts.clean, typeof h.f!.readCleanColumn()?.clean], [1, 'string']);
      await h.f!.assertCleanRestartable();
      await h.producer!.close();
    });
  }

  for (const failureMode of ['timeout', 'source-lost'] as const) {
    await t.test(`concurrent-confirm-${failureMode}-with-requestStop-never-signs`, async st => {
      const h = await createShutdownHarness(st, { mode: 'in-place', transport: 'producer', useManualTimer: failureMode === 'timeout' });
      const expectedReason = failureMode === 'timeout' ? 'drain-timeout' : 'source-lost';
      let stopExp!: Promise<void>;
      await triggerProducerConfirmFailure(h, `q-conc-${failureMode}`, failureMode, `S9-${failureMode}`, 88, () => {
        stopExp = expectPendingStop(h.attachment.requestStop(), expectedReason, `S9-conc:${failureMode}`);
      });
      await stopExp;
      assert.equal(h.lc.phase(), 'failed');
      await assertHeldThenLateSettle(h, `S9-conc-${failureMode}`, 'resolve');
      await h.producer!.close();
    });
  }
});

test('S10: post-timeout, post-source-lost, reentrant, ordinary-stop bounded pending drain, and custom-scheduler microtask race never mis-sign or unlock early', inPlace, async t => {
  for (const scenario of [
    { name: 'sequential-after-confirm-timeout-late-resolve', failureMode: 'timeout' as const, lateMode: 'resolve' as const },
    { name: 'sequential-after-confirm-source-lost-late-reject', failureMode: 'source-lost' as const, lateMode: 'reject' as const },
  ]) {
    await t.test(scenario.name, async st => {
      const h = await createShutdownHarness(st, { mode: 'in-place', transport: 'producer', useManualTimer: scenario.failureMode === 'timeout' });
      await triggerProducerConfirmFailure(h, `q-${scenario.name}`, scenario.failureMode, scenario.name, 91);
      assert.deepEqual([h.counts.close, h.host!.signal?.aborted], [0, false]);
      const reason = scenario.failureMode === 'timeout' ? 'drain-timeout' : 'source-lost';
      await Promise.all([
        expectPendingStop(h.attachment.requestStop(), reason, `S10-s1:${scenario.name}`),
        expectPendingStop(h.attachment.requestStop(), reason, `S10-s2:${scenario.name}`),
      ]);
      await assertHeldThenLateSettle(h, scenario.name, scenario.lateMode);
      await h.producer!.close();
    });
  }

  await t.test('reentrant-and-concurrent-managed-stop-during-confirm-timeout-never-unlocks-early', async st => {
    const { f, host } = await bootCutoverHost(st);
    const producer = await spawnControlledProducer(st);
    const drainEntered = Promise.withResolvers<void>();
    const releaseDrain = Promise.withResolvers<void>();
    const closeDone = Promise.withResolvers<void>();
    st.after(() => releaseDrain.resolve());
    const unhandled = trackUnhandled(st);
    const manualTimer = createManualShutdownTimer();
    const counts = { drain: 0, clean: 0, close: 0 };
    const errors: unknown[] = [];
    let reentrantStopP!: Promise<void>;

    const managedStop = createManagedHostStop({
      source: createIpcWindowsShutdownSource(producer.child), drainTimeoutMs: 40,
      now: manualTimer.now, scheduleTimeout: manualTimer.scheduleTimeout,
      profileOccupancy: {
        signal: host.signal,
        finishCleanShutdown: remove => { counts.clean++; return host.finishCleanShutdown(remove); },
        closeAfterShutdown: async release => {
          counts.close++;
          try { await host.closeAfterShutdown(release); } finally { closeDone.resolve(); }
        },
      },
      removeEndpoint() {}, releaseService: host.release,
      drain: async () => {
        counts.drain++;
        managedStop();
        reentrantStopP = managedStop.attachment.requestStop();
        drainEntered.resolve();
        await releaseDrain.promise;
      },
      onError(err) { errors.push(err); },
    });

    await producer.emitAndAwaitAck({ type: 'query', queryId: 'q-reentrant', endsSession: false }, 'rq-reentrant');
    const confirmP = producer.emitAndAwaitAck({ type: 'confirm', queryId: 'q-reentrant' }, 'rc-reentrant');
    await boundedWait(drainEntered.promise, 'S10-reentrant-drainEntered');
    const rExp = expectPendingStop(reentrantStopP, 'drain-timeout', 'S10-reentrantStop');
    const eExp = expectPendingStop(managedStop.attachment.requestStop(), 'drain-timeout', 'S10-externalStop');
    manualTimer.triggerNext('S10-reentrant-timeout');

    const [confirmAck] = await Promise.all([boundedWait(confirmP, 'S10-reentrant-confirmAck'), rExp, eExp]);
    assertDispatch(confirmAck, { accepted: false, failureReason: 'drain-timeout' }, 'S10-reentrant');
    await assertHeldThenLateSettle(
      { attachment: managedStop.attachment, counts, errors, unhandled, f, host, releaseDrain, closeDone },
      'S10-reentrant',
      'resolve',
    );
    await producer.close();
  });

  for (const lateMode of ['resolve', 'reject'] as const) {
    await t.test(`ordinary-requestStop-hanging-drain-bounded-timeout-late-${lateMode}`, async st => {
      const h = await createShutdownHarness(st, { mode: 'in-place', transport: 'none', useManualTimer: true });
      const [s1, s2] = [h.attachment.requestStop(), h.attachment.requestStop()];
      await boundedWait(h.drainEntered.promise, `S10-ord-drain:${lateMode}`);
      const s1Exp = expectPendingStop(s1, 'drain-timeout', `S10-ord-s1:${lateMode}`);
      const s2Exp = expectPendingStop(s2, 'drain-timeout', `S10-ord-s2:${lateMode}`);
      h.manualTimer!.triggerNext(`S10-ord-timeout:${lateMode}`);
      await Promise.all([s1Exp, s2Exp]);
      await assertHeldThenLateSettle(h, `S10-ord-${lateMode}`, lateMode);
    });
  }

  await t.test('custom-scheduler-microtask-race-after-drain-rejection-never-signs-clean', async st => {
    let fireTimeout!: () => void;
    const h = await createShutdownHarness(st, {
      mode: 'in-place', transport: 'none', blockDrain: false,
      scheduleTimeout(onTimeout) { fireTimeout = onTimeout; return () => {}; },
      onDrain: () => {
        const rejected = Promise.reject(new Error('DRAIN_REJECTED_BEFORE_MICROTASK_TIMER'));
        void rejected.catch(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => { fireTimeout(); }))));
        return rejected;
      },
    });
    await boundedWait(h.attachment.requestStop(), 'S10-microtask-race');
    assert.deepEqual([h.counts.clean, h.counts.close, h.errors.length, h.f!.readCleanColumn(), h.unhandled], [0, 1, 1, null, []]);
    assert.match(String(h.errors[0]), /DRAIN_REJECTED_BEFORE_MICROTASK_TIMER/);
    await h.f!.assertRestartRequired();
  });
});

test('S11: IPC message source-error and source-closed bypass blocked confirm queue across real adapter and memory transport', async t => {
  for (const lossKind of ['source-error', 'source-closed'] as const) {
    await t.test(`message-${lossKind}-during-blocked-drain`, async st => {
      await verifyBlockedDrainMessageLoss({
        st, mode: 'cross-platform', lossKind, queryId: `q-${lossKind}`,
        label: `S11-loss-revocation:${lossKind}`, emitLateDup: true,
      });
    });
  }

  await t.test('normal-success-control', async st => {
    await verifyNormalMemoryConfirm(st, 'cross-platform', 'S11-ok');
  });

  for (const directKind of ['disconnect', 'error'] as const) {
    await t.test(`direct-${directKind}-control`, async st => {
      const h = await createMemoryHarness(st);
      const { cAckP } = await enterBlockedMemoryDrain(
        h.ch, h.drainEntered.promise, `q-${directKind}`, `rq-${directKind}`, `rc-${directKind}`, `S11-dir:${directKind}`,
      );
      if (directKind === 'disconnect') { h.ch.connected = false; h.ch.emit('disconnect'); }
      else h.ch.emit('error', new Error('pipe-broken'));
      await tick();

      assert.deepEqual(
        [h.lc.phase(), h.lc.failureReason(), h.lc.sourceLostReason(), h.counts.clean, h.counts.close, h.isBarrierCurrent()],
        ['failed', 'source-lost', directKind === 'disconnect' ? 'source-closed' : 'ipc-error', 0, 0, true],
      );
      if (directKind === 'error') {
        assertDispatch(await boundedWait(cAckP, 'S11-dir-err-c'), LOSS_ACK);
        assert.equal(h.ch.ackCount(`rc-${directKind}`), 1);
      } else {
        assert.equal(h.ch.ackCount(`rc-${directKind}`), 0);
      }

      await releaseAndAwaitClose(h, `S11-dir:${directKind}`);
      assert.deepEqual([h.counts.clean, h.counts.close, h.errors.length, h.isCleanCommitted(), h.unhandled], [0, 1, 1, false, []]);
    });
  }

  await t.test('malformed-payloads-never-revoke-and-idle-invalid-ack', async st => {
    const h = await createMemoryHarness(st);
    for (const p of [
      { type: 'source-error', code: '   ', replyId: 'r-bad-1' },
      { type: 'source-error', replyId: 'r-bad-2' },
      { type: 'source-error', code: 'err', detail: 123, replyId: 'r-bad-3' },
      { type: 'unknown-type', replyId: 'r-bad-4' },
      { type: 'source-error', code: 'a'.repeat(200), replyId: 'r-bad-5' },
    ]) {
      assertDispatch(
        await h.ch.emitAndAwaitAck(p, p.replyId, `S11-bad-idle:${p.replyId}`),
        { accepted: false, failureReason: 'invalid-event', phase: 'running' },
      );
      assert.equal(h.ch.ackCount(p.replyId), 1);
    }
    assert.deepEqual([h.lc.isSourceLossLatched(), h.attachment.canRecordCleanExitForHostStop()], [false, true]);

    const { cAckP } = await enterBlockedMemoryDrain(h.ch, h.drainEntered.promise, 'q-mal', 'r-q-mal', 'r-c-mal', 'S11-mal');
    await emitMessagesAndTick(h.ch, [
      { type: 'source-error', code: '   ', replyId: 'r-bad-in-drain-1' },
      { type: 'source-error', code: 'ok', detail: 42, replyId: 'r-bad-in-drain-2' },
      null,
    ]);
    assert.deepEqual([h.lc.phase(), h.lc.isSourceLossLatched(), h.counts.close], ['draining', false, 0]);

    await finishCleanMemoryDrain(h, cAckP, 'S11-mal');
    assert.deepEqual(
      [h.counts.clean, h.counts.close, h.errors.length, h.isCleanCommitted(),
        h.ch.ackCount('r-bad-in-drain-1'), h.ch.ackCount('r-bad-in-drain-2'), h.unhandled],
      [1, 1, 0, true, 0, 0, []],
    );
  });

  await t.test('late-duplicate-and-post-replace-stale-generation', async st => {
    const h = await createMemoryHarness(st);
    const ch1 = h.ch;
    const preLoss = await ch1.emitAndAwaitAck({ type: 'source-error', code: 'transient-hwnd' }, 'r-pre-loss', 'S11-pre-loss');
    assertDispatch(preLoss, { accepted: false, phase: 'running', failureReason: 'source-lost' });
    assert.equal(ch1.ackCount('r-pre-loss'), 1);

    const ch2 = new MemoryShutdownIpcChannel();
    assert.deepEqual(
      [h.attachment.replaceSource(createIpcWindowsShutdownSource(ch2)), h.lc.sourceGeneration(),
        h.lc.isSourceLossLatched(), ch1.totalListenerCount()],
      [true, 2, false, 0],
    );

    await emitMessagesAndTick(ch1, [
      { type: 'source-error', code: 'stale-gen1', replyId: 'r-stale' },
      { type: 'source-closed', replyId: 'r-stale-2' },
    ]);
    assert.deepEqual([ch1.ackCount('r-stale'), ch1.ackCount('r-stale-2'), h.lc.isSourceLossLatched()], [0, 0, false]);

    const { cAckP: c2P } = await enterBlockedMemoryDrain(ch2, h.drainEntered.promise, 'q-gen2', 'r-q2', 'r-c2', 'S11-gen2');
    await finishCleanMemoryDrain(h, c2P, 'S11-gen2');

    await emitMessagesAndTick(ch2, [
      { type: 'confirm', queryId: 'q-gen2', replyId: 'r-late-c' },
      { type: 'source-closed', replyId: 'r-late-loss' },
    ]);
    assert.deepEqual([ch2.ackCount('r-q2'), ch2.ackCount('r-c2'), ch2.ackCount('r-late-c'), ch2.ackCount('r-late-loss')], [1, 1, 0, 0]);
    assert.deepEqual([h.counts.clean, h.counts.close, h.errors.length, h.isCleanCommitted(), h.unhandled], [1, 1, 0, true, []]);
  });

  await t.test('cancel-and-timeout-boundaries', async st => {
    const h = await createMemoryHarness(st, { useManualTimer: true, drainTimeoutMs: 40 });
    const q1 = await h.ch.emitAndAwaitAck({ type: 'query', queryId: 'q-can', endsSession: false }, 'r-q1', 'S11-can-q1');
    assertDispatch(q1, { accepted: true, phase: 'querying' });
    const can = await h.ch.emitAndAwaitAck({ type: 'cancel', queryId: 'q-can' }, 'r-can', 'S11-can');
    assertDispatch(can, { accepted: true, phase: 'running' });

    const { cAckP: cP } = await enterBlockedMemoryDrain(h.ch, h.drainEntered.promise, 'q-to', 'r-q2', 'r-c-to', 'S11-to');
    h.manualTimer!.triggerNext('S11-timeout');
    assertDispatch(await boundedWait(cP, 'S11-to-c'), TIMEOUT_ACK);
    assert.deepEqual([h.counts.clean, h.counts.close, h.isBarrierCurrent()], [0, 0, true]);

    h.ch.emit('message', { type: 'source-error', code: 'after-timeout', replyId: 'r-late-err' });
    await releaseAndAwaitClose(h, 'S11-to');
    assert.deepEqual(
      [h.ch.ackCount('r-c-to'), h.ch.ackCount('r-late-err'), h.counts.clean, h.counts.close, h.isCleanCommitted(), h.lc.failureReason()],
      [1, 0, 0, 1, false, 'drain-timeout'],
    );
  });

  await t.test('queued-cancel-then-message-source-error-preempts-clean-exit', async st => {
    await verifyBlockedDrainMessageLoss({
      st, mode: 'cross-platform', lossKind: 'source-error', queryId: 'q-pre',
      label: 'S11-queued-cancel-preemption', queuedCancelReplyId: 'r-can-queued',
    });
  });
});

test('S12: IPC message source-error and source-closed block real windows_reboot.clean persistence and same-boot readmission', inPlace, async t => {
  for (const lossKind of ['source-error', 'source-closed'] as const) {
    await t.test(`in-place-message-${lossKind}-blocks-windows-reboot-clean`, async st => {
      await verifyBlockedDrainMessageLoss({
        st, mode: 'in-place', lossKind, queryId: `q-ip-${lossKind}`, label: `S12-sqlite-revocation:${lossKind}`,
      });
    });
  }

  await t.test('in-place-normal-ipc-confirm-records-windows-reboot-clean', async st => {
    await verifyNormalMemoryConfirm(st, 'in-place', 'S12-ok');
  });
});

test(
  'S13: Linux rejects in-place Windows profile admission via the same production entry without writing clean exit',
  { skip: process.platform !== 'linux' && 'Linux-only in-place admission refusal control' },
  async t => {
    const f = createWindowsCutoverEnv(t);
    await assert.rejects(f.launchHost(), { code: 'HANDOVER_UNVERIFIED' });
    await assert.rejects(f.openDirectWindowsCutover(), { code: 'HANDOVER_UNVERIFIED' });
    const reader = new DatabaseSync(join(f.profile, 'handover-reboot.sqlite'), { readOnly: true });
    try {
      assert.equal(reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='windows_reboot'").get(), undefined);
      assert.equal(reader.prepare("SELECT 1 FROM sqlite_schema WHERE name='clean_exit'").get(), undefined);
    } finally {
      reader.close();
    }
    assert.equal(f.readCleanColumn(), null);
    assert.equal(isHostProfileAdopted(f.profile), false);
  },
);

test('S14: source loss arriving while recordCleanExit is in flight waits for publication to finish before closing Host', async () => {
  const ch = new MemoryShutdownIpcChannel();
  const recordEntered = Promise.withResolvers<void>();
  const releaseRecord = Promise.withResolvers<void>();
  const closeDone = Promise.withResolvers<void>();
  const events: string[] = [];
  const errors: unknown[] = [];

  const attachment = attachHostWindowsShutdown({
    source: createIpcWindowsShutdownSource(ch),
    isBarrierCurrent: () => true,
    async drainHost() {
      events.push('drain');
    },
    async recordCleanExit(guard) {
      events.push('record-enter');
      recordEntered.resolve();
      await releaseRecord.promise;
      try {
        guard.assertCanPublish();
        events.push('record-commit');
      } catch (error) {
        events.push('record-aborted');
        throw error;
      }
    },
    closeHost() {
      events.push('close');
      closeDone.resolve();
    },
    onError(error) {
      errors.push(error);
    },
  });

  const q = await ch.emitAndAwaitAck({ type: 'query', queryId: 'q-pub', endsSession: false }, 'r-q-pub', 'S14-q');
  assert.equal(q.phase, 'querying');
  const confirmAckP = ch.waitAck('r-c-pub');
  ch.emit('message', { type: 'confirm', queryId: 'q-pub', replyId: 'r-c-pub' });
  await boundedWait(recordEntered.promise, 'S14-record-enter');

  const loss = await ch.emitAndAwaitAck({ type: 'source-closed' }, 'r-loss-pub', 'S14-loss');
  assert.equal(loss.phase, 'failed');
  await tick();
  assert.equal(events.includes('close'), false);

  releaseRecord.resolve();
  const confirmRes = await boundedWait(confirmAckP, 'S14-confirm');
  assert.equal(confirmRes.cleanExitRecorded, false);
  assert.equal(confirmRes.phase, 'failed');
  await boundedWait(closeDone.promise, 'S14-close');

  assert.deepEqual(events, ['drain', 'record-enter', 'record-aborted', 'close']);
  assert.equal(errors.length, 1);
  attachment.dispose();
});

test('S15: overlapping requestStop waits for in-flight recordCleanExit to settle before closing Host', async () => {
  const ch = new MemoryShutdownIpcChannel();
  const recordEntered = Promise.withResolvers<void>();
  const releaseRecord = Promise.withResolvers<void>();
  const closeDone = Promise.withResolvers<void>();
  const events: string[] = [];

  const attachment = attachHostWindowsShutdown({
    source: createIpcWindowsShutdownSource(ch),
    isBarrierCurrent: () => true,
    async drainHost() {
      events.push('drain');
    },
    async recordCleanExit(guard) {
      events.push('record-enter');
      recordEntered.resolve();
      await releaseRecord.promise;
      try {
        guard.assertCanPublish();
      } catch (error) {
        events.push('record-aborted');
        throw error;
      }
    },
    closeHost() {
      events.push('close');
      closeDone.resolve();
    },
    onError() {},
  });

  await ch.emitAndAwaitAck({ type: 'query', queryId: 'q-stop-race', endsSession: false }, 'r-q-sr', 'S15-q');
  const confirmAckP = ch.waitAck('r-c-sr');
  ch.emit('message', { type: 'confirm', queryId: 'q-stop-race', replyId: 'r-c-sr' });
  await boundedWait(recordEntered.promise, 'S15-record-enter');

  const stopP = attachment.requestStop();
  await ch.emitAndAwaitAck({ type: 'source-closed' }, 'r-loss-sr', 'S15-loss');
  await assert.rejects(() => stopP, /WINDOWS_SHUTDOWN_DRAIN_PENDING/);
  await tick();
  assert.equal(events.includes('close'), false);

  releaseRecord.resolve();
  await boundedWait(confirmAckP, 'S15-confirm');
  await boundedWait(closeDone.promise, 'S15-close');
  assert.deepEqual(events, ['drain', 'record-enter', 'record-aborted', 'close']);
  attachment.dispose();
});

test('S16: async write EPIPE completing after detach routes through send callback to onAckError without altering settled shutdown state', async t => {
  const unhandled = trackUnhandled(t);
  class AsyncFailingIpcChannel extends EventEmitter implements WindowsShutdownIpcChannel {
    connected = true;
    throwSync = false;
    readonly pendingCompletions: Array<() => void> = [];
    send(_message: unknown, callback?: (error: Error | null) => void): boolean {
      if (!this.connected) return false;
      const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' });
      if (this.throwSync) throw err;
      this.pendingCompletions.push(() => {
        if (typeof callback === 'function') callback(err);
        else this.emit('error', err);
      });
      return true;
    }
  }

  const ch = new AsyncFailingIpcChannel();
  const ackErrors: unknown[] = [];
  const controllerErrors: unknown[] = [];
  const closeDone = Promise.withResolvers<void>();
  let cleanRecorded = 0;

  const attachment = attachHostWindowsShutdown({
    source: createIpcWindowsShutdownSource(ch, { onAckError: error => { ackErrors.push(error); } }),
    isBarrierCurrent: () => true,
    async drainHost() {},
    async recordCleanExit(guard) {
      guard.assertCanPublish();
      cleanRecorded++;
    },
    closeHost() {
      closeDone.resolve();
    },
    onError(error) {
      controllerErrors.push(error);
    },
  });

  ch.emit('message', { type: 'query', queryId: 'q-epipe', endsSession: false, replyId: 'r-q-epipe' });
  for (let i = 0; i < 50 && ch.pendingCompletions.length < 1; i++) await tick();
  assert.equal(ch.pendingCompletions.length, 1);

  ch.emit('message', { type: 'confirm', queryId: 'q-epipe', replyId: 'r-c-epipe' });
  await boundedWait(closeDone.promise, 'S16-close');
  for (let i = 0; i < 50 && ch.pendingCompletions.length < 2; i++) await tick();
  assert.equal(ch.listenerCount('error'), 0);
  assert.equal(ch.pendingCompletions.length, 2);

  while (ch.pendingCompletions.length > 0) ch.pendingCompletions.shift()!();
  await tick();

  assert.equal(ackErrors.length, 2);
  assert.equal((ackErrors[0] as NodeJS.ErrnoException).code, 'EPIPE');
  assert.equal((ackErrors[1] as NodeJS.ErrnoException).code, 'EPIPE');
  assert.equal(controllerErrors.length, 0);
  assert.equal(cleanRecorded, 1);
  assert.equal(attachment.coordinator.lifecycle.phase(), 'drained');
  assert.equal(attachment.coordinator.lifecycle.failureReason(), null);
  assert.deepEqual(unhandled, []);

  const syncCh = new AsyncFailingIpcChannel();
  syncCh.throwSync = true;
  const syncErrors: unknown[] = [];
  const syncSource = createIpcWindowsShutdownSource(syncCh, { onAckError: error => { syncErrors.push(error); } });
  const detachSync = syncSource.subscribe(async () => ({
    accepted: true,
    phase: 'querying',
    allowShutdown: true,
    blockReasonRequired: true,
    cleanExitRecorded: false,
    failureReason: null,
  }));
  syncCh.emit('message', { type: 'query', queryId: 'q-sync', endsSession: false, replyId: 'r-sync' });
  for (let i = 0; i < 50 && syncErrors.length < 1; i++) await tick();
  detachSync();
  assert.equal(syncErrors.length, 1);
  assert.equal((syncErrors[0] as NodeJS.ErrnoException).code, 'EPIPE');
  assert.deepEqual(unhandled, []);
});
