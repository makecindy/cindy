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
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { readRelayHandover, writeRelayHandover } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { relayHandoverFile, relayHostDataDir, relayHostLockFile } from '../device-link/selfHostedRelayHostCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { wireHostRelayOwner } from './self-hosted-relay-owner-wiring.js';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DESKTOP_CHILD = path.join(HOST_ROOT, 'src/test-support/self-hosted-relay-host-child.ts');
const FETCH_MS = 30_000;
const CHILD_MS = 30_000;
const SETTLE_MS = 250;
const channel = 'maker:apply-new-maker-worktree-branch-pref';
const entry = { channel, sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'], access: 'write', params: [],
  result: { type: 'boolean' } } as const;
const roots: string[] = [];
const sessionRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-relay-http-session-')));
roots.push(sessionRoot);
configureUserDataDir(sessionRoot);
configureAppDataDir(sessionRoot);

after(async () => {
  commitVolatileAppSession('signed-out', null, true);
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function setUpRelay(owner: string) {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-http-'));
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

function desktopProcess(t: TestContext, profileDir: string, owner: string, mode = 'normal') {
  const child = spawn(process.execPath, ['--import', 'tsx', DESKTOP_CHILD, profileDir, owner, mode],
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
    seen(event: string) { return unread.some(item => item.event === event); },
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

function released(profileDir: string, owner: string, handoverId: string) {
  const releasedAt = Date.now();
  writeRelayHandover(relayHandoverFile(profileDir, owner), { version: 1, handoverId, owner, phase: 'released',
    desktopInstance: 'synthetic-desktop', hostInstance: null, updatedAt: releasedAt });
  return { status: 'released' as const, handoverId, owner, lockFile: relayHostLockFile(profileDir, owner), releasedAt };
}

function phase(profileDir: string, owner: string) {
  const read = readRelayHandover(relayHandoverFile(profileDir, owner));
  return read.status === 'record' ? `${read.record.phase}:${read.record.handoverId}` : read.status;
}

async function settled(done: () => boolean) {
  for (let turn = 0; turn < 20_000 && !done(); turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(done(), true, 'the relay was not handed back');
}

async function quiet() {
  // real-wait: a retirement that never fires has no event to await, so the relay must still answer after a real pause
  await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
}

function stamp(): HostIpcOwnerStamp {
  return isAppSessionBoundaryPending() ? { dataOwnerId: null, ownerGeneration: 0 } : { ...getActiveDataOwnerPushStamp() };
}

async function fixture(t: TestContext, owner: string) {
  const { profileDir, relayId } = await setUpRelay(owner);
  commitVolatileAppSession('cloud', owner, true);
  const host = { ready: true, held: false, hold: 1 };
  const holds = createProfileHoldNotifier();
  const confirmations = createHostConfirmations({ current: () => true });
  const readOwnerStamp = () => (isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp());
  const actions: Array<(ctx: HostIpcHandlerContext) => Promise<boolean>> = [];
  const relay = wireHostRelayOwner({
    profileDir,
    readSessionOwnerStamp: readOwnerStamp,
    profileHolds: holds,
    captureDocument: ctx => confirmations.captureDocument(ctx, readOwnerStamp, { assertCurrent() {} }),
    account: { get authenticated() { return host.ready; } },
    eventHub: { publish() {} },
  }, { isHeldForDesktop: () => host.held, profileHoldGeneration: () => host.hold, relaySettings: () => null });
  const route = createHostIpcRoute({ instanceId: 'host', entries: [entry], readOwnerStamp: stamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable() {}, bindings: { async [channel](_: unknown, ctx: HostIpcHandlerContext) {
      const run = actions.shift();
      return run ? run(ctx) : true;
    } } });
  const token = randomUUID();
  const server = createHostServer({ instanceId: 'host', token, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: readOwnerStamp, isOwnerReady: () => host.ready,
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
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId ?? '', 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    let signal: AbortSignal | undefined;
    const client = startHostEventStream({ confirmations: true, open(query: string, s: AbortSignal) {
      signal = s;
      return fetch(baseUrl + '/events' + query, { headers, signal: s });
    }, onState(state: { status: string }) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    streams.push(client);
    await ready.promise;
    const connection = { id, signal: signal!, owner, instance: 'host', headers, stop: client.stop };
    const proxy = createHostIpcProxy({ baseUrl, token, instanceId: 'host', modelConnection: () => connection as never,
      readOwner: () => ({ ...stamp(), canEnterApp: true }), applyAuthState() {} });
    const invoke = (document: string) => proxy.invoke(entry as never, [], { id: document, signal: new AbortController().signal });
    return {
      stop: () => client.stop(),
      invoke,
      retireDocument: (document: string) => proxy.retireDocument!(document),
      async handBack(document: string, handoverId: string) {
        let result: Awaited<ReturnType<typeof relay.owner.handBack>> | undefined;
        actions.push(async ctx => {
          result = await relay.owner.handBack(ctx, handoverId);
          return result.status === 'returned';
        });
        await invoke(document);
        assert.ok(result);
        return result;
      },
      async takeOver(document: string, proof: ReturnType<typeof released> | Omit<ReturnType<typeof released>, never>) {
        let result: Awaited<ReturnType<typeof relay.owner.takeOver>> | undefined;
        actions.push(async ctx => {
          result = await relay.owner.takeOver(ctx, proof, { port: 0 });
          return result.status === 'running';
        });
        await invoke(document);
        assert.ok(result);
        return result;
      },
    };
  }

  return { profileDir, relayId, relay, host, holds, server, window, lockFile: relayHostLockFile(profileDir, owner) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function running(f: Fixture, owner: string, handoverId: string,
  taken: Awaited<ReturnType<Awaited<ReturnType<Fixture['window']>>['takeOver']>>) {
  assert.equal(taken.status, 'running');
  assert.ok(taken.status === 'running');
  await quiet();
  assert.equal(await serving(taken.server.port), f.relayId, 'the relay stopped after a normal reply');
  assert.equal(taken.lease.signal.aborted, false);
  assert.equal(phase(f.profileDir, owner), `host-running:${handoverId}`);
  assert.equal(competingProcess(f.lockFile), false, 'another process wrote the relay data while Host served it');
  return taken;
}

async function handedBack(f: Fixture, owner: string, handoverId: string, taken: Awaited<ReturnType<typeof running>>) {
  await settled(() => taken.lease.signal.aborted && phase(f.profileDir, owner) === `returned:${handoverId}`);
  assert.equal(await serving(taken.server.port), null);
  assert.equal(competingProcess(f.lockFile), true);
}

test('over real HTTP and SSE a finished reply keeps the relay, and the original stream disconnecting hands it back with no state read', async t => {
  const owner = 'synthetic-http-disconnect';
  const f = await fixture(t, owner);
  const a = await f.window();
  const taken = await running(f, owner, 'first', await a.takeOver('relay-a', released(f.profileDir, owner, 'first')));
  a.stop();
  await handedBack(f, owner, 'first', taken);
});

test('a newer stream interleaving with the original neither retires nor inherits it, and late cleanup of the old window leaves the successor serving', async t => {
  const owner = 'synthetic-http-interleave';
  const f = await fixture(t, owner);
  const a = await f.window();
  const first = await running(f, owner, 'first', await a.takeOver('relay-a', released(f.profileDir, owner, 'first')));
  const b = await f.window();
  assert.equal(await b.invoke('other-b'), true);
  const intrusion = await b.takeOver('relay-b', { status: 'released', handoverId: 'intrude', owner, lockFile: f.lockFile,
    releasedAt: Date.now() });
  assert.notEqual(intrusion.status, 'running');
  await running(f, owner, 'first', first);

  a.stop();
  await handedBack(f, owner, 'first', first);
  const second = await running(f, owner, 'second', await b.takeOver('relay-b', released(f.profileDir, owner, 'second')));
  a.retireDocument('relay-a');
  a.stop();
  await assert.rejects(a.invoke('relay-a'));
  await running(f, owner, 'second', second);

  b.retireDocument('relay-b');
  await handedBack(f, owner, 'second', second);
  assert.equal(await b.invoke('other-b'), true);
});

for (const change of ['generation', 'account', 'hold', 'sign-in expiry'] as const) {
  test(`a ${change} change hands back through its own production event with no state read, and the late old stream never disturbs the successor`, async t => {
    const owner = `synthetic-http-${change.replace(' ', '-')}`;
    const f = await fixture(t, owner);
    const a = await f.window();
    const taken = await running(f, owner, 'first', await a.takeOver('relay-a', released(f.profileDir, owner, 'first')));
    if (change === 'generation') commitVolatileAppSession('cloud', owner, true);
    else if (change === 'account') commitVolatileAppSession('cloud', `${owner}-other`, true);
    else if (change === 'hold') {
      f.host.held = true;
      f.host.hold += 1;
      f.holds.notify();
    } else {
      f.host.ready = false;
      f.server.freezeOwnerRequests();
    }
    await handedBack(f, owner, 'first', taken);

    if (change === 'account') commitVolatileAppSession('cloud', owner, true);
    if (change === 'hold') {
      f.host.held = false;
      f.holds.notify();
    }
    if (change === 'sign-in expiry') {
      f.host.ready = true;
      f.server.resumeOwnerRequests();
      commitVolatileAppSession('cloud', owner, true);
    }
    const b = await f.window();
    const next = await running(f, owner, 'next', await b.takeOver('relay-b', released(f.profileDir, owner, 'next')));
    a.stop();
    a.retireDocument('relay-a');
    await running(f, owner, 'next', next);
  });
}

for (const giveBack of ['hand-back', 'disconnect'] as const) {
  test(`a real Desktop process releases the relay, Host takes it over through HTTP and SSE, and after a ${giveBack} Desktop resumes it`, async t => {
    const owner = `synthetic-http-loop-${giveBack}`;
    const f = await fixture(t, owner);
    const desktop = desktopProcess(t, f.profileDir, owner);
    const before = await desktop.next('running') as { port: number };
    assert.equal(await serving(before.port), f.relayId);
    const a = await f.window();
    const early = await a.takeOver('relay-a', { status: 'released', handoverId: 'not-yet', owner, lockFile: f.lockFile,
      releasedAt: Date.now() });
    assert.equal(early.status, 'busy');
    assert.equal(await serving(before.port), f.relayId);

    desktop.send('handover');
    const handed = await desktop.next('handed-over') as { result: string; handoverId: string; holdsLock: boolean;
      proof: ReturnType<typeof released> };
    assert.equal(handed.result, 'released');
    assert.equal(handed.holdsLock, false);
    assert.equal(await serving(before.port), null);
    const taken = await running(f, owner, handed.handoverId, await a.takeOver('relay-a', handed.proof));
    desktop.send('start');
    assert.deepEqual(await desktop.next('start'), { event: 'start', status: 'held' });
    desktop.send(`resume ${handed.handoverId}`);
    assert.deepEqual(await desktop.next('resumed'), { event: 'resumed', result: 'not-returned' });
    const b = await f.window();
    assert.deepEqual(await b.handBack('relay-b', handed.handoverId), { status: 'not-found' });
    await running(f, owner, handed.handoverId, taken);

    if (giveBack === 'hand-back') {
      assert.deepEqual(await a.handBack('relay-a', handed.handoverId), { status: 'returned', handoverId: handed.handoverId });
    } else {
      a.stop();
    }
    await handedBack(f, owner, handed.handoverId, taken);
    desktop.send(`resume ${handed.handoverId}`);
    assert.deepEqual(await desktop.next('resumed'), { event: 'resumed', result: 'resumed' });
    const after = await desktop.next('running') as { port: number };
    assert.equal(await serving(after.port), f.relayId);
    assert.equal(competingProcess(f.lockFile), false, 'Desktop did not take the relay data back');
    assert.equal(phase(f.profileDir, owner), 'none');
  });
}

type DesktopProcess = ReturnType<typeof desktopProcess>;
type Handed = { result: string; handoverId: string; holdsLock: boolean; proof: ReturnType<typeof released> };

async function release(desktop: DesktopProcess) {
  desktop.send('handover');
  const handed = await desktop.next('handed-over') as Handed;
  assert.equal(handed.result, 'released');
  return handed;
}

async function resumed(f: Fixture, desktop: DesktopProcess, handoverId: string) {
  desktop.send(`resume ${handoverId}`);
  assert.deepEqual(await desktop.next('resumed'), { event: 'resumed', result: 'resumed' });
  const { port } = await desktop.next('running') as { port: number };
  assert.equal(await serving(port), f.relayId);
  assert.equal(competingProcess(f.lockFile), false, 'Desktop did not take the relay data back');
  return port;
}

test('before Host takes over, a hand-back finds Desktop still holding the relay, and a released handover returned by another window can no longer be taken over', async t => {
  const owner = 'synthetic-http-loop-before';
  const f = await fixture(t, owner);
  const desktop = desktopProcess(t, f.profileDir, owner);
  const { port } = await desktop.next('running') as { port: number };
  const a = await f.window();
  const b = await f.window();
  assert.deepEqual(await b.handBack('relay-b', 'not-yet'), { status: 'busy' });
  assert.equal(await serving(port), f.relayId);

  const handed = await release(desktop);
  assert.deepEqual(await b.handBack('relay-b', handed.handoverId), { status: 'returned', handoverId: handed.handoverId });
  assert.equal((await a.takeOver('relay-a', handed.proof)).status, 'not-released');
  assert.equal(phase(f.profileDir, owner), `returned:${handed.handoverId}`);
  await resumed(f, desktop, handed.handoverId);
});

test('a navigated window, replayed IDs and proofs, a Desktop restart and an owner generation change keep the relay with exactly one side', async t => {
  const owner = 'synthetic-http-loop-lifecycle';
  const f = await fixture(t, owner);
  let desktop = desktopProcess(t, f.profileDir, owner);
  await desktop.next('running');
  const a = await f.window();
  const b = await f.window();

  const first = await release(desktop);
  const firstLease = await running(f, owner, first.handoverId, await a.takeOver('relay-a', first.proof));
  assert.equal(f.relay.owner.runtime(owner)?.generation, firstLease.lease.generation);
  a.retireDocument('relay-a');
  await handedBack(f, owner, first.handoverId, firstLease);
  assert.equal(f.relay.owner.runtime(owner), null);
  assert.deepEqual(await a.handBack('relay-a-next', first.handoverId), { status: 'returned', handoverId: first.handoverId });
  assert.equal((await a.takeOver('relay-a-next', first.proof)).status, 'not-released');

  desktop.send('exit');
  desktop = desktopProcess(t, f.profileDir, owner);
  const { port: restarted } = await desktop.next('running') as { port: number };
  assert.equal(await serving(restarted), f.relayId);
  assert.equal(phase(f.profileDir, owner), 'none');

  const second = await release(desktop);
  const secondLease = await running(f, owner, second.handoverId, await a.takeOver('relay-a-next', second.proof));
  assert.deepEqual(await b.handBack('relay-b', second.handoverId), { status: 'not-found' });
  assert.deepEqual(await a.handBack('relay-a-next', first.handoverId), { status: 'not-found' });
  assert.equal((await b.takeOver('relay-b', second.proof)).status, 'not-released');
  await running(f, owner, second.handoverId, secondLease);

  assert.equal(f.relay.owner.runtime(owner)?.generation, secondLease.lease.generation);
  commitVolatileAppSession('cloud', owner, true);
  await handedBack(f, owner, second.handoverId, secondLease);
  assert.equal(f.relay.owner.runtime(owner), null);
  await resumed(f, desktop, second.handoverId);
});

test('Desktop restarting while Host serves cannot start the relay until the original window gives the relay back, and Host exiting returns it', async t => {
  const owner = 'synthetic-http-loop-exit';
  const f = await fixture(t, owner);
  let desktop = desktopProcess(t, f.profileDir, owner);
  await desktop.next('running');
  const a = await f.window();

  const first = await release(desktop);
  const firstLease = await running(f, owner, first.handoverId, await a.takeOver('relay-a', first.proof));
  desktop.send('exit');
  desktop = desktopProcess(t, f.profileDir, owner);
  assert.deepEqual(await desktop.next('start'), { event: 'start', status: 'busy' });
  desktop.send('status');
  assert.deepEqual(await desktop.next('status'), { event: 'status', status: 'record', handoverId: first.handoverId, phase: 'host-running' });
  await running(f, owner, first.handoverId, firstLease);
  assert.deepEqual(await a.handBack('relay-a', first.handoverId), { status: 'returned', handoverId: first.handoverId });
  await handedBack(f, owner, first.handoverId, firstLease);
  await resumed(f, desktop, first.handoverId);

  const second = await release(desktop);
  const secondLease = await running(f, owner, second.handoverId, await a.takeOver('relay-a', second.proof));
  await f.relay.dispose();
  await handedBack(f, owner, second.handoverId, secondLease);
  await resumed(f, desktop, second.handoverId);
});

for (const giveBack of ['disconnect', 'generation', 'exit'] as const) {
  test(`Desktop resumes the relay by itself after Host gives it back on ${giveBack}, and never while Host still serves it`, async t => {
    const owner = `synthetic-http-auto-${giveBack}`;
    const f = await fixture(t, owner);
    const desktop = desktopProcess(t, f.profileDir, owner, 'auto-resume');
    await desktop.next('running');
    const a = await f.window();
    const b = await f.window();
    const handed = await release(desktop);
    const taken = await running(f, owner, handed.handoverId, await a.takeOver('relay-a', handed.proof));
    assert.deepEqual(await b.handBack('relay-b', handed.handoverId), { status: 'not-found' });
    await running(f, owner, handed.handoverId, taken);
    assert.equal(desktop.seen('resumed'), false, 'Desktop resumed while Host still served the relay');

    if (giveBack === 'disconnect') a.stop();
    else if (giveBack === 'generation') commitVolatileAppSession('cloud', owner, true);
    else await f.relay.dispose();
    assert.deepEqual(await desktop.next('resumed'), { event: 'resumed', result: 'resumed' });
    const { port } = await desktop.next('running') as { port: number };
    assert.equal(taken.lease.signal.aborted, true);
    assert.equal(await serving(taken.server.port), null);
    assert.equal(await serving(port), f.relayId);
    assert.equal(competingProcess(f.lockFile), false, 'Desktop did not take the relay data back');
    assert.equal(phase(f.profileDir, owner), 'none');
  });
}

for (const giveBack of ['late hand-back', 'generation', 'disconnect'] as const) {
  test(`a Desktop restarted during the handover waits while Host holds the lock, resumes once after a ${giveBack}, and no second instance starts beside it`, async t => {
    const owner = `synthetic-http-restart-${giveBack.replace(' ', '-')}`;
    const f = await fixture(t, owner);
    const first = desktopProcess(t, f.profileDir, owner, 'auto-resume');
    await first.next('running');
    const a = await f.window();
    const b = await f.window();
    const handed = await release(first);
    const taken = await running(f, owner, handed.handoverId, await a.takeOver('relay-a', handed.proof));
    first.send('exit');

    const restarted = desktopProcess(t, f.profileDir, owner, 'auto-resume');
    assert.deepEqual(await restarted.next('start'), { event: 'start', status: 'busy', waiting: handed.handoverId });
    assert.deepEqual(await b.handBack('relay-b', handed.handoverId), { status: 'not-found' });
    await running(f, owner, handed.handoverId, taken);
    assert.equal(restarted.seen('resumed'), false, 'the restarted Desktop resumed while Host still held the relay');

    if (giveBack === 'late hand-back') {
      assert.deepEqual(await a.handBack('relay-a', handed.handoverId), { status: 'returned', handoverId: handed.handoverId });
    } else if (giveBack === 'generation') {
      commitVolatileAppSession('cloud', owner, true);
    } else {
      a.stop();
    }
    assert.deepEqual(await restarted.next('resumed'), { event: 'resumed', result: 'resumed' });
    const { port } = await restarted.next('running') as { port: number };
    assert.equal(taken.lease.signal.aborted, true);
    assert.equal(await serving(taken.server.port), null);
    assert.equal(await serving(port), f.relayId);
    assert.equal(phase(f.profileDir, owner), 'none');

    const second = desktopProcess(t, f.profileDir, owner, 'auto-resume');
    assert.deepEqual(await second.next('start'), { event: 'start', status: 'busy', waiting: null });
    const late = giveBack === 'late hand-back' ? a : await f.window();
    assert.deepEqual(await late.handBack(giveBack === 'late hand-back' ? 'relay-a' : 'relay-late', handed.handoverId), { status: 'busy' });
    await quiet();
    assert.equal(second.seen('resumed') || second.seen('running'), false, 'a second Desktop started beside the first');
    assert.equal(restarted.seen('resumed') || restarted.seen('running'), false, 'the restarted Desktop resumed twice');
    assert.equal(await serving(port), f.relayId);
    assert.equal(competingProcess(f.lockFile), false, 'the restarted Desktop lost the relay data');
  });
}

test('a restarted Desktop that exits while it waits never resumes, and the next Desktop starts the returned relay once', async t => {
  const owner = 'synthetic-http-restart-exit';
  const f = await fixture(t, owner);
  const first = desktopProcess(t, f.profileDir, owner, 'auto-resume');
  await first.next('running');
  const a = await f.window();
  const handed = await release(first);
  const taken = await running(f, owner, handed.handoverId, await a.takeOver('relay-a', handed.proof));
  first.send('exit');

  const waiting = desktopProcess(t, f.profileDir, owner, 'auto-resume');
  assert.deepEqual(await waiting.next('start'), { event: 'start', status: 'busy', waiting: handed.handoverId });
  waiting.send('exit');
  await assert.rejects(waiting.next('resumed'), /exited/);
  assert.deepEqual(await a.handBack('relay-a', handed.handoverId), { status: 'returned', handoverId: handed.handoverId });
  await handedBack(f, owner, handed.handoverId, taken);
  await quiet();
  assert.equal(competingProcess(f.lockFile), true, 'a relay started with no Desktop left to own it');
  assert.equal(phase(f.profileDir, owner), `returned:${handed.handoverId}`);

  const next = desktopProcess(t, f.profileDir, owner, 'auto-resume');
  const { port } = await next.next('running') as { port: number };
  assert.equal(await serving(port), f.relayId);
  assert.equal(phase(f.profileDir, owner), 'none');
  await quiet();
  assert.equal(next.seen('resumed') || next.seen('running'), false, 'the next Desktop started the relay twice');
});
