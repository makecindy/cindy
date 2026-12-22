import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRelaySigningKey, issueRelayDeviceCert } from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createDeviceCredential, initializeRelay } from '../../../../packages/device-link-relay/src/index.ts';
import { SELF_HOSTED_RELAY_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/selfHostedRelay.js';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import type { DesktopRelayHandoverStatus, RelayHandoverProof } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import { readRelayHandover, writeRelayHandover } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import {
  createSelfHostedRelayHostRoute,
  type RelayHostHandoverReply,
  type RelayRouteDocument,
} from '../../../desktop/src/main/device-link/selfHostedRelayHostRouteCore.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { relayHandoverFile, relayHostDataDir, relayHostLockFile } from '../device-link/selfHostedRelayHostCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { selfHostedRelayAssembly } from './self-hosted-relay.js';
import { registeredHostRelayCommandOwner, wireHostRelayOwner } from './self-hosted-relay-owner-wiring.js';
import { wireSelfHostedRelay } from './wiring/self-hosted-relay.js';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DESKTOP_CHILD = path.join(HOST_ROOT, 'src/test-support/self-hosted-relay-host-child.ts');
const FETCH_MS = 30_000;
const CHILD_MS = 30_000;
const [COMMAND, HANDOVER] = SELF_HOSTED_RELAY_IPC;
const roots: string[] = [];
const sessionRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-relay-command-session-')));
roots.push(sessionRoot);
configureUserDataDir(sessionRoot);
configureAppDataDir(sessionRoot);

after(async () => {
  commitVolatileAppSession('signed-out', null, true);
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function setUpRelay(owner: string) {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-command-'));
  roots.push(profileDir);
  const ownerKey = createRelaySigningKey(crypto);
  const relayId = randomUUID();
  await initializeRelay({
    dataDir: relayHostDataDir(profileDir, owner), name: 'Synthetic relay', ownerUserId: 'user-synthetic',
    ownerDeviceId: 'synthetic-desktop', ownerDeviceName: 'Synthetic Mac', ownerCredentialHash: createDeviceCredential().credentialHash,
    relayId, ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(crypto, ownerKey.seed, { relayId, deviceId: 'synthetic-desktop', publicKey: ownerKey.publicKey,
      role: 'owner', issuedAt: 1 }),
  });
  return { profileDir, relayId };
}

async function serving(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/device-link/relay/info`, { signal: AbortSignal.timeout(FETCH_MS) })
    .catch((error: Error) => error);
  if (response instanceof Error) {
    assert.notEqual(response.name, 'TimeoutError', `the relay neither answered nor refused within ${FETCH_MS} ms`);
    return null;
  }
  assert.equal(response.status, 200);
  return ((await response.json()) as { relayId: string }).relayId;
}

function competingProcess(file: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
    const lock = createSqliteExclusiveFileLock(process.argv[1], name => new Database(name, { timeout: 0 }));
    const acquired = lock.tryAcquire();
    try { console.log(JSON.stringify({ pid: process.pid, acquired })); } finally { lock.release(); }
  `, file], { cwd: HOST_ROOT, timeout: CHILD_MS, encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, `the competing process failed (${String(child.stderr).length} bytes of stderr)`);
  const result = JSON.parse(child.stdout) as { pid: number; acquired: boolean };
  assert.notEqual(result.pid, process.pid);
  return result.acquired;
}

function desktopProcess(t: TestContext, profileDir: string, owner: string) {
  const slow = process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', path.join(HOST_ROOT, 'src/loaders/test-slow-fs.ts')] : [];
  const child = spawn(process.execPath, ['--import', 'tsx', ...slow, DESKTOP_CHILD, profileDir, owner, 'normal'],
    { cwd: HOST_ROOT, windowsHide: true }) as ChildProcessWithoutNullStreams;
  const unread: Array<Record<string, unknown>> = [];
  const waiters: Array<{ event: string; resolve(value: Record<string, unknown>): void; reject(error: Error): void }> = [];
  let ended: string | null = null;
  const exited = new Promise<void>(resolve => child.once('exit', (code, signal) => {
    ended = `Desktop process exited (${code ?? signal})`;
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(`${ended} before ${waiter.event}`));
    resolve();
  }));
  child.stderr.resume();
  readline.createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line) as Record<string, unknown>;
    const at = waiters.findIndex(waiter => waiter.event === event.event);
    if (at < 0) unread.push(event);
    else waiters.splice(at, 1)[0]!.resolve(event);
  });
  t.after(async () => {
    if (!ended) child.kill('SIGKILL');
    await exited;
  });
  return {
    send(line: string) { child.stdin.write(line + '\n'); },
    next(event: string) {
      const at = unread.findIndex(item => item.event === event);
      if (at >= 0) return Promise.resolve(unread.splice(at, 1)[0]!);
      if (ended) return Promise.reject(new Error(`${ended} before ${event}`));
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        // real-wait: a stuck Desktop process has no event to await, so the wait is bounded and names the missing step
        const timer = setTimeout(() => reject(new Error(`Desktop process sent no ${event} within ${CHILD_MS} ms`)), CHILD_MS);
        waiters.push({ event, resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); } });
      });
    },
  };
}

function stamp(): HostIpcOwnerStamp {
  return isAppSessionBoundaryPending() ? { dataOwnerId: null, ownerGeneration: 0 } : { ...getActiveDataOwnerPushStamp() };
}

async function settled(done: () => boolean, what: string) {
  const deadline = Date.now() + CHILD_MS;
  // real-wait: SSE delivery and the Host returning the relay after a disconnect raise no event this test can await
  while (!done() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(done(), true, what);
}

function slowTrace() {
  return Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
}

function reportSlowFs(t: TestContext) {
  const trace = slowTrace();
  if (!trace || process.env.CINDY_TEST_SLOW_FS !== '1') return;
  assert.ok(trace.first.some(ms => ms > 0));
  t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
}

async function fixture(t: TestContext, owner: string) {
  slowTrace()?.first.splice(0);
  const { profileDir, relayId } = await setUpRelay(owner);
  commitVolatileAppSession('cloud', owner, true);
  const holds = createProfileHoldNotifier();
  const confirmations = createHostConfirmations({ current: () => true });
  const readOwnerStamp = () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp());
  const events = createEventHub();
  const sources = {
    profileDir,
    readSessionOwnerStamp: readOwnerStamp,
    profileHolds: holds,
    captureDocument: (ctx: HostIpcHandlerContext) => confirmations.captureDocument(ctx, readOwnerStamp, { assertCurrent() {} }),
    account: { authenticated: true },
    eventHub: events,
  };
  const local = {
    isHeldForDesktop: () => false,
    profileHoldGeneration: () => 1,
    relaySettings: () => ({ agentNetEnabled: false, agentNetOnlyEncrypted: false, agentNetChangedBy: null, agentNetRemoved: false }),
  };
  let relay = wireHostRelayOwner(sources, local);
  const credentials = { relayRecord: async () => { throw new Error('no relay record in this synthetic profile'); } };
  relay.bindOwnerRuntime({ credentials: credentials as never, current: () => true });
  const reached: string[] = [];
  const bound = selfHostedRelayAssembly.bind(wireSelfHostedRelay(sources) as never) as Record<string,
    (args: readonly unknown[], ctx: HostIpcHandlerContext) => Promise<unknown>>;
  const bindings = Object.fromEntries(Object.entries(bound).map(([channel, run]) => [channel, (args: readonly unknown[], ctx: HostIpcHandlerContext) => {
    const arg = args[0] as { type?: string; action?: string };
    reached.push(`${channel.slice('self-hosted-relay:'.length)}:${arg?.type ?? arg?.action}`);
    return run(args, ctx);
  }]));
  const route = createHostIpcRoute({ instanceId: 'host', entries: SELF_HOSTED_RELAY_IPC, readOwnerStamp: stamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable() {}, bindings });
  const token = randomUUID();
  const server = createHostServer({ instanceId: 'host', token, ipcRoute: route, events,
    readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => true,
    requiresNativeOwnerEvent: (event: { type?: string; channel?: string }) => event.type === 'plugin_push' && event.channel === 'self-hosted-relay:changed',
    connectController(caller: string, send: (event: unknown) => boolean) {
      const disconnect = confirmations.connect(caller, send as never);
      return Object.assign(() => disconnect(), { registerDocument(document: string, deliver: (event: unknown) => boolean) {
        return disconnect.registerDocument(document, stamp(), deliver as never);
      } });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const streams: Array<{ stop(): void }> = [];
  t.after(async () => {
    for (const stream of streams) stream.stop();
    await relay.dispose();
    confirmations.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  async function window() {
    const id = randomUUID();
    const ready = Promise.withResolvers<void>();
    const owner = stamp();
    const pushes: unknown[] = [];
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId ?? '', 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    let signal: AbortSignal | undefined;
    const client = startHostEventStream({ confirmations: true, open(query: string, s: AbortSignal) {
      signal = s;
      return fetch(baseUrl + '/events' + query, { headers, signal: s });
    }, onState(state: { status: string }) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject,
    onEvent(event: { type?: string; channel?: string; payload?: unknown }) {
      if (event.type === 'plugin_push' && event.channel === 'self-hosted-relay:changed') pushes.push(event.payload);
    } });
    streams.push(client);
    await ready.promise;
    const connection = { id, signal: signal!, owner, instance: 'host', headers, stop: client.stop };
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId: 'host', modelConnection: () => connection as never,
      readOwner: () => ({ ...stamp(), canEnterApp: true }), applyAuthState() {} });
    return { proxy, pushes, stop: () => client.stop() };
  }

  return {
    profileDir, relayId, sources, local, reached, window, lockFile: relayHostLockFile(profileDir, owner),
    get relay() { return relay; },
    rewire() { relay = wireHostRelayOwner(sources, local); return relay; },
  };
}

function document(id: string) {
  const life = new AbortController();
  return { id, signal: life.signal, close: () => life.abort() };
}

function desktopRoute(f: Awaited<ReturnType<typeof fixture>>, owner: string, desktop: ReturnType<typeof desktopProcess>,
  window: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['window']>>, start: number) {
  const s = { port: start, running: true, current: null as RelayRouteDocument | null, changes: 0,
    handBackAs: null as RelayRouteDocument | null };
  const route = createSelfHostedRelayHostRoute({
    owner: () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp().dataOwnerId ?? null),
    scope: () => (isAppSessionBoundaryPending() ? null : activeOwnerScopeKey()),
    handoverPort: () => (s.running ? s.port : null),
    idle: () => true,
    async handOver() {
      desktop.send('handover');
      const handed = await desktop.next('handed-over') as { result: string; proof: RelayHandoverProof | null; handoverId: string };
      if (handed.result !== 'released' || !handed.proof) return { status: 'refused' };
      s.running = false;
      return handed.proof;
    },
    handoverStatus(): DesktopRelayHandoverStatus {
      const read = readRelayHandover(relayHandoverFile(f.profileDir, owner));
      return read.status === 'record' ? { status: 'record', handoverId: read.record.handoverId, phase: read.record.phase } : read;
    },
    lockFree: () => competingProcess(f.lockFile),
    async reclaim(handoverId) {
      desktop.send(`resume ${handoverId}`);
      const { result } = await desktop.next('resumed') as { result: 'resumed' | 'mismatch' | 'not-returned' };
      if (result === 'resumed') {
        s.port = (await desktop.next('running') as { port: number }).port;
        s.running = true;
      }
      return result;
    },
    supported: async () => (await window.proxy.supports(COMMAND)) === true && (await window.proxy.supports(HANDOVER)) === true,
    currentDocument: () => s.current,
    hostCommand: (raw, doc) => window.proxy.invoke(COMMAND, [raw], doc),
    hostHandover: async (request, doc) => await window.proxy.invoke(HANDOVER, [request],
      request.action === 'hand-back' && s.handBackAs ? s.handBackAs : doc) as RelayHostHandoverReply,
    changed: () => { s.changes += 1; },
    later(run) {
      // real-wait: a hand-back retry paces itself against the real Host; nothing else signals when to try again
      const timer = setTimeout(run, 20);
      return () => clearTimeout(timer);
    },
  });
  return { route, s };
}

test('over real HTTP and SSE the production family takes an idle relay from a real Desktop, answers state and pushes, and every write hands it back first', async t => {
  const owner = 'synthetic-command-loop';
  const f = await fixture(t, owner);
  const desktop = desktopProcess(t, f.profileDir, owner);
  const { port } = await desktop.next('running') as { port: number };
  const window = await f.window();
  const { route, s } = desktopRoute(f, owner, desktop, window, port);
  const a = document('relay-a');
  s.current = a;

  assert.equal(await route.attach(a), 'held');
  assert.equal(await serving(port), f.relayId, 'Host does not serve the relay on the same port');
  assert.equal(competingProcess(f.lockFile), false, 'another process wrote the relay data while Host served it');
  await settled(() => f.reached.includes('command:state') && window.pushes.length > 0, 'no state or push arrived from Host');
  assert.equal(route.receive(window.pushes.at(-1)), true);
  assert.deepEqual(route.view(), { running: true, error: null });

  const ran: string[] = [];
  await route.command({ type: 'state' }, a, async () => {
    ran.push('state');
    return { state: {} as never };
  });
  await route.command({ type: 'enable-host' }, a, async () => {
    const read = readRelayHandover(relayHandoverFile(f.profileDir, owner));
    ran.push(`enable-host:${read.status}:${competingProcess(f.lockFile)}`);
    return { state: {} as never };
  });
  assert.deepEqual(ran, ['state', 'enable-host:none:false']);
  assert.equal(route.view(), null);
  assert.equal(s.running, true);
  assert.equal(await serving(s.port), f.relayId);
  assert.ok(!f.reached.includes('command:enable-host'), 'a write reached Host');
  assert.deepEqual([...new Set(f.reached)].sort(), ['command:state', 'handover:hand-back', 'handover:take-over']);

  const b = document('relay-b');
  s.current = b;
  assert.equal(await route.attach(b), 'held');
  window.stop();
  await settled(() => {
    const read = readRelayHandover(relayHandoverFile(f.profileDir, owner));
    return read.status === 'record' && read.record.phase === 'returned';
  }, 'Host kept the relay after its window disconnected');
  ran.length = 0;
  await route.command({ type: 'decide' }, b, async () => {
    ran.push(`decide:${competingProcess(f.lockFile)}`);
    return { state: {} as never };
  });
  assert.deepEqual(ran, ['decide:false']);
  assert.equal(await serving(s.port), f.relayId);
  reportSlowFs(t);
});

test('a hand-back Host refuses fails closed: the write never runs, Host keeps serving alone, and a later hand-back from the original window succeeds', async t => {
  const owner = 'synthetic-command-refused';
  const f = await fixture(t, owner);
  const desktop = desktopProcess(t, f.profileDir, owner);
  const { port } = await desktop.next('running') as { port: number };
  const window = await f.window();
  const { route, s } = desktopRoute(f, owner, desktop, window, port);
  const a = document('relay-a');
  s.current = a;
  assert.equal(await route.attach(a), 'held');

  s.handBackAs = document('relay-other');
  const ran: string[] = [];
  const write = () => route.command({ type: 'disable-host' }, a, async () => {
    ran.push('disable-host');
    return { state: {} as never };
  });
  await assert.rejects(write(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(ran, []);
  assert.equal(await serving(port), f.relayId);
  assert.equal(competingProcess(f.lockFile), false);
  assert.equal(s.running, false, 'Desktop restarted while Host still held the relay');

  s.handBackAs = null;
  await write();
  assert.deepEqual(ran, ['disable-host']);
  assert.equal(await serving(s.port), f.relayId);
  assert.equal(route.view(), null);
  reportSlowFs(t);
});

test('a handover a crashed Host left open is given back by the running Host on the next attach, Desktop serves again and the relay is then handed over afresh', async t => {
  const owner = 'synthetic-command-stale';
  const f = await fixture(t, owner);
  const desktop = desktopProcess(t, f.profileDir, owner);
  const { port } = await desktop.next('running') as { port: number };
  const window = await f.window();
  const { route, s } = desktopRoute(f, owner, desktop, window, port);
  const a = document('relay-a');
  s.current = a;

  desktop.send('handover');
  const handed = await desktop.next('handed-over') as { result: string; proof: RelayHandoverProof | null };
  assert.equal(handed.result, 'released');
  s.running = false;
  const file = relayHandoverFile(f.profileDir, owner);
  const left = readRelayHandover(file);
  assert.equal(left.status, 'record');
  if (left.status !== 'record') return;
  writeRelayHandover(file, { ...left.record, phase: 'host-running', hostInstance: 'crashed-host' });
  assert.equal(await serving(port), null);
  assert.equal(competingProcess(f.lockFile), true);

  assert.equal(await route.attach(a), 'retry');
  assert.equal(s.running, true);
  assert.equal(await serving(s.port), f.relayId);
  assert.equal(competingProcess(f.lockFile), false);
  assert.equal(readRelayHandover(file).status, 'none');
  assert.ok(!f.reached.includes('handover:take-over'));

  assert.equal(await route.attach(a), 'held');
  assert.equal(await serving(s.port), f.relayId);
  assert.ok(f.reached.includes('handover:take-over'));
  reportSlowFs(t);
});

test('the relay owner is registered per Host and cleared on dispose, so a disposed Host refuses instead of answering for Desktop', async t => {
  const owner = 'synthetic-command-registry';
  const f = await fixture(t, owner);
  assert.ok(registeredHostRelayCommandOwner(f.sources));
  assert.equal(registeredHostRelayCommandOwner({ ...f.sources }), null);
  assert.throws(() => wireHostRelayOwner(f.sources, f.local), /already registered/);
  const window = await f.window();
  const a = document('relay-a');

  await f.relay.dispose();
  assert.equal(registeredHostRelayCommandOwner(f.sources), null);
  await assert.rejects(window.proxy.invoke(COMMAND, [{ type: 'state' }], a), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  await assert.rejects(window.proxy.invoke(HANDOVER, [{ action: 'hand-back', handoverId: 'none' }], a),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');

  const next = f.rewire();
  assert.ok(registeredHostRelayCommandOwner(f.sources));
  assert.deepEqual(await window.proxy.invoke(HANDOVER, [{ action: 'hand-back', handoverId: 'none' }], a), { status: 'not-found' });
  await next.dispose();
  assert.equal(registeredHostRelayCommandOwner(f.sources), null);
});
