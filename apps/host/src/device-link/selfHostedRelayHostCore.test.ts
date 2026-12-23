import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, afterEach, beforeEach, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createRelaySigningKey, issueRelayDeviceCert } from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import {
  createDeviceCredential,
  initializeRelay,
  startRelayServer,
  type RelayServerHandle,
} from '../../../../packages/device-link-relay/src/index.ts';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { readRelayHandover, writeRelayHandover, type RelayHandoverProof } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import { createRelayHostRunner } from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import { createRequestDocumentRegistry } from '../assembly/request-document.js';
import { assembleHostRelayHost } from '../assembly/self-hosted-relay-host.js';
import {
  createHostRelayHost,
  RelayHostNotInitialized,
  relayHandoverFile,
  relayHostDataDir,
  relayHostLockFile,
  type HostRelayHandBackResult,
  type HostRelayHostAdmission,
  type HostRelayTakeOverResult,
} from './selfHostedRelayHostCore.js';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHILD = path.join(HOST_ROOT, 'src/test-support/self-hosted-relay-host-child.ts');
const HOST_CHILD = path.join(HOST_ROOT, 'src/test-support/self-hosted-relay-host-takeover-child.ts');
const FAKE_CHILD = path.join(HOST_ROOT, 'src/test-support/self-hosted-relay-fake-stand-in.ts');

const profiles: string[] = [];

async function profile() {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-runner-'));
  profiles.push(profileDir);
  return profileDir;
}

const REMOVE_ATTEMPTS = 5;
const REMOVE_RETRY_MS = 200;
const lockHandles = new Map<Database.Database, string>();

function openLockDatabase(file: string) {
  const handle = new Database(file, { timeout: 0 });
  lockHandles.set(handle, file);
  return handle;
}

function lockLabel(file: string) {
  const profileDir = profiles.find(dir => file.startsWith(dir + path.sep));
  return profileDir ? `${path.basename(profileDir)}/${path.relative(profileDir, file).split(path.sep).slice(1).join('/')}` : path.basename(file);
}

function exitLockHolders(within?: string) {
  const exited: string[] = [];
  for (const [handle, file] of lockHandles) {
    if (within && !file.startsWith(within + path.sep)) continue;
    lockHandles.delete(handle);
    if (!handle.open) continue;
    if (handle.inTransaction) handle.exec('ROLLBACK');
    handle.close();
    exited.push(lockLabel(file));
  }
  if (exited.length) diag(`closed locks the tests kept on purpose: ${exited.join(', ')}`);
  return exited;
}

function profileLocks(profileDir: string) {
  const owners = path.join(profileDir, 'owners');
  if (!fs.existsSync(owners)) return [];
  return fs.readdirSync(owners).map(owner => path.join(owners, owner, 'device-link-relay', 'host-runner.lock.db'))
    .filter(file => fs.existsSync(file))
    .map(file => `${lockLabel(file)}=${lockAvailable(file) ? 'free' : 'held'}`);
}

async function removeProfile(profileDir: string, rm = fs.promises.rm) {
  const name = path.basename(profileDir);
  if (diagnose) diag(`remove ${name}: ${profileLocks(profileDir).join(', ') || 'no lock files'}`);
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(profileDir, { recursive: true, force: true });
      diag(`removed ${name} on attempt ${attempt}`);
      return attempt;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      diag(`remove ${name} attempt ${attempt} failed ${code ?? 'without a code'}`);
      if (process.platform !== 'win32' || (code !== 'EBUSY' && code !== 'EPERM') || attempt >= REMOVE_ATTEMPTS) {
        throw new Error(`could not remove relay test profile ${name} after ${attempt} attempt(s): ${code ?? String(error)}`, { cause: error });
      }
      // real-wait: Windows releases a file a moment after its last handle closes, so one bounded whole-tree retry follows
      await delay(REMOVE_RETRY_MS);
    }
  }
}

async function stopped(label: string, host: { stop(): Promise<string> }) {
  diag(`stop ${label}`);
  const result = await host.stop();
  diag(`stop ${label} -> ${result}`);
  return result;
}

async function setUpRelay(profileDir: string, owner: string) {
  const ownerKey = createRelaySigningKey(crypto);
  const relayId = randomUUID();
  await initializeRelay({
    dataDir: relayHostDataDir(profileDir, owner), name: 'Synthetic relay', ownerUserId: 'user-synthetic',
    ownerDeviceId: 'synthetic-desktop', ownerDeviceName: 'Synthetic Mac', ownerCredentialHash: createDeviceCredential().credentialHash,
    relayId, ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(crypto, ownerKey.seed, { relayId, deviceId: 'synthetic-desktop', publicKey: ownerKey.publicKey,
      role: 'owner', issuedAt: 1 }),
  });
  return relayId;
}

const RELAY_FETCH_MS = 30_000;
const STAND_IN_WAIT_MS = 30_000;
const STAND_IN_CLOSE_MS = 5_000;
const STUCK_MS = 120_000;
const diagnose = process.platform === 'win32';
const liveStandIns = new Map<ChildProcessWithoutNullStreams, { label: string; exit: string | null }>();
let watchdog: NodeJS.Timeout | undefined;

function diag(line: string) {
  if (diagnose) process.stderr.write(`[relay-diag ${new Date().toISOString()} up=${Math.round(process.uptime() * 1000)}ms] ${line}\n`);
}

function standInSummary() {
  return [...liveStandIns].map(([child, entry]) => `${entry.label} pid=${child.pid} exit=${entry.exit ?? 'none'}`
    + ` stdout=${child.stdout.destroyed ? 'gone' : 'open'} stderr=${child.stderr.destroyed ? 'gone' : 'open'}`).join('; ') || 'none';
}

function phase(name: string) {
  diag(name);
  clearTimeout(watchdog);
  // real-wait: bounds a stuck file on Windows CI so it fails with its phase instead of hanging the shard
  watchdog = setTimeout(() => {
    process.stderr.write(`[relay-diag] stuck ${STUCK_MS} ms after "${name}"; resources ${process.getActiveResourcesInfo().join(',')};`
      + ` stand-ins ${standInSummary()}\n`);
    for (const child of liveStandIns.keys()) child.kill('SIGKILL');
    process.exit(1);
  }, STUCK_MS);
  watchdog.unref();
}

diag('module loaded');
beforeEach(t => phase(`start ${t.name}`));
afterEach(t => phase(`end ${t.name}`));
after(async () => {
  exitLockHolders();
  const failures: unknown[] = [];
  for (const profileDir of [...profiles]) await removeProfile(profileDir).catch(error => failures.push(error));
  profiles.length = 0;
  if (failures.length) throw new AggregateError(failures, `${failures.length} relay test profile(s) could not be removed`);
});
after(() => phase(`file done; resources ${process.getActiveResourcesInfo().join(',')}; stand-ins ${standInSummary()}`));

async function relayInfo(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/device-link/relay/info`, { signal: AbortSignal.timeout(RELAY_FETCH_MS) });
  assert.equal(response.status, 200);
  return response.json() as Promise<{ relayId: string; name: string }>;
}

async function refused(port: number) {
  const error = await fetch(`http://127.0.0.1:${port}/api/device-link/relay/info`, { signal: AbortSignal.timeout(RELAY_FETCH_MS) })
    .then(() => null, (failure: Error) => failure);
  assert.ok(error, 'the relay still answered');
  assert.notEqual(error.name, 'TimeoutError', `the relay neither answered nor refused within ${RELAY_FETCH_MS} ms`);
}

const LAUNCH_EVENTS = new Set(['running', 'start']);

type StandInEvent = Record<string, unknown>;

function eventFamily(name: string) {
  return LAUNCH_EVENTS.has(name) ? 'launch' : name;
}

function describeEvent(event: StandInEvent) {
  return typeof event.status === 'string' ? `${String(event.event)}/${event.status}` : String(event.event);
}

function standIn(t: TestContext, script: string, args: string[]) {
  const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { cwd: HOST_ROOT }) as ChildProcessWithoutNullStreams;
  const events: StandInEvent[] = [];
  const unread: StandInEvent[] = [];
  const waiters: Array<{ event: string; resolve: (value: StandInEvent) => void; reject: (error: Error) => void;
    timer: NodeJS.Timeout }> = [];
  let ended: string | null = null;
  let gone = false;
  let closed = false;
  let stderrBytes = 0;
  const lines = readline.createInterface({ input: child.stdout });
  const entry = { label: `${path.basename(script)}${args[2] ? ' ' + args[2] : args[0] ? ' ' + args[0] : ''}`, exit: null as string | null };
  liveStandIns.set(child, entry);
  diag(`stand-in ${entry.label} spawned pid=${child.pid}`);

  const failAll = (reason: string) => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`${reason} before ${waiter.event}`));
    }
  };
  const finish = (reason: string) => {
    if (ended) return;
    ended = reason;
    lines.close();
    failAll(reason);
  };
  const onStderr = (chunk: Buffer) => { stderrBytes += chunk.length; };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    gone = true;
    entry.exit = String(code ?? signal);
    diag(`stand-in ${entry.label} pid=${child.pid} exited ${entry.exit}`);
  };
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    gone = true;
    closed = true;
    liveStandIns.delete(child);
    diag(`stand-in ${entry.label} pid=${child.pid} closed`);
    finish(`stand-in exited (${code ?? signal}, ${stderrBytes} bytes of stderr)`);
  };
  const onError = (error: Error) => {
    gone = true;
    finish(`stand-in failed to start (${(error as NodeJS.ErrnoException).code ?? error.name})`);
  };
  child.stderr.on('data', onStderr);
  child.once('exit', onExit);
  child.once('close', onClose);
  child.once('error', onError);

  const deliver = (event: StandInEvent) => {
    const index = waiters.findIndex(waiter => eventFamily(waiter.event) === eventFamily(String(event.event)));
    if (index < 0) {
      unread.push(event);
      return;
    }
    const [waiter] = waiters.splice(index, 1);
    clearTimeout(waiter!.timer);
    if (waiter!.event === event.event) waiter!.resolve(event);
    else waiter!.reject(new Error(`expected ${waiter!.event} but the stand-in answered ${describeEvent(event)}`));
  };
  lines.on('line', line => {
    let event: StandInEvent;
    try {
      event = JSON.parse(line) as StandInEvent;
    } catch {
      finish(`stand-in wrote an unreadable line (${line.length} chars)`);
      void stop();
      return;
    }
    events.push(event);
    deliver(event);
  });

  async function stop() {
    if (!gone && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    if (!closed) {
      const bound = new AbortController();
      const settled = await Promise.race([
        once(child, 'close').then(() => true),
        // real-wait: a Windows grandchild can keep the stand-in pipes open after the stand-in itself exited
        delay(STAND_IN_CLOSE_MS, false, { signal: bound.signal }).catch(() => false),
      ]);
      bound.abort();
      if (!settled) {
        diag(`stand-in ${entry.label} pid=${child.pid} pipes still open ${STAND_IN_CLOSE_MS} ms after exit; releasing them`);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        liveStandIns.delete(child);
        finish(`stand-in exited (${entry.exit}, pipes held open)`);
      }
    }
    child.stderr.off('data', onStderr);
    child.off('exit', onExit);
    child.off('close', onClose);
    child.off('error', onError);
    lines.close();
  }
  t.after(stop);

  const next = (event: string, options: { timeoutMs?: number } = {}) => {
    const index = unread.findIndex(item => eventFamily(String(item.event)) === eventFamily(event));
    if (index >= 0) {
      const [seen] = unread.splice(index, 1);
      return seen!.event === event ? Promise.resolve(seen!)
        : Promise.reject(new Error(`expected ${event} but the stand-in answered ${describeEvent(seen!)}`));
    }
    if (ended) return Promise.reject(new Error(`${ended} before ${event}`));
    return new Promise<StandInEvent>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? STAND_IN_WAIT_MS;
      const timer = setTimeout(() => {
        const at = waiters.findIndex(waiter => waiter.timer === timer);
        if (at >= 0) waiters.splice(at, 1);
        reject(new Error(`stand-in sent no ${event} within ${timeoutMs} ms`));
        void stop();
      }, timeoutMs);
      waiters.push({ event, resolve, reject, timer });
    });
  };
  return {
    child,
    events,
    next,
    send: (line: string) => child.stdin.write(line + '\n'),
    kill: stop,
  };
}

function desktop(t: TestContext, profileDir: string, owner: string, mode = 'normal') {
  return standIn(t, CHILD, [profileDir, owner, mode]);
}

async function until(check: () => boolean, what: string) {
  const deadline = performance.now() + RELAY_FETCH_MS;
  while (!check()) {
    if (performance.now() > deadline) assert.fail(`${what} did not happen within ${RELAY_FETCH_MS} ms`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function windows(owner: string) {
  const state = { owner: { dataOwnerId: owner, ownerGeneration: 1 } as HostIpcOwnerStamp, boundary: false, hold: 1, held: false };
  const registry = createRequestDocumentRegistry();
  const admission: HostRelayHostAdmission = {
    readOwnerStamp: () => state.owner,
    isOwnerBoundaryPending: () => state.boundary,
    profileHoldGeneration: () => state.hold,
    isHeldForDesktop: () => state.held,
    captureDocument: ctx => registry.capture(ctx, () => state.owner, { assertCurrent() {} }),
  };
  function open(name = 'relay-window') {
    const lifetime = new AbortController();
    const registration = { connection: Symbol(name), document: name, owner: { ...state.owner }, signal: lifetime.signal };
    let authorized = true;
    const request = () => {
      const replyChecks: Array<() => boolean> = [];
      const finished: Array<() => void> = [];
      const ctx = {
        caller: 'local', callerDocument: name, owner: { ...registration.owner }, signal: new AbortController().signal,
        assertCallerAuthorized() { if (!authorized) throw Object.assign(new Error('caller revoked'), { code: 'PERMISSION_DENIED' }); },
        registerReplyCheck(check: () => boolean) { replyChecks.push(check); },
        onReplyFinished(release: () => void) { finished.push(release); },
      } as unknown as HostIpcHandlerContext;
      registry.bindAuthenticatedRequest(ctx, registration);
      const replyWritten = () => {
        const written = replyChecks.every(check => check());
        finished.splice(0).forEach(release => release());
        return written;
      };
      return { ctx, replyWritten };
    };
    return { request, registration, close: () => lifetime.abort(), revoke: () => { authorized = false; } };
  }
  return { state, admission, open };
}

type Retirement = { handoverId: string; reason: string; returned: HostRelayHandBackResult };

function retirements() {
  const seen: Retirement[] = [];
  const waiters: Array<(event: Retirement) => void> = [];
  return {
    onRetired(event: Retirement) {
      const waiter = waiters.shift();
      if (waiter) waiter(event);
      else seen.push(event);
    },
    next: () => seen.length ? Promise.resolve(seen.shift()!) : new Promise<Retirement>(resolve => waiters.push(resolve)),
  };
}

function handoverPhase(profileDir: string, owner: string) {
  const read = readRelayHandover(relayHandoverFile(profileDir, owner));
  return read.status === 'record' ? `${read.record.phase}:${read.record.handoverId}` : read.status;
}

function lockAvailable(file: string) {
  const probe = createSqliteExclusiveFileLock(file, openLockDatabase);
  const free = probe.tryAcquire();
  probe.release();
  return free;
}

test('Host stays out while Desktop runs the relay and takes over only after Desktop confirms its stop', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-a';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner);
  const { port: deskPort } = await desk.next('running') as { port: number };
  assert.equal((await relayInfo(deskPort)).relayId, relayId);

  const host = assembleHostRelayHost({ profileDir, owner });
  t.after(() => stopped(owner, host));
  assert.deepEqual(await host.start({ port: 0 }), { status: 'busy' });
  assert.deepEqual(host.state(), { status: 'idle', held: false });
  assert.equal(host.holdsLock(), false);
  assert.equal(host.server(), null);
  assert.equal((await relayInfo(deskPort)).relayId, relayId);

  desk.send('stop');
  assert.deepEqual(await desk.next('stopped'), { event: 'stopped', result: 'stopped', holdsLock: false });
  await refused(deskPort);

  const started = await host.start({ port: 0 });
  assert.equal(started.status, 'running');
  const hostPort = host.server()!.port;
  assert.equal((await relayInfo(hostPort)).relayId, relayId);
  assert.equal(host.holdsLock(), true);

  const second = desktop(t, profileDir, owner);
  assert.deepEqual(await second.next('start'), { event: 'start', status: 'busy' });
  assert.equal((await relayInfo(hostPort)).relayId, relayId);

  assert.equal(await host.stop(), 'stopped');
  assert.equal(host.holdsLock(), false);
  await refused(hostPort);
  assert.equal(lockAvailable(host.lockFile), true);
});

test('an unconfirmed Desktop stop keeps Host out until the Desktop process has exited', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-b';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner, 'hang-close');
  const { port: deskPort } = await desk.next('running') as { port: number };
  desk.send('stop');
  await desk.next('stopping');
  const host = assembleHostRelayHost({ profileDir, owner });
  t.after(() => stopped(owner, host));
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(await host.start({ port: 0 }), { status: 'busy' });
    assert.equal((await relayInfo(deskPort)).relayId, relayId);
  }
  assert.equal(desk.events.some(event => event.event === 'stopped'), false);
  await desk.kill();
  await refused(deskPort);
  assert.equal((await host.start({ port: 0 })).status, 'running');
  assert.equal((await relayInfo(host.server()!.port)).relayId, relayId);
});

function gated(profileDir: string, owner: string, overrides: { closeFails?: boolean; admission?: HostRelayHostAdmission } = {}) {
  const launches: Array<{ release: () => void; server?: RelayServerHandle }> = [];
  const servers: RelayServerHandle[] = [];
  let gate = false;
  let closeGate: PromiseWithResolvers<void> | null = null;
  let closeFails = overrides.closeFails === true;
  let launchFails = false;
  const host = createHostRelayHost<RelayServerHandle>({
    profileDir,
    owner,
    admission: overrides.admission,
    lock(file) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      return createSqliteExclusiveFileLock(file, openLockDatabase);
    },
    isInitialized: dataDir => fs.existsSync(path.join(dataDir, 'relay-state.json')),
    async startServer(options) {
      const entry: { release: () => void; server?: RelayServerHandle } = { release: () => {} };
      launches.push(entry);
      if (gate) await new Promise<void>(resolve => { entry.release = resolve; });
      if (launchFails) throw Object.assign(new Error('synthetic launch failure'), { code: 'EADDRINUSE' });
      const server = await startRelayServer(options);
      servers.push(server);
      entry.server = server;
      return {
        get relayId() { return server.relayId; },
        get localUrl() { return server.localUrl; },
        get port() { return server.port; },
        updateTls: tls => server.updateTls(tls),
        async close(closeOptions) {
          if (closeGate) await closeGate.promise;
          if (closeFails) throw new Error('close was not confirmed');
          await server.close(closeOptions);
        },
      };
    },
  });
  return {
    host,
    launches,
    servers,
    gate(value: boolean) { gate = value; },
    failCloses(value: boolean) { closeFails = value; },
    failLaunches(value: boolean) { launchFails = value; },
    holdClose() { closeGate = Promise.withResolvers<void>(); return closeGate; },
    async closeAll() { await Promise.all(servers.map(server => server.close().catch(() => {}))); },
  };
}

test('a start that finishes after a stop is closed and never becomes the running relay', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-c';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner);
  t.after(() => g.closeAll());
  g.gate(true);
  const starting = g.host.start({ port: 0 });
  while (g.launches.length === 0) await new Promise(resolve => setImmediate(resolve));
  assert.equal(g.host.state().status, 'starting');
  const stopping = g.host.stop();
  g.launches[0]!.release();
  assert.deepEqual(await starting, { status: 'superseded' });
  assert.equal(await stopping, 'idle');
  await refused(g.servers[0]!.port);
  assert.deepEqual(g.host.state(), { status: 'idle', held: false });
  assert.equal(g.host.holdsLock(), false);

  const other = assembleHostRelayHost({ profileDir, owner });
  t.after(() => stopped(`${owner} other`, other));
  assert.equal((await other.start({ port: 0 })).status, 'running');
  assert.equal((await relayInfo(other.server()!.port)).relayId, relayId);
});

test('a late start never replaces the newer start that superseded it', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-d';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner);
  t.after(() => g.closeAll());
  t.after(() => stopped(`${owner} gated`, g.host));
  const port = await freePort();
  g.gate(true);
  const first = g.host.start({ port });
  let second!: ReturnType<typeof g.host.start>;
  try {
    await until(() => g.launches.length === 1, 'the first launch');
    second = g.host.start({ port });
    g.launches[0]!.release();
    assert.deepEqual(await first, { status: 'superseded' });
    assert.equal(g.servers.length, 1);
    assert.equal(g.servers[0]!.port, port);
    await until(() => g.launches.length === 2, 'the newer launch');
    await refused(port);
  } finally {
    g.gate(false);
    for (const launch of g.launches) launch.release();
  }
  const next = await second;
  assert.equal(next.status, 'running');
  assert.equal(g.launches.length, 2);
  assert.equal(g.servers.length, 2);
  assert.notEqual(g.servers[1], g.servers[0]);
  assert.equal(g.servers[1]!.port, port);
  assert.equal(g.host.server()!.port, port);
  assert.equal((await relayInfo(port)).relayId, relayId);
  assert.equal(g.host.state().status, 'running');
  assert.equal(g.host.holdsLock(), true);
});

test('a repeated stop returns at once but the lock is released only when the close is confirmed', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-e';
  await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner);
  t.after(() => g.closeAll());
  assert.equal((await g.host.start({ port: 0 })).status, 'running');
  const closing = g.holdClose();
  const first = g.host.stop();
  assert.equal(await g.host.stop(), 'idle');
  const other = assembleHostRelayHost({ profileDir, owner });
  t.after(() => stopped(`${owner} other`, other));
  assert.deepEqual(await other.start({ port: 0 }), { status: 'busy' });
  assert.equal(g.host.holdsLock(), true);
  closing.resolve();
  assert.equal(await first, 'stopped');
  assert.equal(g.host.holdsLock(), false);
  assert.equal((await other.start({ port: 0 })).status, 'running');
});

test('a stop that is never confirmed keeps the relay data locked and refuses every later start', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-f';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner, { closeFails: true });
  t.after(() => g.closeAll());
  assert.equal((await g.host.start({ port: 0 })).status, 'running');
  const port = g.host.server()!.port;
  assert.equal(await g.host.stop(), 'unconfirmed');
  assert.deepEqual(g.host.state(), { status: 'stop-unconfirmed' });
  assert.equal(g.host.holdsLock(), true);
  assert.equal((await relayInfo(port)).relayId, relayId);
  assert.deepEqual(await g.host.start({ port: 0 }), { status: 'stop-unconfirmed' });
  const other = assembleHostRelayHost({ profileDir, owner });
  assert.deepEqual(await other.start({ port: 0 }), { status: 'busy' });
  assert.equal(g.launches.length, 1);
});

test('Host never sets up a relay itself: a missing data directory fails without writing relay data', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-g';
  const host = assembleHostRelayHost({ profileDir, owner });
  const result = await host.start({ port: 0 });
  assert.equal(result.status, 'failed');
  assert.ok(result.status === 'failed' && result.error instanceof RelayHostNotInitialized);
  assert.equal(host.holdsLock(), false);
  assert.equal(fs.existsSync(host.dataDir), false);
  assert.equal(host.lockFile, relayHostLockFile(profileDir, owner));
  assert.deepEqual(fs.readdirSync(path.dirname(host.lockFile)), ['host-runner.lock.db']);
  assert.equal(lockAvailable(host.lockFile), true);
  assert.throws(() => assembleHostRelayHost({ profileDir, owner: '' }));
});

test('the shared runner itself closes a late server even when a launch skips its own check', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-h';
  const relayId = await setUpRelay(profileDir, owner);
  const lockFile = relayHostLockFile(profileDir, owner);
  const runner = createRelayHostRunner<RelayServerHandle>({
    lock: () => createSqliteExclusiveFileLock(lockFile, openLockDatabase),
  });
  const started: RelayServerHandle[] = [];
  t.after(() => Promise.all(started.map(server => server.close().catch(() => {}))));
  const port = await freePort();
  const release = Promise.withResolvers<void>();
  const late = runner.start('first', async () => {
    await release.promise;
    const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port });
    started.push(server);
    return server;
  });
  const bind = Promise.withResolvers<void>();
  let waiting = false;
  let successor!: ReturnType<typeof runner.start>;
  try {
    await until(() => runner.state().status === 'starting', 'the late launch');
    successor = runner.start('second', async () => {
      waiting = true;
      await bind.promise;
      const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port });
      started.push(server);
      return server;
    });
    release.resolve();
    assert.deepEqual(await late, { status: 'superseded' });
    assert.equal(started.length, 1);
    assert.equal(started[0]!.port, port);
    await until(() => waiting, 'the successor launch');
    await refused(port);
  } finally {
    release.resolve();
    bind.resolve();
  }
  const next = await successor;
  assert.equal(next.status, 'running');
  assert.equal(started.length, 2);
  assert.equal(started[1]!.port, port);
  assert.equal(runner.server(), started[1]);
  assert.equal(runner.state().status, 'running');
  assert.equal(lockAvailable(lockFile), false);
  assert.equal((await relayInfo(port)).relayId, relayId);
  assert.equal(await runner.stop(), 'stopped');
  assert.equal(lockAvailable(lockFile), true);
});

for (const action of ['stop','replace'] as const) {
  test('keeps the writer while a superseded late launch cannot confirm close: ' + action, { timeout: 15000 }, async t => {
    const profileDir = await profile();
    const owner = 'synthetic-owner-late-' + action;
    const relayId = await setUpRelay(profileDir, owner);
    const g = gated(profileDir, owner, { closeFails: true });
    const other = assembleHostRelayHost({ profileDir, owner });
    t.after(async () => { await stopped(`${owner} other`, other); await g.closeAll(); });
    g.gate(true);
    const starting = g.host.start({port:0});
    while (!g.launches.length) await new Promise(resolve => setImmediate(resolve));
    g.gate(false);
    const next = action === 'stop' ? g.host.stop() : g.host.start({port:0});
    g.launches[0]!.release();
    const initial = await starting;
    const status = await next;
    const original = g.servers[0]!;
    const oldLive = (await relayInfo(original.port)).relayId === relayId;
    const held = g.host.holdsLock();
    const competitor = await other.start({port:0});
    const ports = [...g.servers, ...(other.server() ? [other.server()!] : [])].map(s => s.port);
    const count = (await Promise.all(ports.map(async p => (await relayInfo(p)).relayId === relayId))).filter(Boolean).length;
    t.diagnostic(JSON.stringify({action, initial:initial.status, oldLive, held, status:typeof status === 'string' ? status : status.status, state:g.host.state().status, competitor:competitor.status, distinctPorts:new Set(ports).size, liveSameRelay:count}));
    assert.equal(count, 1);
    assert.equal(held, true);
    assert.equal(competitor.status, 'busy');
    assert.equal(g.host.state().status, 'stop-unconfirmed');
  });
}

test('across processes a late Desktop start that cannot confirm its close keeps Host out and leaves one live relay', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-late-process';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner, 'late-close-fails');
  const late = await desk.next('late') as { port: number };
  assert.deepEqual({ ...late, port: undefined }, { event: 'late', port: undefined, start: 'stop-unconfirmed', stop: 'unconfirmed',
    state: 'stop-unconfirmed', holdsLock: true, drained: 'unconfirmed' });
  assert.equal((await relayInfo(late.port)).relayId, relayId);
  const host = assembleHostRelayHost({ profileDir, owner });
  t.after(() => stopped(owner, host));
  for (let attempt = 0; attempt < 3; attempt++) assert.deepEqual(await host.start({ port: 0 }), { status: 'busy' });
  assert.equal(host.server(), null);
  assert.equal(lockAvailable(host.lockFile), false);
  await desk.kill();
  await refused(late.port);
  assert.equal((await host.start({ port: 0 })).status, 'running');
  assert.equal((await relayInfo(host.server()!.port)).relayId, relayId);
});

test('Desktop hands the relay to Host through a durable record and the original window, and gets it back only from the same handover', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-handover';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner);
  const { port: deskPort } = await desk.next('running') as { port: number };
  const gate = windows(owner);
  const host = assembleHostRelayHost({ profileDir, owner, admission: gate.admission });
  t.after(() => stopped(owner, host));
  const window = gate.open();
  const forged: RelayHandoverProof = { status: 'released', handoverId: 'forged', owner, lockFile: host.lockFile, releasedAt: 1 };
  assert.deepEqual(await host.takeOver(window.request().ctx, null, { port: 0 }), { status: 'not-released' });
  assert.deepEqual(await host.takeOver(window.request().ctx, forged, { port: 0 }), { status: 'busy' });
  assert.equal((await relayInfo(deskPort)).relayId, relayId);
  assert.equal(handoverPhase(profileDir, owner), 'none');

  desk.send('handover');
  const handed = await desk.next('handed-over') as { result: string; proof: RelayHandoverProof; handoverId: string; holdsLock: boolean };
  assert.equal(handed.result, 'released');
  assert.equal(handed.proof.handoverId, handed.handoverId);
  assert.equal(handed.proof.owner, owner);
  assert.equal(handed.holdsLock, false);
  assert.equal(handoverPhase(profileDir, owner), `released:${handed.handoverId}`);
  await refused(deskPort);
  desk.send('start');
  assert.deepEqual(await desk.next('start'), { event: 'start', status: 'held' });

  assert.deepEqual(await host.takeOver(window.request().ctx, forged, { port: 0 }), { status: 'not-released' });
  assert.deepEqual(await host.takeOver(window.request().ctx, { ...handed.proof, owner: 'synthetic-someone-else' }, { port: 0 }),
    { status: 'not-released' });
  const another = gate.open('another-window');
  assert.deepEqual(await host.takeOver(another.request().ctx, handed.proof, { port: 0 }).then(r => r.status), 'running');
  await host.handBack(handed.handoverId, another.registration);
  assert.equal(handoverPhase(profileDir, owner), `returned:${handed.handoverId}`);
  assert.deepEqual(await host.takeOver(window.request().ctx, handed.proof, { port: 0 }), { status: 'not-released' });

  desk.send(`resume ${handed.handoverId}`);
  assert.deepEqual(await desk.next('resumed'), { event: 'resumed', result: 'resumed' });
  const { port: again } = await desk.next('running') as { port: number };
  assert.equal(handoverPhase(profileDir, owner), 'none');
  desk.send('handover');
  const second = await desk.next('handed-over') as { result: string; proof: RelayHandoverProof; handoverId: string };
  assert.equal(second.result, 'released');
  assert.notEqual(second.handoverId, handed.handoverId);
  await refused(again);
  assert.deepEqual(await host.takeOver(window.request().ctx, handed.proof, { port: 0 }), { status: 'not-released' });

  const request = window.request();
  const taken = await host.takeOver(request.ctx, second.proof, { port: 0 });
  assert.equal(taken.status, 'running');
  assert.ok(taken.status === 'running');
  assert.equal(request.replyWritten(), true);
  assert.equal(host.holdsLock(), true);
  assert.equal((await relayInfo(taken.server.port)).relayId, relayId);
  assert.deepEqual(host.handoverStatus(), { status: 'record', handoverId: second.handoverId, phase: 'host-running', live: true });
  assert.deepEqual(await host.takeOver(window.request().ctx, second.proof, { port: 0 }), { status: 'not-released' });
  assert.equal(host.server(), taken.server);
  desk.send(`resume ${second.handoverId}`);
  assert.deepEqual(await desk.next('resumed'), { event: 'resumed', result: 'not-returned' });
  desk.send(`resume ${handed.handoverId}`);
  assert.deepEqual(await desk.next('resumed'), { event: 'resumed', result: 'mismatch' });
  const rival = desktop(t, profileDir, owner);
  assert.deepEqual(await rival.next('start'), { event: 'start', status: 'busy' });
  await rival.kill();

  assert.deepEqual(await host.handBack(second.handoverId, window.registration), { status: 'returned', handoverId: second.handoverId });
  assert.equal(taken.lease.signal.aborted, true);
  await refused(taken.server.port);
  assert.deepEqual(await host.handBack(second.handoverId, window.registration), { status: 'returned', handoverId: second.handoverId });
  assert.deepEqual(await host.takeOver(window.request().ctx, second.proof, { port: 0 }), { status: 'not-released' });
  assert.equal(lockAvailable(host.lockFile), true);
  desk.send(`resume ${second.handoverId}`);
  assert.deepEqual(await desk.next('resumed'), { event: 'resumed', result: 'resumed' });
  const { port: back } = await desk.next('running') as { port: number };
  assert.equal((await relayInfo(back)).relayId, relayId);
  assert.equal(handoverPhase(profileDir, owner), 'none');
});

test('an unconfirmed Desktop handover gives Host nothing and only that Desktop process or its restart can take the relay back', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-unconfirmed-handover';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner, 'close-fails');
  const { port: deskPort } = await desk.next('running') as { port: number };
  desk.send('handover');
  const handed = await desk.next('handed-over') as { result: string; proof: RelayHandoverProof | null; handoverId: string; holdsLock: boolean };
  assert.deepEqual({ ...handed, handoverId: undefined }, { event: 'handed-over', result: 'unconfirmed', proof: null, handoverId: undefined,
    holdsLock: true });
  assert.equal(handoverPhase(profileDir, owner), `stopping:${handed.handoverId}`);
  const gate = windows(owner);
  const host = assembleHostRelayHost({ profileDir, owner, admission: gate.admission });
  t.after(() => stopped(owner, host));
  const guessed: RelayHandoverProof = { status: 'released', handoverId: handed.handoverId, owner, lockFile: host.lockFile, releasedAt: Date.now() };
  assert.deepEqual(await host.takeOver(gate.open().request().ctx, guessed, { port: 0 }), { status: 'busy' });
  assert.deepEqual(await host.handBack(handed.handoverId, gate.open().registration), { status: 'busy' });
  assert.equal(host.server(), null);
  assert.equal((await relayInfo(deskPort)).relayId, relayId);
  desk.send(`resume ${handed.handoverId}`);
  assert.deepEqual(await desk.next('resumed'), { event: 'resumed', result: 'resumed' });
  assert.deepEqual(await desk.next('start'), { event: 'start', status: 'stop-unconfirmed' });

  await desk.kill();
  await refused(deskPort);
  assert.deepEqual(await host.takeOver(gate.open().request().ctx, guessed, { port: 0 }), { status: 'not-released' });
  assert.equal(lockAvailable(host.lockFile), true);
  const restarted = desktop(t, profileDir, owner);
  const { port } = await restarted.next('running') as { port: number };
  assert.equal((await relayInfo(port)).relayId, relayId);
  assert.equal(handoverPhase(profileDir, owner), 'none');
});

test('a restarted Desktop stays stopped, and a restarted Host never restarts the relay from an old proof', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-restart';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner);
  await desk.next('running');
  desk.send('handover');
  const handed = await desk.next('handed-over') as { result: string; proof: RelayHandoverProof; handoverId: string };
  assert.equal(handed.result, 'released');
  await desk.kill();
  const rebooted = desktop(t, profileDir, owner);
  assert.deepEqual(await rebooted.next('start'), { event: 'start', status: 'handed-over' });
  rebooted.send('status');
  assert.deepEqual(await rebooted.next('status'), { event: 'status', status: 'record', handoverId: handed.handoverId, phase: 'released' });

  const firstHost = standIn(t, HOST_CHILD, [profileDir, owner]);
  const { instance: firstInstance } = await firstHost.next('ready') as { instance: string };
  firstHost.send(`takeover ${JSON.stringify(handed.proof)}`);
  const taken = await firstHost.next('takeover') as { status: string; port: number };
  assert.equal(taken.status, 'running');
  assert.equal((await relayInfo(taken.port)).relayId, relayId);
  firstHost.send(`takeover ${JSON.stringify(handed.proof)}`);
  assert.deepEqual(await firstHost.next('takeover'), { event: 'takeover', status: 'not-released' });
  rebooted.send('start');
  assert.deepEqual(await rebooted.next('start'), { event: 'start', status: 'busy' });
  const successorGate = windows(owner);
  const successor = assembleHostRelayHost({ profileDir, owner, admission: successorGate.admission });
  t.after(() => stopped(`${owner} successor`, successor));
  assert.deepEqual(await successor.takeOver(successorGate.open().request().ctx, handed.proof, { port: 0 }), { status: 'busy' });
  assert.deepEqual(await successor.handBack(handed.handoverId, successorGate.open().registration), { status: 'busy' });
  assert.deepEqual(await successor.start({ port: 0 }), { status: 'busy' });
  assert.equal(successor.server(), null);
  assert.equal(handoverPhase(profileDir, owner), `host-running:${handed.handoverId}`);
  assert.equal((await relayInfo(taken.port)).relayId, relayId);
  await firstHost.kill();
  await refused(taken.port);

  const read = readRelayHandover(relayHandoverFile(profileDir, owner));
  assert.ok(read.status === 'record');
  assert.equal(read.record.phase, 'host-running');
  assert.equal(read.record.hostInstance, firstInstance);
  rebooted.send('start');
  assert.deepEqual(await rebooted.next('start'), { event: 'start', status: 'handed-over' });

  const gate = windows(owner);
  const host = assembleHostRelayHost({ profileDir, owner, admission: gate.admission });
  t.after(() => stopped(owner, host));
  assert.deepEqual(host.handoverStatus(), { status: 'record', handoverId: handed.handoverId, phase: 'host-running', live: false });
  assert.deepEqual(await host.takeOver(gate.open().request().ctx, handed.proof, { port: 0 }), { status: 'not-released' });
  assert.equal(host.server(), null);
  const recovering = gate.open();
  assert.deepEqual(await host.handBack('a-different-handover', recovering.registration), { status: 'not-found' });
  assert.deepEqual(await host.handBack(handed.handoverId, recovering.registration), { status: 'returned', handoverId: handed.handoverId });
  rebooted.send(`resume ${handed.handoverId}`);
  assert.deepEqual(await rebooted.next('resumed'), { event: 'resumed', result: 'resumed' });
  const { port } = await rebooted.next('running') as { port: number };
  assert.equal((await relayInfo(port)).relayId, relayId);
});

test('Host gives the relay back when the original window is revoked, closed, or its account or hold changes, and withholds a late reply', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-window';
  const relayId = await setUpRelay(profileDir, owner);
  const desk = desktop(t, profileDir, owner);
  await desk.next('running');
  const gate = windows(owner);
  const retired = retirements();
  let pause: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
  const lockFile = relayHostLockFile(profileDir, owner);
  const host = createHostRelayHost<RelayServerHandle>({
    profileDir,
    owner,
    lock: file => createSqliteExclusiveFileLock(file, openLockDatabase),
    isInitialized: () => true,
    async startServer(options) {
      if (pause) {
        pause.entered.resolve();
        await pause.release.promise;
      }
      return startRelayServer(options);
    },
    admission: gate.admission,
    onRetired: retired.onRetired,
  });
  t.after(() => stopped(owner, host));
  const handOver = async () => {
    desk.send('handover');
    const handed = await desk.next('handed-over') as { result: string; proof: RelayHandoverProof; handoverId: string };
    assert.equal(handed.result, 'released');
    return handed;
  };
  const giveBack = async (handoverId: string) => {
    assert.equal(handoverPhase(profileDir, owner), `returned:${handoverId}`);
    assert.equal(lockAvailable(lockFile), true);
    desk.send(`resume ${handoverId}`);
    assert.deepEqual(await desk.next('resumed'), { event: 'resumed', result: 'resumed' });
    const { port } = await desk.next('running') as { port: number };
    assert.equal((await relayInfo(port)).relayId, relayId);
  };

  const late = await handOver();
  const lateWindow = gate.open('late-reply');
  const lateRequest = lateWindow.request();
  const lateTaken = await host.takeOver(lateRequest.ctx, late.proof, { port: 0 });
  assert.ok(lateTaken.status === 'running');
  lateWindow.revoke();
  assert.equal(lateRequest.replyWritten(), false);
  assert.deepEqual(await retired.next(), { handoverId: late.handoverId, reason: 'reply-withheld',
    returned: { status: 'returned', handoverId: late.handoverId } });
  assert.equal(lateTaken.lease.signal.aborted, true);
  await refused(lateTaken.server.port);
  assert.deepEqual(await host.takeOver(gate.open().request().ctx, late.proof, { port: 0 }), { status: 'not-released' });
  await giveBack(late.handoverId);

  const closing = await handOver();
  const closingWindow = gate.open('closed-later');
  const closingTaken = await host.takeOver(closingWindow.request().ctx, closing.proof, { port: 0 });
  assert.ok(closingTaken.status === 'running');
  closingWindow.close();
  assert.equal((await retired.next()).reason, 'window-closed');
  await refused(closingTaken.server.port);
  await giveBack(closing.handoverId);

  for (const change of ['account', 'hold', 'held-for-desktop'] as const) {
    const handed = await handOver();
    const taken = await host.takeOver(gate.open(change).request().ctx, handed.proof, { port: 0 });
    assert.ok(taken.status === 'running');
    assert.equal(host.revalidate(), true);
    if (change === 'account') gate.state.owner = { dataOwnerId: 'synthetic-owner-other', ownerGeneration: 2 };
    if (change === 'hold') gate.state.hold += 1;
    if (change === 'held-for-desktop') gate.state.held = true;
    assert.equal(host.revalidate(), false);
    assert.deepEqual(await retired.next(), { handoverId: handed.handoverId, reason: 'admission-changed',
      returned: { status: 'returned', handoverId: handed.handoverId } });
    await refused(taken.server.port);
    gate.state.owner = { dataOwnerId: owner, ownerGeneration: 1 };
    gate.state.held = false;
    assert.deepEqual(await host.takeOver(gate.open().request().ctx, handed.proof, { port: 0 }), { status: 'not-released' });
    await giveBack(handed.handoverId);
  }

  const midway = await handOver();
  const midwayWindow = gate.open('closed-midway');
  pause = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  const pending = host.takeOver(midwayWindow.request().ctx, midway.proof, { port: 0 });
  await pause.entered.promise;
  assert.equal(handoverPhase(profileDir, owner), `host-running:${midway.handoverId}`);
  midwayWindow.close();
  pause.release.resolve();
  pause = null;
  assert.deepEqual(await pending, { status: 'window-retired', returned: { status: 'returned', handoverId: midway.handoverId } });
  assert.equal(host.server(), null);
  await giveBack(midway.handoverId);
});

test('a partial start whose cleanup fails keeps the lock while a fully failed or fully closed start releases it', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-partial';
  const relayId = await setUpRelay(profileDir, owner);
  const lockFile = relayHostLockFile(profileDir, owner);
  const opened: RelayServerHandle[] = [];
  t.after(() => Promise.all(opened.map(server => server.close().catch(() => {}))));
  const runner = () => createRelayHostRunner<RelayServerHandle>({
    lock: () => createSqliteExclusiveFileLock(lockFile, openLockDatabase),
  });
  const startReal = async () => {
    const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port: 0 });
    opened.push(server);
    return server;
  };

  const nothing = runner();
  assert.deepEqual(await nothing.start('a', async () => { throw new Error('failed before opening anything'); }),
    { status: 'failed', error: new Error('failed before opening anything') });
  assert.equal(lockAvailable(lockFile), true);

  const closed = runner();
  const closedResult = await closed.start('a', async (_check, _signal, adopt) => {
    adopt(await startReal());
    throw new Error('gateway failed');
  });
  assert.equal(closedResult.status, 'failed');
  await refused(opened.at(-1)!.port);
  assert.equal(await closed.drained(), 'released');
  assert.equal(lockAvailable(lockFile), true);

  const stuck = runner();
  const stuckResult = await stuck.start('a', async (_check, _signal, adopt) => {
    const legacy = await startReal();
    adopt({ port: legacy.port, close: async () => { throw new Error('legacy close was not confirmed'); } });
    adopt(await startReal());
    throw new Error('gateway failed');
  });
  assert.deepEqual(stuckResult, { status: 'stop-unconfirmed' });
  const [legacy, second] = opened.slice(-2);
  assert.equal((await relayInfo(legacy!.port)).relayId, relayId);
  await refused(second!.port);
  assert.equal(stuck.holdsLock(), true);
  assert.equal(await stuck.stop(), 'unconfirmed');
  assert.equal(await stuck.drained(), 'unconfirmed');
  assert.deepEqual(await stuck.handOver(), { status: 'unconfirmed' });
  assert.deepEqual(await stuck.start('b', startReal), { status: 'stop-unconfirmed' });
  assert.equal(lockAvailable(lockFile), false);
  assert.deepEqual(await assembleHostRelayHost({ profileDir, owner }).start({ port: 0 }), { status: 'busy' });
});

test('a takeover that a stop or a hand-back overtakes after the launch returned never hands out a lease for the closed relay', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-overtaken';
  const relayId = await setUpRelay(profileDir, owner);
  const outcomes: string[] = [];
  for (const action of ['stop', 'hand-back'] as const) for (let yields = 0; yields <= 12; yields++) {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let started: RelayServerHandle | null = null;
    const access = windows(owner);
    const host = createHostRelayHost<RelayServerHandle>({
      profileDir,
      owner,
      lock: file => createSqliteExclusiveFileLock(file, openLockDatabase),
      isInitialized: () => true,
      admission: access.admission,
      async startServer(options) {
        started = await startRelayServer(options);
        entered.resolve();
        await gate.promise;
        return started;
      },
    });
    const handoverId = `overtaken-${action}-${yields}`;
    writeRelayHandover(host.handoverFile, { version: 1, handoverId, owner, phase: 'released', desktopInstance: 'synthetic-desktop',
      hostInstance: null, updatedAt: Date.now() });
    const taker = access.open();
    const taking = host.takeOver(taker.request().ctx,
      { status: 'released', handoverId, owner, lockFile: host.lockFile, releasedAt: Date.now() }, { port: 0 });
    await entered.promise;
    assert.equal((await relayInfo(started!.port)).relayId, relayId);
    gate.resolve();
    for (let i = 0; i < yields; i++) await Promise.resolve();
    const stopping = action === 'stop' ? host.stop() : host.handBack(handoverId, taker.registration).then(result => result.status);
    const [taken, stopped] = await Promise.all([taking, stopping]);
    const servingAfterStop = await fetch(`http://127.0.0.1:${started!.port}/api/device-link/relay/info`).then(() => true, () => false);
    const liveLease = taken.status === 'running' && !taken.lease.signal.aborted;
    outcomes.push(`${action}:${yields}:${taken.status}:${stopped}:${liveLease}:${host.holdsLock()}:${servingAfterStop}`);
    assert.equal(servingAfterStop, false);
    assert.equal(host.holdsLock(), false);
    assert.equal(lockAvailable(host.lockFile), true);
    assert.equal(liveLease && host.server() === null, false, `a live lease survived a stop: ${outcomes.at(-1)}`);
    assert.equal(handoverPhase(profileDir, owner), `returned:${handoverId}`);
  }
  assert.ok(outcomes.length === 26, outcomes.join(' '));
});

function competingProcess(file: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
    const lock = createSqliteExclusiveFileLock(process.argv[1], name => new Database(name, { timeout: 0 }));
    const acquired = lock.tryAcquire();
    try { console.log(JSON.stringify({ pid: process.pid, acquired, held: lock.isHeld() })); } finally { lock.release(); }
  `, file], { cwd: HOST_ROOT, timeout: STAND_IN_WAIT_MS, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, `the competing process failed (${String(child.stderr).length} bytes of stderr)`);
  const result = JSON.parse(child.stdout) as { pid: number; acquired: boolean; held: boolean };
  assert.notEqual(result.pid, process.pid);
  assert.equal(result.acquired, result.held);
  return result.acquired;
}

function releasedHandover(host: { handoverFile: string; lockFile: string }, owner: string, handoverId: string) {
  const releasedAt = Date.now();
  writeRelayHandover(host.handoverFile, { version: 1, handoverId, owner, phase: 'released', desktopInstance: 'synthetic-desktop',
    hostInstance: null, updatedAt: releasedAt });
  return { status: 'released' as const, handoverId, owner, lockFile: host.lockFile, releasedAt };
}

test('a stop in the same turn as a queued takeover refuses that takeover, while a takeover asked for after the stop runs', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-queued-stop';
  const relayId = await setUpRelay(profileDir, owner);
  const access = windows(owner);
  const host = assembleHostRelayHost({ profileDir, owner, admission: access.admission });
  t.after(() => stopped(owner, host));
  const proof = releasedHandover(host, owner, 'queued');
  const first = host.takeOver(access.open('first').request().ctx, proof, { port: 0 });
  const second = host.takeOver(access.open('second').request().ctx, proof, { port: 0 });
  assert.equal(await host.stop(), 'idle');
  assert.deepEqual(await first, { status: 'window-retired' });
  assert.deepEqual(await second, { status: 'window-retired' });
  assert.equal(host.server(), null);
  assert.equal(host.holdsLock(), false);
  assert.equal(lockAvailable(host.lockFile), true);
  assert.equal(handoverPhase(profileDir, owner), 'released:queued');

  const fresh = await host.takeOver(access.open('fresh').request().ctx, proof, { port: 0 });
  assert.equal(fresh.status, 'running');
  assert.ok(fresh.status === 'running');
  assert.equal(fresh.lease.signal.aborted, false);
  assert.equal((await relayInfo(fresh.server.port)).relayId, relayId);
  assert.equal(handoverPhase(profileDir, owner), 'host-running:queued');
  assert.equal(await host.stop(), 'stopped');
  assert.equal(fresh.lease.signal.aborted, true);
  await refused(fresh.server.port);
  assert.equal(handoverPhase(profileDir, owner), 'returned:queued');
});

for (const order of ['hand-over-alone', 'hand-over-then-stop', 'stop-then-hand-over'] as const) {
  for (const close of ['confirmed', 'unconfirmed'] as const) {
    test(`a relay closed by ${order} keeps its lock across processes until the ${close} close settles, closing it once`, async t => {
      const profileDir = await profile();
      const owner = `synthetic-owner-${order}-${close}`;
      const relayId = await setUpRelay(profileDir, owner);
      const file = relayHostLockFile(profileDir, owner);
      const server = await startRelayServer({ dataDir: relayHostDataDir(profileDir, owner), host: '127.0.0.1', port: 0 });
      t.after(() => server.close().catch(() => {}));
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let closes = 0;
      let sealed = 0;
      const runner = createRelayHostRunner({ lock: () => createSqliteExclusiveFileLock(file, openLockDatabase) });
      const started = await runner.start('original', async (check, _signal, adopt) => {
        check();
        return adopt({ port: server.port, async close() {
          closes++;
          entered.resolve();
          await gate.promise;
          if (close === 'unconfirmed') throw new Error('synthetic close was not confirmed');
          await server.close();
        } });
      });
      assert.equal(started.status, 'running');
      const stopFirst = order === 'stop-then-hand-over' ? runner.stop() : null;
      const handing = runner.handOver({ seal() { sealed++; } });
      const stopAfter = order === 'hand-over-then-stop' ? runner.stop() : null;
      try {
        await entered.promise;
        assert.equal((await relayInfo(server.port)).relayId, relayId);
        assert.equal(competingProcess(file), false, 'another process took the lock while the old relay still served');
        assert.equal((await relayInfo(server.port)).relayId, relayId);
        assert.equal(sealed, 0);
      } finally {
        gate.resolve();
      }
      const [handed, stopBefore, stopLater] = await Promise.all([handing, stopFirst, stopAfter]);
      assert.equal(closes, 1);
      if (close === 'confirmed') {
        assert.deepEqual(handed, { status: 'released' });
        assert.equal(sealed, 1);
        await refused(server.port);
        if (stopBefore !== null) assert.equal(stopBefore, 'stopped');
        if (stopLater !== null) assert.equal(stopLater, 'idle');
        assert.equal(runner.holdsLock(), false);
        assert.equal(competingProcess(file), true);
      } else {
        assert.deepEqual(handed, { status: 'unconfirmed' });
        assert.equal(sealed, 0);
        for (const result of [stopBefore, stopLater]) if (result !== null) assert.equal(result, 'unconfirmed');
        assert.equal(runner.holdsLock(), true);
        assert.equal(competingProcess(file), false);
        assert.deepEqual(runner.state(), { status: 'stop-unconfirmed' });
      }
    });
  }
}

const HELD_TAKEOVERS = ['a stale proof', 'a taken lock', 'a failed launch', 'a stop while starting', 'a newer plain start',
  'an unconfirmed close'] as const;

for (const attempt of HELD_TAKEOVERS) {
  test(`after a hand-back, a takeover refused by ${attempt} never lets a plain start serve, and a released successor still can`, async t => {
    const profileDir = await profile();
    const owner = `synthetic-owner-held-${HELD_TAKEOVERS.indexOf(attempt)}`;
    const relayId = await setUpRelay(profileDir, owner);
    const access = windows(owner);
    const g = gated(profileDir, owner, { admission: access.admission });
    t.after(() => g.closeAll());
    const taker = access.open();
    const take = (proof: RelayHandoverProof) => g.host.takeOver(taker.request().ctx, proof, { port: 0 });
    const launched = async (count: number) => {
      while (g.launches.length < count) await new Promise(resolve => setImmediate(resolve));
    };
    const first = releasedHandover(g.host, owner, 'first');
    assert.equal((await take(first)).status, 'running');
    assert.deepEqual(await g.host.handBack('first', taker.registration), { status: 'returned', handoverId: 'first' });
    assert.deepEqual(await g.host.start({ port: 0 }), { status: 'held' });

    const next = attempt === 'a stale proof' ? first : releasedHandover(g.host, owner, 'next');
    let refusedWith: HostRelayTakeOverResult<RelayServerHandle>;
    let phaseAfter = 'returned:next';
    if (attempt === 'a stale proof') {
      refusedWith = await take(next);
      assert.deepEqual(refusedWith, { status: 'not-released' });
      phaseAfter = 'returned:first';
    } else if (attempt === 'a taken lock') {
      const holder = createSqliteExclusiveFileLock(g.host.lockFile, openLockDatabase);
      assert.equal(holder.tryAcquire(), true);
      try {
        refusedWith = await take(next);
      } finally {
        holder.release();
      }
      assert.deepEqual(refusedWith, { status: 'busy' });
      phaseAfter = 'released:next';
    } else if (attempt === 'a failed launch') {
      g.failLaunches(true);
      refusedWith = await take(next);
      g.failLaunches(false);
      assert.equal(refusedWith.status, 'failed');
      assert.deepEqual(refusedWith.status === 'failed' && refusedWith.returned, { status: 'returned', handoverId: 'next' });
    } else {
      g.gate(true);
      const taking = take(next);
      await launched(2);
      g.gate(false);
      assert.equal(handoverPhase(profileDir, owner), 'host-running:next');
      let overtaking: Promise<unknown>;
      if (attempt === 'a newer plain start') {
        overtaking = g.host.start({ port: 0 });
      } else {
        if (attempt === 'an unconfirmed close') g.failCloses(true);
        overtaking = g.host.stop();
      }
      g.launches[1]!.release();
      refusedWith = await taking;
      if (attempt === 'a newer plain start') assert.deepEqual(await overtaking, { status: 'held' });
      else if (attempt === 'a stop while starting') assert.equal(await overtaking, 'idle');
      else assert.equal(await overtaking, 'unconfirmed');
      if (attempt === 'an unconfirmed close') {
        assert.deepEqual(refusedWith, { status: 'stop-unconfirmed' });
        assert.deepEqual(g.host.state(), { status: 'stop-unconfirmed' });
        assert.equal(g.host.holdsLock(), true);
        assert.equal(competingProcess(g.host.lockFile), false);
        assert.deepEqual(await g.host.start({ port: 0 }), { status: 'stop-unconfirmed' });
        assert.deepEqual(await take(releasedHandover(g.host, owner, 'successor')), { status: 'stop-unconfirmed' });
        assert.equal(g.launches.length, 2);
        return;
      }
      assert.deepEqual(refusedWith, { status: 'window-retired', returned: { status: 'returned', handoverId: 'next' } });
      await refused(g.servers[1]!.port);
    }

    assert.equal(handoverPhase(profileDir, owner), phaseAfter);
    assert.deepEqual(await g.host.start({ port: 0 }), { status: 'held' });
    assert.deepEqual(g.host.state(), { status: 'idle', held: true });
    assert.equal(g.host.server(), null);
    assert.equal(g.host.holdsLock(), false);
    assert.equal(competingProcess(g.host.lockFile), true);

    const successor = await take(releasedHandover(g.host, owner, 'successor'));
    assert.equal(successor.status, 'running');
    assert.ok(successor.status === 'running');
    assert.equal((await relayInfo(successor.server.port)).relayId, relayId);
    assert.equal(handoverPhase(profileDir, owner), 'host-running:successor');
    assert.equal(competingProcess(g.host.lockFile), false);
    assert.deepEqual(await g.host.handBack('successor', taker.registration), { status: 'returned', handoverId: 'successor' });
    await refused(successor.server.port);
    assert.deepEqual(await g.host.start({ port: 0 }), { status: 'held' });
  });
}

test('a lock a test keeps on purpose is reclaimed once its holder exits, and the profile then goes in one pass', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-reclaim';
  const relayId = await setUpRelay(profileDir, owner);
  const g = gated(profileDir, owner, { closeFails: true });
  t.after(() => g.closeAll());
  assert.equal((await g.host.start({ port: 0 })).status, 'running');
  assert.equal(await g.host.stop(), 'unconfirmed');
  assert.equal(g.host.holdsLock(), true);
  const lockFile = relayHostLockFile(profileDir, owner);
  assert.equal(lockAvailable(lockFile), false);
  assert.equal((await relayInfo(g.host.server()?.port ?? g.servers[0]!.port)).relayId, relayId);
  assert.deepEqual(profileLocks(profileDir), [`${path.basename(profileDir)}/${path.relative(profileDir, lockFile).split(path.sep).slice(1).join('/')}=held`]);
  await g.closeAll();
  assert.equal(exitLockHolders(profileDir).length, 1);
  assert.equal(lockAvailable(lockFile), true);
  assert.equal(exitLockHolders(profileDir).length, 0);
  assert.equal(await removeProfile(profileDir), 1);
  assert.equal(fs.existsSync(profileDir), false);
  profiles.splice(profiles.indexOf(profileDir), 1);
});

test('profile removal makes a bounded number of whole-tree attempts and surfaces every failure it cannot explain', async () => {
  const calls: Array<{ recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }> = [];
  const failing = (code: string) => async (_dir: fs.PathLike, options?: fs.RmOptions) => {
    calls.push({ ...options });
    throw Object.assign(new Error(`synthetic ${code}`), { code });
  };
  const busy = process.platform === 'win32' ? REMOVE_ATTEMPTS : 1;
  const started = Date.now();
  await assert.rejects(removeProfile('synthetic-profile-busy', failing('EBUSY')),
    new RegExp(`could not remove relay test profile synthetic-profile-busy after ${busy} attempt\\(s\\): EBUSY`));
  assert.equal(calls.length, busy);
  assert.ok(Date.now() - started < REMOVE_ATTEMPTS * REMOVE_RETRY_MS + 5000);
  assert.deepEqual(calls[0], { recursive: true, force: true });
  calls.length = 0;
  await assert.rejects(removeProfile('synthetic-profile-denied', failing('EACCES')), /after 1 attempt\(s\): EACCES/);
  assert.equal(calls.length, 1);
  let left = process.platform === 'win32' ? 2 : 0;
  const settles = async (dir: fs.PathLike, options?: fs.RmOptions) => {
    if (left-- > 0) return failing('EBUSY')(dir, options);
    calls.push({ ...options });
  };
  calls.length = 0;
  assert.equal(await removeProfile('synthetic-profile-settles', settles), process.platform === 'win32' ? 3 : 1);
});

test('the stand-in helper refuses a start answer that does not match, whether it came before or after the wait', async t => {
  const early = standIn(t, FAKE_CHILD, ['answer-now']);
  early.send('ping');
  await early.next('pong');
  assert.deepEqual(early.events.map(event => event.event), ['start', 'pong']);
  await assert.rejects(early.next('running'), /expected running but the stand-in answered start\/busy/);
  assert.equal(early.child.exitCode, null);

  const late = standIn(t, FAKE_CHILD, ['wait']);
  const waiting = late.next('running');
  late.send('busy');
  await assert.rejects(waiting, /expected running but the stand-in answered start\/busy/);
  assert.equal(late.child.exitCode, null);

  const steps = standIn(t, FAKE_CHILD, ['intermediate']);
  assert.deepEqual(await steps.next('running'), { event: 'running', port: 1 });
  assert.deepEqual(await steps.next('stopping'), { event: 'stopping' });
  steps.send('busy');
  assert.deepEqual(await steps.next('start'), { event: 'start', status: 'busy' });
});

test('the stand-in helper fails within its bound and reaps the child on exit, unreadable output or silence without echoing stderr', async t => {
  const exited = standIn(t, FAKE_CHILD, ['exit']);
  const exitError = await exited.next('running').then(() => null, (error: Error) => error);
  assert.match(exitError?.message ?? '', /stand-in exited \(3, \d+ bytes of stderr\) before running/);
  assert.doesNotMatch(exitError!.message, /synthetic-secret/);
  await assert.rejects(exited.next('stopped'), /stand-in exited \(3/);

  const garbled = standIn(t, FAKE_CHILD, ['garbled']);
  const garbledError = await garbled.next('running').then(() => null, (error: Error) => error);
  assert.match(garbledError?.message ?? '', /unreadable line/);
  assert.doesNotMatch(garbledError!.message, /synthetic-secret/);
  if (garbled.child.exitCode === null && garbled.child.signalCode === null) await once(garbled.child, 'exit');
  assert.equal(garbled.child.signalCode, 'SIGKILL');

  const silent = standIn(t, FAKE_CHILD, ['wait']);
  const started = Date.now();
  await assert.rejects(silent.next('running', { timeoutMs: 300 }), /sent no running within 300 ms/);
  assert.ok(Date.now() - started < 5000);
  await silent.kill();
  assert.equal(silent.child.signalCode, 'SIGKILL');
  assert.equal(silent.child.listenerCount('exit'), 0);
  assert.equal(silent.child.listenerCount('close'), 0);
  assert.equal(silent.child.stderr.listenerCount('data'), 0);
});

test('a real Desktop stand-in that finds Host holding the lock answers start busy and a wait for running fails at once', async t => {
  const profileDir = await profile();
  const owner = 'synthetic-owner-busy-answer';
  await setUpRelay(profileDir, owner);
  const host = assembleHostRelayHost({ profileDir, owner });
  t.after(() => stopped(owner, host));
  assert.equal((await host.start({ port: 0 })).status, 'running');
  const desk = desktop(t, profileDir, owner);
  await assert.rejects(desk.next('running'), /expected running but the stand-in answered start\/busy/);
  assert.equal(desk.child.exitCode, null);
  assert.equal(host.holdsLock(), true);
});
